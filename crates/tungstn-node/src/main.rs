#![recursion_limit = "256"]
#![cfg_attr(
    all(debug_assertions, target_os = "macos"),
    allow(
        linker_messages,
        reason = "macOS compact-unwind metadata exceeds 16 MiB in the Matrix SDK debug/test binary; linker falls back to DWARF __eh_frame unwinding"
    )
)]

//! tungstn-node — stdio JSON-RPC sidecar for Electron.
//!
//! # Protocol
//!
//! **Request** (Electron → stdin, one JSON object per line):
//! ```json
//! {"id":"<uuid>","command":"<name>","args":{...}}
//! ```
//!
//! **Response** (stdout → Electron, one JSON object per line):
//! ```json
//! {"id":"<uuid>","type":"response","ok":<value>}
//! {"id":"<uuid>","type":"response","err":{"kind":"Network","message":"<message>"}}
//! ```
//!
//! **Event** (stdout → Electron, one JSON object per line):
//! ```json
//! {"type":"event","payload":{...AppEvent...}}
//! ```
//!
//! **Shutdown receipt** (after stdin EOF, QR drain, and producer shutdown):
//! ```json
//! {"type":"shutdown","version":1,"qr_drain_complete":true,"remote_cleanup_failed":false,"local_cleanup_pending":false}
//! ```
//! Electron must await stdout close and a clean exit as well as this receipt.
//!
//! Stdout is reserved for RPC. All tracing output goes to stderr.

#[cfg(test)]
mod binding_export;
mod command_catalog;
mod command_registry;
mod commands;
mod desktop_integration;
mod dispatcher;
mod error;
mod event_bridge;
mod output_frame;
mod request_lines;
mod request_tasks;
mod shutdown;
mod startup;
mod state;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::sync::{Semaphore, mpsc};

use request_tasks::RequestTasks;

const RESPONSE_QUEUE_CAPACITY: usize = 1024;
const MAX_CONCURRENT_REQUESTS: usize = 64;
const MAX_INFLIGHT_REQUEST_BYTES: usize = 160 * 1024 * 1024;
const REQUEST_BUDGET_UNIT_BYTES: usize = 1024;
const MAX_INFLIGHT_REQUEST_UNITS: usize = MAX_INFLIGHT_REQUEST_BYTES / REQUEST_BUDGET_UNIT_BYTES;
const DEFAULT_LOG_FILTER: &str = "tungstn_node=info,tungstn_core=info,tungstn_global_shortcuts_macos=warn,tungstn_global_shortcuts_windows=warn";

fn request_budget_permits(frame_bytes: usize) -> u32 {
    let units = frame_bytes
        .div_ceil(REQUEST_BUDGET_UNIT_BYTES)
        .clamp(1, MAX_INFLIGHT_REQUEST_UNITS);
    u32::try_from(units).unwrap_or(u32::MAX)
}

fn try_acquire_request_permits(
    concurrency: &Arc<Semaphore>,
    inflight_bytes: &Arc<Semaphore>,
    frame_bytes: usize,
) -> Option<(
    tokio::sync::OwnedSemaphorePermit,
    tokio::sync::OwnedSemaphorePermit,
)> {
    let permit = concurrency.clone().try_acquire_owned().ok()?;
    let byte_permit = inflight_bytes
        .clone()
        .try_acquire_many_owned(request_budget_permits(frame_bytes))
        .ok()?;
    Some((permit, byte_permit))
}

fn build_log_filter() -> tracing_subscriber::EnvFilter {
    #[cfg(debug_assertions)]
    {
        tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(DEFAULT_LOG_FILTER))
    }
    #[cfg(not(debug_assertions))]
    {
        tracing_subscriber::EnvFilter::new(DEFAULT_LOG_FILTER)
    }
}

#[derive(Deserialize)]
struct Request {
    id: String,
    command: String,
    #[serde(default)]
    args: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelUploadRequest {
    cancel_upload: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelDownloadRequest {
    cancel_download: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum IncomingRequest {
    Command(Request),
    CancelUpload(CancelUploadRequest),
    CancelDownload(CancelDownloadRequest),
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    use tungstn_core::private_storage::{protect_directory, restrict_sidecar_file_creation};
    restrict_sidecar_file_creation();
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [command, user_data, session_data] = args.as_slice()
        && command == "--prepare-desktop-storage"
    {
        let user_data = std::path::Path::new(user_data);
        let session_data = std::path::Path::new(session_data);
        tungstn_core::private_storage::protect_desktop_profile(user_data, session_data)?;
        for name in [
            "account-storage",
            "local-drafts-v1",
            "notification-sounds",
            "image-preparation",
            "download-staging",
        ] {
            protect_directory(&user_data.join(name))?;
        }
        let keys = tungstn_core::default_data_dir()?.join("account-storage");
        protect_directory(&keys)?;
        serde_json::to_writer(std::io::stdout().lock(), &keys)?;
        return Ok(());
    }
    anyhow::ensure!(args.is_empty(), "Invalid sidecar arguments");
    let mut protocol_stdout = isolate_protocol_stdout()?;
    install_rustls_crypto_provider()?;

    // Keep tracing on stderr for RPC; tungstn-core may already have registered a subscriber.
    let _ = tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(build_log_filter())
        .try_init();

    let mut stdin = tokio::io::stdin();
    let storage_key = match tungstn_core::desktop_bootstrap::read(&mut stdin).await {
        Ok(key) => key,
        Err(err) => {
            emit_startup_failure(
                &mut protocol_stdout,
                &startup::StartupFailureReport::bootstrap_failed(),
            )
            .await;
            return Err(err.into());
        }
    };
    let state = match state::AppState::init(storage_key) {
        Ok(state) => Arc::new(state),
        Err(err) => {
            emit_startup_failure(
                &mut protocol_stdout,
                &startup::StartupFailureReport::from_core_error(&err),
            )
            .await;
            return Err(err.into());
        }
    };
    state.sweep_orphaned_uploads();
    state.sweep_orphaned_downloads();

    // Single-writer channel: all tasks send serialized lines here.
    let (tx, mut rx) = mpsc::channel::<String>(RESPONSE_QUEUE_CAPACITY);
    state.attach_download_stdout(tx.clone());

    // Stdout writer task — the only writer to stdout.
    let stdout_writer = tokio::spawn(async move {
        let mut stdout = protocol_stdout;
        while let Some(line) = rx.recv().await {
            stdout.write_all(line.as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
        }
        Ok::<(), std::io::Error>(())
    });

    // Event bridge: core EventBus → tx.
    let events = event_bridge::start(state.clone(), tx.clone());
    let event_bridge_flush = events.flusher();
    let desktop = desktop_integration::start(state.clone());

    // Stdin reader: one task per request with bounded concurrency and aggregate byte budget.
    let mut lines = request_lines::RequestLines::new(stdin, request_lines::MAX_REQUEST_BYTES);
    let concurrency = Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS));
    let inflight_bytes = Arc::new(Semaphore::new(MAX_INFLIGHT_REQUEST_UNITS));
    let mut requests = RequestTasks::default();

    loop {
        requests.reap_finished();

        let line = match lines.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(error) => {
                tracing::warn!("Stopping stdin reader due to line decode error: {error}");
                break;
            }
        };

        let trimmed = line.trim_ascii();
        if trimmed.is_empty() {
            continue;
        }
        let frame_bytes = trimmed.len();

        let req = match serde_json::from_slice::<IncomingRequest>(trimmed) {
            Ok(IncomingRequest::Command(req)) => req,
            Ok(IncomingRequest::CancelUpload(CancelUploadRequest { cancel_upload })) => {
                requests.cancel_upload(&cancel_upload);
                continue;
            }
            Ok(IncomingRequest::CancelDownload(CancelDownloadRequest { cancel_download })) => {
                state.cancel_download(&cancel_download);
                continue;
            }
            Err(_) => {
                tracing::warn!(request_len = frame_bytes, "Failed to parse request JSON");
                continue;
            }
        };

        drop(line);
        if req.id.is_empty() || req.id.len() > 128 {
            tracing::warn!("Invalid request identifier");
            continue;
        }
        let Some((permit, byte_permit)) =
            try_acquire_request_permits(&concurrency, &inflight_bytes, frame_bytes)
        else {
            let Request { id, .. } = req;
            tracing::warn!(
                request_len = frame_bytes,
                "Rejecting request because sidecar concurrency or in-flight byte budget is full"
            );
            let err = error::CommandError::new(
                error::ErrorKind::Other,
                "Too many requests in flight; please retry",
            );
            let envelope = serde_json::json!({
                "id": id,
                "type": "response",
                "err": err,
            });
            if tx.try_send(envelope.to_string()).is_err() {
                tracing::warn!("Stdout writer queue full or closed; dropping backpressure error");
            }
            continue;
        };

        let state = state.clone();
        let tx = tx.clone();
        let event_bridge_flush = event_bridge_flush.clone();

        let upload_id = matches!(
            req.command.as_str(),
            "upload_attachment" | "upload_attachment_file" | "prepare_attachment_file"
        )
        .then(|| req.id.clone());
        let shortcut_control = matches!(
            req.command.as_str(),
            "record_native_shortcut" | "record_global_mouse_shortcut" | "reload_global_shortcuts"
        );
        let task = async move {
            let _permit = permit;
            let _byte_permit = byte_permit;

            let id = req.id.clone();
            let command = req.command;
            let result = dispatcher::dispatch(&state, &command, req.args).await;
            if result.is_ok()
                && matches!(command.as_str(), "paginate_backward" | "paginate_forward")
            {
                event_bridge_flush.flush().await;
            }

            let envelope = match result {
                Ok(val) => serde_json::json!({
                    "id": id,
                    "type": "response",
                    "ok": val,
                }),
                Err(e) => serde_json::json!({
                    "id": id,
                    "type": "response",
                    "err": e,
                }),
            };

            let serialized = output_frame::serialize(&envelope, request_lines::MAX_REQUEST_BYTES)
                .unwrap_or_else(|_| {
                    serde_json::json!({
                        "id": id, "type": "response", "err": "Response exceeds size limit"
                    })
                    .to_string()
                });

            if tx.send(serialized).await.is_err() {
                tracing::warn!("Stdout writer channel is closed; dropping response");
            }
        };
        if let Some(id) = upload_id {
            requests.spawn_upload(id, task);
        } else if shortcut_control {
            // Bind recording to the current helper before reading a later blur/reload frame.
            // Only waiting for its reply may run concurrently.
            use futures_util::FutureExt;
            let mut task = Box::pin(task);
            if task.as_mut().now_or_never().is_none() {
                requests.spawn(task);
            }
        } else {
            requests.spawn(task);
        }
    }

    requests.shutdown().await;
    state.shutdown_downloads().await;
    state.close_qr_logins();
    desktop.shutdown().await;
    let timeline_shutdown = state.shutdown_timeline_runtime().await;
    state.shutdown_qr_logins().await;
    // Quiesce the final producer before closing the writer. Sending into the
    // channel alone does not prove Electron received the completion receipt.
    events.abort();
    let _ = events.join().await;
    let report = shutdown::ShutdownReport::from_attempts(&state.qr_login_attempts());
    tx.send(serde_json::to_string(&report)?).await?;
    drop(tx);
    stdout_writer.await??;
    timeline_shutdown?;

    Ok(())
}

async fn emit_startup_failure<W: tokio::io::AsyncWrite + Unpin>(
    stdout: &mut W,
    report: &startup::StartupFailureReport,
) {
    if let Ok(line) = serde_json::to_string(report) {
        let _ = stdout.write_all(line.as_bytes()).await;
        let _ = stdout.write_all(b"\n").await;
        let _ = stdout.flush().await;
    }
}

/// Reserve the inherited stdout descriptor for framed RPC before native libraries initialize.
///
/// libwebrtc contains direct `std::cout` diagnostics that cannot be routed through `tracing`.
/// On Unix, duplicate the original stdout for the protocol writer and redirect process fd 1 to
/// stderr. This keeps all incidental Rust/C/C++ output away from Electron's JSON-line parser.
#[cfg(unix)]
fn isolate_protocol_stdout() -> anyhow::Result<tokio::fs::File> {
    let protocol_stdout = rustix::io::dup(rustix::stdio::stdout())?;
    rustix::stdio::dup2_stdout(rustix::stdio::stderr())?;
    Ok(tokio::fs::File::from_std(std::fs::File::from(
        protocol_stdout,
    )))
}

#[cfg(not(unix))]
fn isolate_protocol_stdout() -> anyhow::Result<tokio::io::Stdout> {
    Ok(tokio::io::stdout())
}

/// Select the process-wide provider explicitly because Matrix and LiveKit enable different
/// rustls provider features in the same dependency graph.
fn install_rustls_crypto_provider() -> anyhow::Result<()> {
    rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .map_err(|_| {
            anyhow::anyhow!("a process rustls crypto provider was installed before AWS-LC")
        })
}

#[cfg(test)]
mod tests {
    use crate::binding_export::ContractCatalog;
    use crate::command_catalog::CORE_COMMAND_IDS;
    use tungstn_core::{
        client::{AccountEmoticonState, GlobalEmoticonPack},
        emoji_cache::EmojiCacheStats,
        emoticons::{
            AccountImagePackRoomRef, EmojiRepairRunResult, Emoticon, EmoticonPack, EmoticonPackRef,
            EmoticonUsage, ImagePack, ImagePackImage, RoomEmoticonState, TungstnEmojiMeta,
            TungstnEmojiRepair, TungstnEmojiRepairRequest,
        },
        timeline::{
            EventContent, EventStatus, LocalSendFailureAction, LocalSendFailureResolutionResult,
            LocalSendFailureScope, ReactionGroup, TimelineEventData, TimelineItemData,
        },
    };
    use tungstn_ipc_types::verification::{
        CrossSigningAuthError, CrossSigningAuthFlow, CrossSigningAuthRequired,
        CrossSigningPrivateKeyState, DeviceInfo, DeviceVerificationState, IdentityResetResult,
        IgnoredDeviceTrustOverride, RecoveryKeyCreationResult, RemoteBackupState,
        RoomKeyBackupRestoreResult, SasEmoji, SecurityBackupState, SecurityRecoveryState,
        SecurityState, UnableToDecryptCryptoStoreDiagnostics, UnableToDecryptDiagnostics,
        UnableToDecryptEventCacheDiagnostics, UnableToDecryptKeyRequestDiagnostics,
        UserIdentityVerificationState, VerificationAction, VerificationCancellation,
        VerificationDirection, VerificationFlowRef, VerificationFlowState, VerificationSession,
        VerificationSessionState,
    };
    use tungstn_ipc_types::{
        AccountSoundboardState, ClientSyncStatus, CommandError, CreateRoomRequest,
        DirectCallEligibility, ErrorKind, FullyReadMarkerMode, GlobalNotificationState,
        HomeserverInfo, IceCandidate, IgnoredUserEntry, IgnoredUsersState, KnockRequestSummary,
        LoginResult, LogoutOutcome, MediaUploadConfig, MemberInfo, MemberPresence, MemberRole,
        MessageReaction, MessageReactionPage, MyProfile, PasswordResetEmailResult, Permissions,
        PersonalSoundboardVaultStatus, PowerLevelTag, PowerLevelTagIcon, PowerLevelTagInput,
        PowerLevelTagSource, PreferenceValue, ProfileFieldSupport, PushRule, RailUnreadCounts,
        ResolvedEventNavigation, RoomAccessPreview, RoomAccessSettingsState, RoomAttachmentUpload,
        RoomBridgeReference, RoomBridgeState, RoomBridgeStateEvent, RoomDirectoryVisibility,
        RoomGuestAccess, RoomHistoryVisibility, RoomJoinRule, RoomKnockRequests, RoomListStatus,
        RoomMembership, RoomModerationMember, RoomModerationState, RoomNotificationModeSetting,
        RoomNotificationSettingsState, RoomNotificationState, RoomPollHistoryAnswer,
        RoomPollHistoryEntry, RoomPollHistoryState, RoomPowerLevelDefaults,
        RoomPowerLevelDefaultsPatch, RoomPowerLevelEvent, RoomPowerLevelState, RoomPowerLevelTags,
        RoomPowerLevelUser, RoomSoundboardPolicy, RoomSoundboardState, RoomSummary, RoomThreadCard,
        RoomThreadPage, RoomThreadReply, RoomThreadSender, RoomThreadSummary, RoomType,
        RoomUploadedAttachment, RoomVersionCapabilityEntry, RoomVersionStability,
        RoomVersionsCapability, RoomVisibility, RtcCallIntent, SearchContextEvent, SearchIndexJob,
        SearchIndexJobState, SearchIndexRoomKind, SearchIndexRoomStats, SearchIndexStatus,
        SearchResponse, SearchResult, SearchResultSource, SearchScope, SearchWarning,
        SessionRestoreReport, SetWarmingContextResult, SharedSoundboardPackResult,
        SoundboardAudioResponse, SoundboardEntranceRef, SoundboardFavoriteRef, SoundboardItem,
        SoundboardPack, SoundboardPackScope, SoundboardPickerCatalog, SoundboardPickerRoomGroup,
        SoundboardPickerRoomKind, SoundboardPickerSection, SoundboardPickerSectionKind,
        SoundboardPickerSound, SoundboardPreferences, SoundboardPrefetchItem,
        SoundboardPrefetchResult, SoundboardShareInviteFailure, SoundboardStopResult,
        SoundboardTriggerRequest, SoundboardTriggerResult, SpaceBranchPagination, SpaceBranchRoom,
        SpaceBranchSnapshot, SpaceGuestAccess, SpaceHistoryVisibility, SpaceJoinRule,
        SpaceNotificationMode, SpaceNotificationState, SpaceNotificationSummary,
        SpaceNotificationUpdateResult, SpaceRailBadgeSnapshot, SpaceRailBadges, SpaceRailGroup,
        SpaceRailSnapshot, SpaceRoomFilter, SpaceSettingsState, SpaceSummary, SsoFlow,
        SubscribedSoundboardPackRef, SyncLifecycle, ThreadReplyAction, ThreadSubmissionState,
        TimelineDiff, TimelineEventReadReceipts, TimelineEventReadReceiptsPage,
        TimelinePaginationDirection, TimelinePaginationOptions, TimelinePaginationReason,
        TimelinePaginationResult, TimelineReadReceiptDelta, TimelineReadReceiptEntry,
        TimelineReceiptType, TimelineScope, TimelineSubscription, TimelineView, UrlPreview,
        UserProfile, VoipAudioDeviceInfo, VoipAudioDeviceKind, VoipAudioProcessingConfig,
        VoipAudioSessionConfig, VoipE2eeAuthority, VoipE2eeStatus,
        VoipJitterBufferMinimumDelayState, VoipJoinResult, VoipMediaConnectionQuality,
        VoipMediaParticipant, VoipMediaParticipantState, VoipMediaPublication,
        VoipMediaPublicationKind, VoipMediaPublicationSource, VoipMediaSessionLifecycle,
        VoipMediaSessionSnapshot, VoipMediaSubscriptionState, VoipRoomParticipant,
        VoipScreenAudioCandidate, VoipScreenAudioSourceKind, VoipScreenCaptureBackend,
        VoipScreenCaptureMemoryPath, VoipScreenCaptureSourceKind, VoipScreenShareCapabilities,
        VoipScreenShareConfig, VoipScreenShareRuntime, VoipVideoAcceleration, VoipVideoCodec,
        VoipVideoStreamDirection, VoipVideoStreamStats, VoipVoiceConnectionStats,
        WarmRoomIntentKind, WarmRoomIntentResult, WarmingCandidate, WarmingCandidateKind,
    };

    /// Command stubs for the Electron bridge.
    ///
    /// Every entry maps 1:1 to a command name in `dispatcher.rs`.
    /// The `invoke` helper calls `window.electronAPI.invoke`, which routes
    /// the call to the Rust sidecar over the JSON-RPC protocol.
    ///
    /// Regenerate the types section with:
    ///   cargo test -p tungstn-node export_bindings
    const COMMANDS: &str = r#"
// This file was generated by tungstn-node's export_bindings test. Do not edit manually.
// Regenerate with: cargo test -p tungstn-node export_bindings

/** commands **/

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const command = window.electronAPI.coreCommands[cmd];
    if (!command) {
        throw new Error(`Unknown core command: ${cmd}`);
    }
    return command(args ?? {}) as unknown as Promise<T>;
}

export const commands = {
    async beginQrLogin(rendezvousUrl: string): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("begin_qr_login", { rendezvousUrl }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async qrLoginStatus(attemptId: string): Promise<Result<QrLoginProgress, CommandError>> {
        try {
            return { status: "ok", data: await invoke("qr_login_status", { attemptId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async listQrLogins(): Promise<Result<QrLoginAttempt[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("list_qr_logins") };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async continueQrLogin(attemptId: string): Promise<Result<QrLoginContinuation, CommandError>> {
        try {
            return { status: "ok", data: await invoke("continue_qr_login", { attemptId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async submitQrLoginCode(attemptId: string, code: number): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("submit_qr_login_code", { attemptId, code }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cancelQrLogin(attemptId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cancel_qr_login", { attemptId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async releaseQrLogin(attemptId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("release_qr_login", { attemptId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async beginOAuthLogin(): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("begin_oauth_login") };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async prepareOAuthLogin(attemptId: string, homeserverUrl: string, redirectUrl: string, registration: boolean): Promise<Result<OAuthAuthorization, CommandError>> {
        try {
            return { status: "ok", data: await invoke("prepare_oauth_login", { attemptId, homeserverUrl, redirectUrl, registration }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async completeOAuthLogin(attemptId: string, callbackUrl: string): Promise<Result<LoginResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("complete_oauth_login", { attemptId, callbackUrl }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cancelOAuthLogin(attemptId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cancel_oauth_login", { attemptId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async prepareSsoLogin(attemptId: string, homeserverUrl: string, redirectUrl: string, idpId: string | null, registration: boolean): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("prepare_sso_login", { attemptId, homeserverUrl, redirectUrl, idpId, registration }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async probeHomeserver(url: string): Promise<Result<HomeserverInfo, CommandError>> {
        try {
            return { status: "ok", data: await invoke("probe_homeserver", { url }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getProfileFieldSupport(clientId: string): Promise<Result<ProfileFieldSupport, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_profile_field_support", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getIgnoredUsers(clientId: string): Promise<Result<IgnoredUsersState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_ignored_users", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async ignoreUser(clientId: string, userId: string): Promise<Result<IgnoredUsersState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("ignore_user", { clientId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async unignoreUser(clientId: string, userId: string): Promise<Result<IgnoredUsersState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("unignore_user", { clientId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async isUserIgnored(clientId: string, userId: string): Promise<Result<boolean, CommandError>> {
        try {
            return { status: "ok", data: await invoke("is_user_ignored", { clientId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async probeTokenRegistration(url: string): Promise<Result<boolean, CommandError>> {
        try {
            return { status: "ok", data: await invoke("probe_token_registration", { url }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async registerWithToken(homeserverUrl: string, username: string, password: string, registrationToken: string, session: string | null): Promise<Result<TokenRegistrationResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("register_with_token", { homeserverUrl, username, password, registrationToken, session }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async loginPassword(homeserverUrl: string, username: string, password: string): Promise<Result<LoginResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("login_password", { homeserverUrl, username, password }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async beginSsoLogin(): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("begin_sso_login") };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cancelSsoLogin(attemptId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cancel_sso_login", { attemptId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async loginSsoToken(attemptId: string, homeserverUrl: string, loginToken: string): Promise<Result<LoginResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("login_sso_token", { attemptId, homeserverUrl, loginToken }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async requestPasswordResetEmail(homeserverUrl: string, email: string, clientSecret: string, sendAttempt: number): Promise<Result<PasswordResetEmailResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("request_password_reset_email", { homeserverUrl, email, clientSecret, sendAttempt }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async resetPasswordWithEmailToken(homeserverUrl: string, newPassword: string, clientSecret: string, sid: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("reset_password_with_email_token", { homeserverUrl, newPassword, clientSecret, sid }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async submitPasswordResetToken(submitUrl: string, clientSecret: string, sid: string, token: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("submit_password_reset_token", { submitUrl, clientSecret, sid, token }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async logout(clientId: string): Promise<Result<LogoutOutcome, CommandError>> {
        try {
            return { status: "ok", data: await invoke("logout", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async isLoggedIn(): Promise<boolean> {
        return await invoke("is_logged_in");
    },
    async restoreSessions(): Promise<Result<string[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("restore_sessions") };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async restoreSessionsWithStatus(): Promise<Result<SessionRestoreReport | string[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("restore_sessions", { includeStatus: true }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getClientSyncStatus(clientId: string): Promise<Result<ClientSyncStatus, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_client_sync_status", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRooms(clientId: string): Promise<Result<RoomSummary[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_rooms", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomVersionsCapability(clientId: string): Promise<Result<RoomVersionsCapability, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_versions_capability", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getMediaUploadConfig(clientId: string): Promise<Result<MediaUploadConfig, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_media_upload_config", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getNotificationState(clientId: string): Promise<Result<GlobalNotificationState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_notification_state", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async searchMessages(clientId: string, query: string, scope: SearchScope, limit: number): Promise<Result<SearchResponse, CommandError>> {
        try {
            return { status: "ok", data: await invoke("search_messages", { clientId, query, scope, limit }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async searchMessagesNext(clientId: string, searchHandle: string): Promise<Result<SearchResponse, CommandError>> {
        try {
            return { status: "ok", data: await invoke("search_messages_next", { clientId, searchHandle }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async hydrateSearchResults(clientId: string, roomId: string, eventIds: string[]): Promise<Result<TimelineEventData[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("hydrate_search_results", { clientId, roomId, eventIds }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSearchIndexStatus(clientId: string): Promise<Result<SearchIndexStatus, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_search_index_status", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async rebuildSearchIndex(clientId: string, roomIds: string[] | null, includeOlder: boolean = false): Promise<Result<SearchIndexJob, CommandError>> {
        try {
            return { status: "ok", data: await invoke("rebuild_search_index", { clientId, roomIds, includeOlder }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cancelSearchIndexJob(clientId: string, jobId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cancel_search_index_job", { clientId, jobId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoom(clientId: string, roomId: string): Promise<Result<RoomSummary, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async applyThreadReplyAction(view: TimelineView, generation: number, eventId: string, action: ThreadReplyAction): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("apply_thread_reply_action", { view, generation, eventId, action }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendThreadMessage(view: TimelineView, generation: number, submissionId: string, body: string, formattedBody: string | null, replyToEventId: string | null, mentionedUserIds: string[], isEmote: boolean = false): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("send_thread_message", { view, generation, submissionId, body, formattedBody, replyToEventId, mentionedUserIds, isEmote }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendThreadFile(view: TimelineView, submissionId: string, attachment: RoomUploadedAttachment, replyToEventId: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("send_thread_file", { view, submissionId, attachment, replyToEventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async checkThreadSubmission(view: TimelineView, submissionId: string): Promise<Result<ThreadSubmissionState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("check_thread_submission", { view, submissionId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async recoverThreadMessage(view: TimelineView, transactionId: string, action: "retry" | "discard"): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("recover_thread_message", { view, transactionId, action }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async listMessageReactions(clientId: string, roomId: string, eventId: string, from: string | null): Promise<Result<MessageReactionPage, CommandError>> {
        try {
            return { status: "ok", data: await invoke("list_message_reactions", { clientId, roomId, eventId, from }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async listRoomPins(clientId: string, roomId: string): Promise<Result<string[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("list_room_pins", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomPin(clientId: string, roomId: string, eventId: string, pinned: boolean): Promise<Result<string[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_pin", { clientId, roomId, eventId, pinned }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomPinPreview(clientId: string, roomId: string, eventId: string): Promise<Result<TimelineReplyEventData | null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_pin_preview", { clientId, roomId, eventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomThreadCard(clientId: string, roomId: string, eventId: string): Promise<Result<RoomThreadCard | null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_thread_card", { clientId, roomId, eventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async listRoomThreads(clientId: string, roomId: string, from: string | null, loadedOnly: boolean): Promise<Result<RoomThreadPage, CommandError>> {
        try {
            return { status: "ok", data: await invoke("list_room_threads", { clientId, roomId, from, loadedOnly }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async resolveEventNavigation(clientId: string, address: string, eventId: string | null): Promise<Result<ResolvedEventNavigation, CommandError>> {
        try {
            return { status: "ok", data: await invoke("resolve_event_navigation", { clientId, address, eventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async resolveThreadRoot(view: TimelineView, generation: number): Promise<Result<TimelineEventData | null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("resolve_thread_root", { view, generation }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async fetchReplyDetails(clientId: string, roomId: string, replyingEventId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("fetch_reply_details", { clientId, roomId, replyingEventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getTimelineEventRawJson(clientId: string, roomId: string, eventId: string): Promise<Result<JsonValue, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_timeline_event_raw_json", { clientId, roomId, eventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async touchActiveRoomSubscription(clientId: string, roomId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("touch_active_room_subscription", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async warmRoomIntent(clientId: string, roomId: string, intent: WarmRoomIntentKind): Promise<Result<WarmRoomIntentResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("warm_room_intent", { clientId, roomId, intent }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setWarmingContext(clientId: string, contextSeq: number, scopeKey: string, activeRoomId: string | null, candidates: WarmingCandidate[]): Promise<Result<SetWarmingContextResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_warming_context", { clientId, contextSeq, scopeKey, activeRoomId, candidates }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async openRoomTimeline(clientId: string, roomId: string, anchorEventId: string | null = null, scope?: TimelineScope, parentGeneration?: number, itemsOnly?: boolean, forceRefresh?: boolean): Promise<Result<TimelineSubscription, CommandError>> {
        try {
            return { status: "ok", data: await invoke("open_room_timeline", { clientId, roomId, anchorEventId, scope, parentGeneration, itemsOnly, forceRefresh }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async openRoomTimelineAroundEvent(clientId: string, roomId: string, eventId: string, numContextEvents: number | null, scope?: TimelineScope, parentGeneration?: number, itemsOnly?: boolean): Promise<Result<TimelineSubscription, CommandError>> {
        try {
            return { status: "ok", data: await invoke("open_room_timeline_around_event", { clientId, roomId, eventId, numContextEvents, scope, parentGeneration, itemsOnly }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async unsubscribe(subscriptionId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("unsubscribe", { subscriptionId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async closeRoomTimeline(clientId: string, roomId: string, scope?: TimelineScope, generation?: number): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("close_room_timeline", { clientId, roomId, scope, generation }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async paginateBackward(clientId: string, roomId: string, options: TimelinePaginationOptions): Promise<Result<TimelinePaginationResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("paginate_backward", { clientId, roomId, options }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async paginateForward(clientId: string, roomId: string, options: TimelinePaginationOptions): Promise<Result<TimelinePaginationResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("paginate_forward", { clientId, roomId, options }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendMessage(
        clientId: string,
        roomId: string,
        body: string,
        formattedBody: string | null,
        replyToEventId: string | null,
        mentionedUserIds: string[],
        isEmote: boolean = false,
    ): Promise<Result<string, CommandError>> {
        try {
            return {
                status: "ok",
                data: await invoke("send_message", {
                    clientId,
                    roomId,
                    body,
                    formattedBody,
                    replyToEventId,
                    mentionedUserIds,
                    isEmote,
                }),
            };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendMessageEdit(
        clientId: string,
        roomId: string,
        targetEventId: string,
        body: string,
        formattedBody: string | null,
        mentionedUserIds: string[],
        previousMentionedUserIds: string[],
    ): Promise<Result<string, CommandError>> {
        try {
            return {
                status: "ok",
                data: await invoke("send_message_edit", {
                    clientId,
                    roomId,
                    targetEventId,
                    body,
                    formattedBody,
                    mentionedUserIds,
                    previousMentionedUserIds,
                }),
            };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async uploadAttachment(
        clientId: string,
        roomId: string,
        filename: string,
        mimeType: string,
        dataBase64: string,
        threadRootId?: string,
    ): Promise<Result<RoomUploadedAttachment, CommandError>> {
        try {
            return {
                status: "ok",
                data: await invoke("upload_attachment", {
                    clientId,
                    roomId,
                    filename,
                    mimeType,
                    dataBase64,
                    threadRootId,
                }),
            };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendUploadedAttachment(
        clientId: string,
        roomId: string,
        attachment: RoomUploadedAttachment,
        replyToEventId: string | null,
        caption: string | null,
        formattedCaption: string | null,
        mentionedUserIds: string[],
    ): Promise<Result<string, CommandError>> {
        try {
            return {
                status: "ok",
                data: await invoke("send_uploaded_attachment", {
                    clientId,
                    roomId,
                    attachment,
                    replyToEventId,
                    caption,
                    formattedCaption,
                    mentionedUserIds,
                }),
            };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async retryLocalMessage(
        clientId: string,
        roomId: string,
        transactionId: string,
    ): Promise<Result<null, CommandError>> {
        try {
            return {
                status: "ok",
                data: await invoke("retry_local_message", {
                    clientId,
                    roomId,
                    transactionId,
                }),
            };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async discardLocalMessage(
        clientId: string,
        roomId: string,
        transactionId: string,
    ): Promise<Result<null, CommandError>> {
        try {
            return {
                status: "ok",
                data: await invoke("discard_local_message", {
                    clientId,
                    roomId,
                    transactionId,
                }),
            };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async resolveLocalSendFailure(
        clientId: string,
        roomId: string,
        transactionId: string,
        expectedFailureRevision: string,
        expectedIncidentKey: string | null,
        scope: LocalSendFailureScope,
        action: LocalSendFailureAction,
    ): Promise<Result<LocalSendFailureResolutionResult, CommandError>> {
        try {
            return {
                status: "ok",
                data: await invoke("resolve_local_send_failure", {
                    clientId,
                    roomId,
                    transactionId,
                    expectedFailureRevision,
                    expectedIncidentKey,
                    scope,
                    action,
                }),
            };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendTypingNotice(clientId: string, roomId: string, typing: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("send_typing_notice", { clientId, roomId, typing }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendTimelineReadReceipt(view: TimelineView, generation: number, eventId: string, receiptType: TimelineReceiptType): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("send_timeline_read_receipt", { view, generation, eventId, receiptType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getEventReadReceipts(view: TimelineView, generation: number, eventId: string, offset?: number | null, limit?: number | null): Promise<Result<TimelineEventReadReceiptsPage, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_event_read_receipts", { view, generation, eventId, offset, limit }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendFullyReadMarker(clientId: string, roomId: string, eventId: string, mode?: FullyReadMarkerMode): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("send_fully_read_marker", { clientId, roomId, eventId, mode }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async markRoomAsRead(clientId: string, roomId: string, receiptType: TimelineReceiptType): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("mark_room_as_read", { clientId, roomId, receiptType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomMarkedUnread(clientId: string, roomId: string, unread: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_marked_unread", { clientId, roomId, unread }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendReaction(clientId: string, roomId: string, eventId: string, key: string): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("send_reaction", { clientId, roomId, eventId, key }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomPermissions(clientId: string, roomId: string): Promise<Result<Permissions, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_permissions", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setMemberRole(clientId: string, roomId: string, userId: string, role: MemberRole): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_member_role", { clientId, roomId, userId, role }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomPowerLevels(clientId: string, roomId: string): Promise<Result<RoomPowerLevelState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_power_levels", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updateRoomPowerLevelDefaults(clientId: string, roomId: string, patch: RoomPowerLevelDefaultsPatch): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_room_power_level_defaults", { clientId, roomId, patch }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomEventPowerLevel(clientId: string, roomId: string, eventType: string, powerLevel?: number | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_event_power_level", { clientId, roomId, eventType, powerLevel: powerLevel ?? null }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomUserPowerLevel(clientId: string, roomId: string, userId: string, powerLevel?: number | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_user_power_level", { clientId, roomId, userId, powerLevel: powerLevel ?? null }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomPowerLevelTags(clientId: string, roomId: string): Promise<Result<RoomPowerLevelTags, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_power_level_tags", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomPowerLevelTags(clientId: string, roomId: string, tags: PowerLevelTagInput[]): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_power_level_tags", { clientId, roomId, tags }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async uploadPowerLevelTagIcon(clientId: string, roomId: string, bytes: number[], mimeType: string): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("upload_power_level_tag_icon", { clientId, roomId, bytes, mimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomModerationState(clientId: string, roomId: string): Promise<Result<RoomModerationState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_moderation_state", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async muteRoomUser(clientId: string, roomId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("mute_room_user", { clientId, roomId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async unmuteRoomUser(clientId: string, roomId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("unmute_room_user", { clientId, roomId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async kickRoomUser(clientId: string, roomId: string, userId: string, reason: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("kick_room_user", { clientId, roomId, userId, reason }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async banRoomUser(clientId: string, roomId: string, userId: string, reason: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("ban_room_user", { clientId, roomId, userId, reason }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async unbanRoomUser(clientId: string, roomId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("unban_room_user", { clientId, roomId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async redactEvent(clientId: string, roomId: string, eventId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("redact_event", { clientId, roomId, eventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async toggleReaction(clientId: string, roomId: string, eventId: string, key: string, metadata?: ReactionExtraMetadata | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("toggle_reaction", metadata == null ? { clientId, roomId, eventId, key } : { clientId, roomId, eventId, key, metadata }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async leaveRoom(clientId: string, roomId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("leave_room", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async inviteUser(clientId: string, roomId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("invite_user", { clientId, roomId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async acceptInvite(clientId: string, roomId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("accept_invite", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async declineInvite(clientId: string, roomId: string, blockSender: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("decline_invite", { clientId, roomId, blockSender }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomName(clientId: string, roomId: string, name: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_name", { clientId, roomId, name }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomTopic(clientId: string, roomId: string, topic: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_topic", { clientId, roomId, topic }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomAvatar(clientId: string, roomId: string, avatarBytes: number[] | null, avatarMimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_avatar", { clientId, roomId, avatarBytes, avatarMimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async upgradeRoom(clientId: string, roomId: string, newVersion: string): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("upgrade_room", { clientId, roomId, newVersion }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomAccessSettings(clientId: string, roomId: string): Promise<Result<RoomAccessSettingsState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_access_settings", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomJoinRule(clientId: string, roomId: string, joinRule: RoomJoinRule): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_join_rule", { clientId, roomId, joinRule }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomGuestAccess(clientId: string, roomId: string, guestAccess: RoomGuestAccess): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_guest_access", { clientId, roomId, guestAccess }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomHistoryVisibility(clientId: string, roomId: string, historyVisibility: RoomHistoryVisibility): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_history_visibility", { clientId, roomId, historyVisibility }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async enableRoomEncryption(clientId: string, roomId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("enable_room_encryption", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomCanonicalAlias(clientId: string, roomId: string, canonicalAlias?: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_canonical_alias", { clientId, roomId, canonicalAlias: canonicalAlias ?? null }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async addRoomLocalAlias(clientId: string, roomId: string, alias: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("add_room_local_alias", { clientId, roomId, alias }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async removeRoomLocalAlias(clientId: string, roomId: string, alias: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("remove_room_local_alias", { clientId, roomId, alias }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomDirectoryVisibility(clientId: string, roomId: string, visibility: RoomDirectoryVisibility): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_directory_visibility", { clientId, roomId, visibility }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomNotificationSettings(clientId: string, roomId: string): Promise<Result<RoomNotificationSettingsState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_notification_settings", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomNotificationSetting(clientId: string, roomId: string, mode: RoomNotificationModeSetting): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_notification_setting", { clientId, roomId, mode }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomBridgeState(clientId: string, roomId: string): Promise<Result<RoomBridgeState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_bridge_state", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomPollHistoryState(clientId: string, roomId: string): Promise<Result<RoomPollHistoryState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_poll_history_state", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomEmoticonState(clientId: string, roomId: string, localOnly?: boolean): Promise<Result<RoomEmoticonState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_emoticon_state", { clientId, roomId, localOnly }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async createRoomEmoticonPack(clientId: string, roomId: string, name: string, usage: EmoticonUsage, avatarBytes: number[] | null, avatarMimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("create_room_emoticon_pack", { clientId, roomId, name, usage, avatarBytes, avatarMimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updateRoomEmoticonPack(clientId: string, roomId: string, stateKey: string, name: string, usage: EmoticonUsage, avatarBytes: number[] | null, avatarMimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_room_emoticon_pack", { clientId, roomId, stateKey, name, usage, avatarBytes, avatarMimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteRoomEmoticonPack(clientId: string, roomId: string, stateKey: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_room_emoticon_pack", { clientId, roomId, stateKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async migrateRoomEmoticonPack(clientId: string, roomId: string, stateKey: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("migrate_room_emoticon_pack", { clientId, roomId, stateKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async createRoomEmoticon(clientId: string, roomId: string, stateKey: string, shortcode: string, usage: EmoticonUsage, data: number[], mimeType: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("create_room_emoticon", { clientId, roomId, stateKey, shortcode, usage, data, mimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updateRoomEmoticon(clientId: string, roomId: string, stateKey: string, previousShortcode: string, shortcode: string, usage: EmoticonUsage, data: number[] | null, mimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_room_emoticon", { clientId, roomId, stateKey, previousShortcode, shortcode, usage, data, mimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteRoomEmoticon(clientId: string, roomId: string, stateKey: string, shortcode: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_room_emoticon", { clientId, roomId, stateKey, shortcode }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async upsertRoomEmoticonMetadata(clientId: string, roomId: string, metadata: TungstnEmojiMeta): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("upsert_room_emoticon_metadata", { clientId, roomId, metadata }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteRoomEmoticonMetadata(clientId: string, roomId: string, emojiId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_room_emoticon_metadata", { clientId, roomId, emojiId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async upsertRoomEmoticonRepair(clientId: string, roomId: string, repair: TungstnEmojiRepair): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("upsert_room_emoticon_repair", { clientId, roomId, repair }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteRoomEmoticonRepair(clientId: string, roomId: string, emojiId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_room_emoticon_repair", { clientId, roomId, emojiId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async requestRoomEmoticonRepair(clientId: string, roomId: string, emojiId: string): Promise<Result<TungstnEmojiRepairRequest, CommandError>> {
        try {
            return { status: "ok", data: await invoke("request_room_emoticon_repair", { clientId, roomId, emojiId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteRoomEmoticonRepairRequest(clientId: string, roomId: string, emojiId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_room_emoticon_repair_request", { clientId, roomId, emojiId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async synthesizeRoomMissingEmoticonSidecars(clientId: string, roomId: string): Promise<Result<number, CommandError>> {
        try {
            return { status: "ok", data: await invoke("synthesize_room_missing_emoticon_sidecars", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async publishRoomRepairLocation(clientId: string, roomId: string, emojiId: string, mxcUrl: string, mirrors: string[]): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("publish_room_repair_location", { clientId, roomId, emojiId, mxcUrl, mirrors }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async relinkRoomEmoticonMetadata(clientId: string, roomId: string, emojiId: string, newImageKey: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("relink_room_emoticon_metadata", { clientId, roomId, emojiId, newImageKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async createRoomEntry(clientId: string, request: CreateRoomRequest): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("create_room_entry", { clientId, request }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async joinRoomByAddress(clientId: string | null, address: string, operationId: string | null = null): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("join_room_by_address", { clientId, address, operationId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cancelRoomJoin(operationId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cancel_room_join", { operationId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async previewRoomByAddress(clientId: string | null, address: string): Promise<Result<RoomAccessPreview, CommandError>> {
        try {
            return { status: "ok", data: await invoke("preview_room_by_address", { clientId, address }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async knockRoomByAddress(clientId: string | null, address: string, reason: string | null): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("knock_room_by_address", { clientId, address, reason }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cancelKnockRequest(clientId: string, roomId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cancel_knock_request", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomKnockRequests(clientId: string, roomId: string): Promise<Result<RoomKnockRequests, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_knock_requests", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async acceptKnockRequest(clientId: string, roomId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("accept_knock_request", { clientId, roomId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async declineKnockRequest(clientId: string, roomId: string, userId: string, reason: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("decline_knock_request", { clientId, roomId, userId, reason }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async banKnockRequest(clientId: string, roomId: string, userId: string, reason: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("ban_knock_request", { clientId, roomId, userId, reason }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async markKnockRequestSeen(clientId: string, roomId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("mark_knock_request_seen", { clientId, roomId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async createDirectMessage(clientId: string, userId: string): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("create_direct_message", { clientId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomMembers(clientId: string, roomId: string): Promise<Result<MemberInfo[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_members", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomVoiceParticipants(clientId: string, roomId: string): Promise<Result<VoipRoomParticipant[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_voice_participants", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getMyProfile(clientId: string | null): Promise<Result<MyProfile, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_my_profile", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getUserProfile(clientId: string, userId: string): Promise<Result<UserProfile, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_user_profile", { clientId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setDisplayName(clientId: string, displayName: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_display_name", { clientId, displayName }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setAvatar(clientId: string, avatarBytes: number[], mimeType: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_avatar", { clientId, avatarBytes, mimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async removeAvatar(clientId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("remove_avatar", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async removeProfileBanner(clientId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("remove_profile_banner", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async removeMemberCardBackground(clientId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("remove_member_card_background", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setProfileStatus(clientId: string, status: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_profile_status", { clientId, status }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setUsernameStyle(clientId: string, style: UsernameStyle): Promise<Result<UsernameStyle | null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_username_style", { clientId, style }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async clearUsernameStyle(clientId: string): Promise<Result<UsernameStyle | null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("clear_username_style", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setProfileBio(clientId: string, bio: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_profile_bio", { clientId, bio }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getAccountEmoticonState(clientId: string): Promise<Result<AccountEmoticonState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_account_emoticon_state", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async createAccountEmoticonPack(clientId: string, name: string, usage: EmoticonUsage, avatarBytes: number[] | null, avatarMimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("create_account_emoticon_pack", { clientId, name, usage, avatarBytes, avatarMimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updateAccountEmoticonPack(clientId: string, stateKey: string, name: string, usage: EmoticonUsage, avatarBytes: number[] | null, avatarMimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_account_emoticon_pack", { clientId, stateKey, name, usage, avatarBytes, avatarMimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteAccountEmoticonPack(clientId: string, stateKey: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_account_emoticon_pack", { clientId, stateKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async createAccountEmoticon(clientId: string, stateKey: string, shortcode: string, usage: EmoticonUsage, data: number[], mimeType: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("create_account_emoticon", { clientId, stateKey, shortcode, usage, data, mimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updateAccountEmoticon(clientId: string, stateKey: string, previousShortcode: string, shortcode: string, usage: EmoticonUsage, data: number[] | null, mimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_account_emoticon", { clientId, stateKey, previousShortcode, shortcode, usage, data, mimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteAccountEmoticon(clientId: string, stateKey: string, shortcode: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_account_emoticon", { clientId, stateKey, shortcode }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async removeGlobalEmoticonPack(clientId: string, roomId: string, stateKey: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("remove_global_emoticon_pack", { clientId, roomId, stateKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async addGlobalEmoticonPack(clientId: string, roomId: string, stateKey: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("add_global_emoticon_pack", { clientId, roomId, stateKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getEmojiCacheStats(): Promise<EmojiCacheStats> {
        return await invoke("get_emoji_cache_stats");
    },
    async eagerlyEmojiCache(clientId: string, roomId: string): Promise<Result<number, CommandError>> {
        try {
            return { status: "ok", data: await invoke("eagerly_cache_room_emoji", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async runEmojiRepairWorker(clientId?: string | null): Promise<Result<EmojiRepairRunResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("run_emoji_repair_worker", { clientId: clientId ?? null }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async recordRoomEmoticonFetchFailure(clientId: string, roomId: string, emojiId: string, url?: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("record_room_emoticon_fetch_failure", { clientId, roomId, emojiId, url: url ?? null }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async recordRoomEmoticonValidated(clientId: string, roomId: string, emojiId: string, url?: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("record_room_emoticon_validated", { clientId, roomId, emojiId, url: url ?? null }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSpaces(clientId: string): Promise<Result<SpaceSummary[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_spaces", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSpaceRailSnapshot(clientId: string): Promise<Result<SpaceRailSnapshot, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_space_rail_snapshot", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSpaceRoomFilters(clientId: string): Promise<Result<SpaceRoomFilter[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_space_room_filters", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceOrder(clientId: string, orderedSpaceIds: string[], generation?: number): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_order", { clientId, orderedSpaceIds, generation }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async addSpaceChild(clientId: string, parentSpaceId: string, childId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("add_space_child", { clientId, parentSpaceId, childId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async removeSpaceChild(clientId: string, parentSpaceId: string, childId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("remove_space_child", { clientId, parentSpaceId, childId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSpaceSettings(clientId: string, spaceId: string): Promise<Result<SpaceSettingsState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_space_settings", { clientId, spaceId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSpaceMembers(clientId: string, spaceId: string): Promise<Result<MemberInfo[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_space_members", { clientId, spaceId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSpaceModerationState(clientId: string, spaceId: string): Promise<Result<RoomModerationState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_space_moderation_state", { clientId, spaceId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async muteSpaceUser(clientId: string, spaceId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("mute_space_user", { clientId, spaceId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async unmuteSpaceUser(clientId: string, spaceId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("unmute_space_user", { clientId, spaceId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async kickSpaceUser(clientId: string, spaceId: string, userId: string, reason: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("kick_space_user", { clientId, spaceId, userId, reason }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async banSpaceUser(clientId: string, spaceId: string, userId: string, reason: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("ban_space_user", { clientId, spaceId, userId, reason }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async unbanSpaceUser(clientId: string, spaceId: string, userId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("unban_space_user", { clientId, spaceId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceAvatar(clientId: string, spaceId: string, avatarBytes: number[] | null, avatarMimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_avatar", { clientId, spaceId, avatarBytes, avatarMimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceBanner(clientId: string, spaceId: string, bannerBytes: number[] | null, bannerMimeType: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_banner", { clientId, spaceId, bannerBytes, bannerMimeType }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceJoinRule(clientId: string, spaceId: string, joinRule: SpaceJoinRule): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_join_rule", { clientId, spaceId, joinRule }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceGuestAccess(clientId: string, spaceId: string, guestAccess: SpaceGuestAccess): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_guest_access", { clientId, spaceId, guestAccess }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceHistoryVisibility(clientId: string, spaceId: string, historyVisibility: SpaceHistoryVisibility): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_history_visibility", { clientId, spaceId, historyVisibility }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceCanonicalAlias(clientId: string, spaceId: string, canonicalAlias?: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_canonical_alias", { clientId, spaceId, canonicalAlias: canonicalAlias ?? null }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async addSpaceLocalAlias(clientId: string, spaceId: string, alias: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("add_space_local_alias", { clientId, spaceId, alias }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async removeSpaceLocalAlias(clientId: string, spaceId: string, alias: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("remove_space_local_alias", { clientId, spaceId, alias }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceDirectoryVisibility(clientId: string, spaceId: string, visibility: RoomDirectoryVisibility): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_directory_visibility", { clientId, spaceId, visibility }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSpaceNotificationSetting(clientId: string, spaceId: string, mode: RoomNotificationModeSetting): Promise<Result<SpaceNotificationUpdateResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_space_notification_setting", { clientId, spaceId, mode }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async openSpaceBranch(clientId: string, spaceId: string): Promise<Result<SpaceBranchSnapshot, CommandError>> {
        try {
            return { status: "ok", data: await invoke("open_space_branch", { clientId, spaceId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSpaceBranchSnapshot(clientId: string, branchId: string): Promise<Result<SpaceBranchSnapshot, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_space_branch_snapshot", { clientId, branchId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async paginateSpaceBranch(clientId: string, branchId: string): Promise<Result<SpaceBranchSnapshot, CommandError>> {
        try {
            return { status: "ok", data: await invoke("paginate_space_branch", { clientId, branchId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async resetSpaceBranch(clientId: string, branchId: string): Promise<Result<SpaceBranchSnapshot, CommandError>> {
        try {
            return { status: "ok", data: await invoke("reset_space_branch", { clientId, branchId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async closeSpaceBranch(clientId: string, branchId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("close_space_branch", { clientId, branchId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getPreference(key: string): Promise<PreferenceValue> {
        return await invoke("get_preference", { key });
    },
    async setPreference(key: string, value: PreferenceValue): Promise<void> {
        await invoke("set_preference", { key, value });
    },
    async fetchUrlPreview(url: string): Promise<Result<UrlPreview | null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("fetch_url_preview", { url }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async fetchGifSearch(clientId: string | null, expectedBaseUrl: string, endpoint: GifSearchEndpointKind): Promise<Result<AuthenticatedGifSearchResponse, CommandError>> {
        try {
            return { status: "ok", data: await invoke("fetch_gif_search", { clientId, expectedBaseUrl, endpoint }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getGifSearchAuthStatus(clientId: string): Promise<Result<GifSearchAuthStatus, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_gif_search_auth_status", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setGifSearchApiKey(clientId: string, expectedBaseUrl: string, apiKey: string): Promise<Result<GifSearchAuthStatus, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_gif_search_api_key", { clientId, expectedBaseUrl, apiKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async clearGifSearchApiKey(clientId: string): Promise<Result<GifSearchAuthStatus, CommandError>> {
        try {
            return { status: "ok", data: await invoke("clear_gif_search_api_key", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setGifSearchAuthMode(clientId: string, mode: GifSearchAuthMode): Promise<Result<GifSearchAuthStatus, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_gif_search_auth_mode", { clientId, mode }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSecurityState(clientId: string): Promise<Result<SecurityState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_security_state", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getDevices(clientId: string): Promise<Result<DeviceInfo[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_devices", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getUserIdentityVerificationState(clientId: string, userId: string): Promise<Result<UserIdentityVerificationState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_user_identity_verification_state", { clientId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getIgnoredDeviceTrustOverrides(clientId: string, userId: string): Promise<Result<IgnoredDeviceTrustOverride[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_ignored_device_trust_overrides", { clientId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async requestSelfVerification(clientId: string): Promise<Result<VerificationFlowRef, CommandError>> {
        try {
            return { status: "ok", data: await invoke("request_self_verification", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async requestDeviceVerification(clientId: string, deviceId: string): Promise<Result<VerificationFlowRef, CommandError>> {
        try {
            return { status: "ok", data: await invoke("request_device_verification", { clientId, deviceId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async requestUserVerification(clientId: string, userId: string): Promise<Result<VerificationFlowRef, CommandError>> {
        try {
            return { status: "ok", data: await invoke("request_user_verification", { clientId, userId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async acceptVerification(clientId: string, flow: VerificationFlowRef): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("accept_verification", { clientId, flow }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async confirmSasVerification(clientId: string, flow: VerificationFlowRef): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("confirm_sas_verification", { clientId, flow }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async mismatchSasVerification(clientId: string, flow: VerificationFlowRef): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("mismatch_sas_verification", { clientId, flow }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cancelVerification(clientId: string, flow: VerificationFlowRef): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cancel_verification", { clientId, flow }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSasEmojis(clientId: string, flow: VerificationFlowRef): Promise<Result<SasEmoji[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_sas_emojis", { clientId, flow }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getVerificationFlowState(clientId: string, flow: VerificationFlowRef): Promise<Result<VerificationFlowState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_verification_flow_state", { clientId, flow }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getVerificationSessions(clientId: string): Promise<Result<VerificationSession[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_verification_sessions", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async resetIgnoredDeviceTrust(clientId: string, userId: string, deviceId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("reset_ignored_device_trust", { clientId, userId, deviceId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteDevice(clientId: string, deviceId: string, password: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_device", { clientId, deviceId, password }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cleanupAllOtherSessions(clientId: string, password: string): Promise<Result<number, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cleanup_all_other_sessions", { clientId, password }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async enableRecovery(clientId: string): Promise<Result<RecoveryKeyCreationResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("enable_recovery", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async changeRecoveryKey(clientId: string): Promise<Result<RecoveryKeyCreationResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("change_recovery_key", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async resetIdentity(clientId: string): Promise<Result<IdentityResetResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("reset_identity", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async continueResetIdentityWithPassword(clientId: string, password: string, uiaaSession: string | null): Promise<Result<IdentityResetResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("continue_reset_identity_with_password", { clientId, password, uiaaSession }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async continueResetIdentityOauth(clientId: string): Promise<Result<IdentityResetResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("continue_reset_identity_oauth", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async cancelResetIdentity(clientId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("cancel_reset_identity", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async recoverWithRecoveryKey(clientId: string, recoveryKey: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("recover_with_recovery_key", { clientId, recoveryKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async restoreRoomKeysFromBackup(clientId: string, roomId: string): Promise<Result<RoomKeyBackupRestoreResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("restore_room_keys_from_backup", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async diagnoseUnableToDecrypt(clientId: string, roomId: string, eventId: string): Promise<Result<UnableToDecryptDiagnostics, CommandError>> {
        try {
            return { status: "ok", data: await invoke("diagnose_unable_to_decrypt", { clientId, roomId, eventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },

    // ── VoIP ──────────────────────────────────────────────
    async resolveRoomVoiceFocus(clientId: string, roomId: string): Promise<Result<VoipFocusResolution, CommandError>> {
        try {
            return { status: "ok", data: await invoke("resolve_room_voice_focus", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async approveRoomVoiceSubscriberFocus(sessionId: string, approvedFocusOrigin: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("approve_room_voice_subscriber_focus", { sessionId, approvedFocusOrigin }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async joinRoomVoice(clientId: string, roomId: string, audio: VoipAudioSessionConfig, microphoneTransmissionEnabled: boolean, microphoneTransmissionRevision: number, approvedFocusOrigin: string | null = null, mutedRemoteUserIds: string[] = [], mutedRemoteCaptureAudioUserIds: string[] = [], callIntent: RtcCallIntent | null = null): Promise<Result<VoipJoinResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("join_room_voice", { clientId, roomId, audio, microphoneTransmissionEnabled, microphoneTransmissionRevision, approvedFocusOrigin, mutedRemoteUserIds, mutedRemoteCaptureAudioUserIds, callIntent }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async leaveCall(sessionId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("leave_call", { sessionId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getNativeVoiceAudioDevices(): Promise<Result<VoipAudioDeviceInfo[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_native_voice_audio_devices") };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomVoiceMicrophoneMuted(sessionId: string, muted: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_voice_microphone_muted", { sessionId, muted }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomVoiceMicrophoneTransmissionEnabled(sessionId: string, enabled: boolean, revision: number): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_voice_microphone_transmission_enabled", { sessionId, enabled, revision }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomVoiceDeafened(sessionId: string, deafened: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_voice_deafened", { sessionId, deafened }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomVoiceRemoteParticipantMuted(sessionId: string, userId: string, muted: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_voice_remote_participant_muted", { sessionId, userId, muted }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomVoiceRemoteCaptureAudioMuted(sessionId: string, userId: string, muted: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_voice_remote_capture_audio_muted", { sessionId, userId, muted }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomVoiceRemoteVideoWatched(sessionId: string, participantIdentity: string, trackSid: string, watched: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_voice_remote_video_watched", { sessionId, participantIdentity, trackSid, watched }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomVoiceVideoStats(sessionId: string, participantIdentity: string, trackSid: string): Promise<Result<VoipVideoStreamStats | null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_voice_video_stats", { sessionId, participantIdentity, trackSid }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomVoiceConnectionStats(sessionId: string): Promise<Result<VoipVoiceConnectionStats, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_voice_connection_stats", { sessionId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async switchRoomVoiceInputDevice(sessionId: string, deviceId: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("switch_room_voice_input_device", { sessionId, deviceId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async switchRoomVoiceOutputDevice(sessionId: string, deviceId: string | null): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("switch_room_voice_output_device", { sessionId, deviceId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomVoiceAudioProcessing(sessionId: string, config: VoipAudioProcessingConfig): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_voice_audio_processing", { sessionId, config }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async startRoomVoiceScreenShare(sessionId: string, config: VoipScreenShareConfig): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("start_room_voice_screen_share", { sessionId, config }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async stopRoomVoiceScreenShare(sessionId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("stop_room_voice_screen_share", { sessionId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomVoiceScreenSharePreviewEnabled(sessionId: string, enabled: boolean): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_voice_screen_share_preview_enabled", { sessionId, enabled }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getNativeScreenShareCapabilities(): Promise<Result<VoipScreenShareCapabilities, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_native_screen_share_capabilities") };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomVoiceE2eeStatus(clientId: string, roomId: string): Promise<Result<VoipE2eeStatus, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_voice_e2ee_status", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getDirectCallEligibility(clientId: string, roomId: string): Promise<Result<DirectCallEligibility, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_direct_call_eligibility", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendRtcCallNotification(clientId: string, roomId: string, directTargetUserId: string, callIntent: RtcCallIntent, callMemberEventId: string, lifetimeMs: number): Promise<Result<string, CommandError>> {
        try {
            return { status: "ok", data: await invoke("send_rtc_call_notification", { clientId, roomId, directTargetUserId, callIntent, callMemberEventId, lifetimeMs }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sendRtcCallDecline(clientId: string, roomId: string, notificationEventId: string): Promise<Result<null, CommandError>> {
        try {
            return { status: "ok", data: await invoke("send_rtc_call_decline", { clientId, roomId, notificationEventId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getAccountSoundboardState(clientId: string): Promise<Result<AccountSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_account_soundboard_state", { clientId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async createPersonalSoundboardPack(clientId: string, displayName: string, packKey: string | null = null, avatarBytes: number[] | null = null, attribution: string | null = null): Promise<Result<AccountSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("create_personal_soundboard_pack", { clientId, packKey, displayName, avatarBytes, attribution }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updatePersonalSoundboardPack(clientId: string, packKey: string, displayName: string | null = null, avatarBytes: number[] | null = null, clearAvatar: boolean | null = null, attribution: string | null = null): Promise<Result<AccountSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_personal_soundboard_pack", { clientId, packKey, displayName, avatarBytes, clearAvatar, attribution }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deletePersonalSoundboardPack(clientId: string, packKey: string): Promise<Result<AccountSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_personal_soundboard_pack", { clientId, packKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async addPersonalSoundboardSound(clientId: string, packKey: string, shortcode: string, body: string, audioBytes: number[], emoji: string | null = null, emojiUrl: string | null = null, volume: number | null = null, durationMs: number | null = null): Promise<Result<SoundboardPack, CommandError>> {
        try {
            return { status: "ok", data: await invoke("add_personal_soundboard_sound", { clientId, packKey, shortcode, body, audioBytes, durationMs, emoji, emojiUrl, volume }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updatePersonalSoundboardSound(clientId: string, packKey: string, shortcode: string, body: string | null = null, audioBytes: number[] | null = null, emoji: string | null = null, clearEmoji: boolean | null = null, emojiUrl: string | null = null, clearEmojiUrl: boolean | null = null, volume: number | null = null, durationMs: number | null = null): Promise<Result<SoundboardPack, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_personal_soundboard_sound", { clientId, packKey, shortcode, body, audioBytes, durationMs, emoji, clearEmoji, emojiUrl, clearEmojiUrl, volume }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deletePersonalSoundboardSound(clientId: string, packKey: string, shortcode: string): Promise<Result<SoundboardPack, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_personal_soundboard_sound", { clientId, packKey, shortcode }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async subscribeSoundboardPack(clientId: string, roomId: string, packKey: string): Promise<Result<SubscribedSoundboardPackRef[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("subscribe_soundboard_pack", { clientId, roomId, packKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async unsubscribeSoundboardPack(clientId: string, roomId: string, packKey: string): Promise<Result<SubscribedSoundboardPackRef[], CommandError>> {
        try {
            return { status: "ok", data: await invoke("unsubscribe_soundboard_pack", { clientId, roomId, packKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setSoundboardPreferences(clientId: string, preferences: SoundboardPreferences): Promise<Result<SoundboardPreferences, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_soundboard_preferences", { clientId, preferences }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async recreatePersonalSoundboardVault(clientId: string, purgeMissingRefs: boolean): Promise<Result<AccountSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("recreate_personal_soundboard_vault", { clientId, purgeMissingRefs }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async sharePersonalSoundboardPack(clientId: string, packKey: string, inviteUserIds: string[] = []): Promise<Result<SharedSoundboardPackResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("share_personal_soundboard_pack", { clientId, packKey, inviteUserIds }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getRoomSoundboardState(clientId: string, roomId: string): Promise<Result<RoomSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_room_soundboard_state", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async getSoundboardPickerCatalog(clientId: string, roomId: string): Promise<Result<SoundboardPickerCatalog, CommandError>> {
        try {
            return { status: "ok", data: await invoke("get_soundboard_picker_catalog", { clientId, roomId }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async createRoomSoundboardPack(clientId: string, roomId: string, displayName: string, packKey: string | null = null, avatarBytes: number[] | null = null, attribution: string | null = null): Promise<Result<RoomSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("create_room_soundboard_pack", { clientId, roomId, packKey, displayName, avatarBytes, attribution }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updateRoomSoundboardPack(clientId: string, roomId: string, packKey: string, displayName: string | null = null, avatarBytes: number[] | null = null, clearAvatar: boolean | null = null, attribution: string | null = null): Promise<Result<RoomSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_room_soundboard_pack", { clientId, roomId, packKey, displayName, avatarBytes, clearAvatar, attribution }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteRoomSoundboardPack(clientId: string, roomId: string, packKey: string): Promise<Result<RoomSoundboardState, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_room_soundboard_pack", { clientId, roomId, packKey }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async addRoomSoundboardSound(clientId: string, roomId: string, packKey: string, shortcode: string, body: string, audioBytes: number[], emoji: string | null = null, emojiUrl: string | null = null, volume: number | null = null, durationMs: number | null = null, encryptAudio: boolean | null = null): Promise<Result<SoundboardPack, CommandError>> {
        try {
            return { status: "ok", data: await invoke("add_room_soundboard_sound", { clientId, roomId, packKey, shortcode, body, audioBytes, durationMs, emoji, emojiUrl, volume, encryptAudio }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async updateRoomSoundboardSound(clientId: string, roomId: string, packKey: string, shortcode: string, body: string | null = null, audioBytes: number[] | null = null, emoji: string | null = null, clearEmoji: boolean | null = null, emojiUrl: string | null = null, clearEmojiUrl: boolean | null = null, volume: number | null = null, durationMs: number | null = null, encryptAudio: boolean | null = null): Promise<Result<SoundboardPack, CommandError>> {
        try {
            return { status: "ok", data: await invoke("update_room_soundboard_sound", { clientId, roomId, packKey, shortcode, body, audioBytes, durationMs, emoji, clearEmoji, emojiUrl, clearEmojiUrl, volume, encryptAudio }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async deleteRoomSoundboardSound(clientId: string, roomId: string, packKey: string, shortcode: string): Promise<Result<SoundboardPack, CommandError>> {
        try {
            return { status: "ok", data: await invoke("delete_room_soundboard_sound", { clientId, roomId, packKey, shortcode }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async setRoomSoundboardPolicy(clientId: string, roomId: string, policy: RoomSoundboardPolicy): Promise<Result<RoomSoundboardPolicy, CommandError>> {
        try {
            return { status: "ok", data: await invoke("set_room_soundboard_policy", { clientId, roomId, policy }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async prefetchSoundboardPack(clientId: string, items: SoundboardPrefetchItem[]): Promise<Result<SoundboardPrefetchResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("prefetch_soundboard_pack", { clientId, items }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async triggerRoomVoiceSoundboard(clientId: string, roomId: string, mxc: string, shortcode: string, body: string | null = null, emoji: string | null = null, sha256: string | null = null, volume: number | null = null, compatPcmBase64: string | null = null): Promise<Result<SoundboardTriggerResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("trigger_room_voice_soundboard", { clientId, roomId, mxc, shortcode, body, emoji, sha256, volume, compatPcmBase64 }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
    async stopRoomVoiceSoundboard(clientId: string, roomId: string, playId: string | null = null, all: boolean | null = null): Promise<Result<SoundboardStopResult, CommandError>> {
        try {
            return { status: "ok", data: await invoke("stop_room_voice_soundboard", { clientId, roomId, playId, all }) };
        } catch (e) {
            if (e instanceof Error) throw e;
            else return { status: "error", error: e as any };
        }
    },
}

export type Result<T, E> =
    | { status: "ok"; data: T }
    | { status: "error"; error: E };

/** types **/
"#;

    fn bindings_typescript() -> String {
        let mut types = ContractCatalog::default();
        types
            .register::<tungstn_ipc_types::events::AppEvent>()
            .register::<HomeserverInfo>()
            .register::<tungstn_ipc_types::TokenRegistrationResult>()
            .register::<tungstn_ipc_types::OAuthAuthorization>()
            .register::<tungstn_ipc_types::QrLoginAttempt>()
            .register::<tungstn_ipc_types::QrLoginContinuation>()
            .register::<SsoFlow>()
            .register::<PasswordResetEmailResult>()
            .register::<LoginResult>()
            .register::<LogoutOutcome>()
            .register::<tungstn_ipc_types::GifSearchAuthMode>()
            .register::<tungstn_ipc_types::GifSearchAuthStatus>()
            .register::<tungstn_ipc_types::GifSearchEndpointKind>()
            .register::<tungstn_ipc_types::AuthenticatedGifSearchResponse>()
            .register::<SessionRestoreReport>()
            .register::<MyProfile>()
            .register::<UserProfile>()
            .register::<ProfileFieldSupport>()
            .register::<IgnoredUserEntry>()
            .register::<IgnoredUsersState>()
            .register::<RoomVersionStability>()
            .register::<RoomVersionCapabilityEntry>()
            .register::<RoomVersionsCapability>()
            .register::<DeviceInfo>()
            .register::<DeviceVerificationState>()
            .register::<UserIdentityVerificationState>()
            .register::<IgnoredDeviceTrustOverride>()
            .register::<CrossSigningPrivateKeyState>()
            .register::<SecurityRecoveryState>()
            .register::<SecurityBackupState>()
            .register::<RemoteBackupState>()
            .register::<SecurityState>()
            .register::<CrossSigningAuthFlow>()
            .register::<CrossSigningAuthError>()
            .register::<CrossSigningAuthRequired>()
            .register::<RecoveryKeyCreationResult>()
            .register::<IdentityResetResult>()
            .register::<RoomKeyBackupRestoreResult>()
            .register::<UnableToDecryptDiagnostics>()
            .register::<UnableToDecryptEventCacheDiagnostics>()
            .register::<UnableToDecryptCryptoStoreDiagnostics>()
            .register::<UnableToDecryptKeyRequestDiagnostics>()
            .register::<VerificationFlowRef>()
            .register::<VerificationFlowState>()
            .register::<VerificationDirection>()
            .register::<VerificationAction>()
            .register::<VerificationCancellation>()
            .register::<VerificationSessionState>()
            .register::<VerificationSession>()
            .register::<SasEmoji>()
            .register::<AccountEmoticonState>()
            .register::<EmojiCacheStats>()
            .register::<RoomSummary>()
            .register::<RoomAccessPreview>()
            .register::<RoomAccessSettingsState>()
            .register::<RoomAttachmentUpload>()
            .register::<RoomUploadedAttachment>()
            .register::<MediaUploadConfig>()
            .register::<RoomMembership>()
            .register::<RoomDirectoryVisibility>()
            .register::<RoomJoinRule>()
            .register::<RoomGuestAccess>()
            .register::<RoomHistoryVisibility>()
            .register::<RoomModerationMember>()
            .register::<RoomModerationState>()
            .register::<RoomPowerLevelUser>()
            .register::<RoomPowerLevelEvent>()
            .register::<RoomPowerLevelDefaults>()
            .register::<RoomPowerLevelState>()
            .register::<RoomPowerLevelDefaultsPatch>()
            .register::<PowerLevelTagIcon>()
            .register::<PowerLevelTag>()
            .register::<PowerLevelTagInput>()
            .register::<PowerLevelTagSource>()
            .register::<RoomPowerLevelTags>()
            .register::<KnockRequestSummary>()
            .register::<RoomKnockRequests>()
            .register::<RoomBridgeReference>()
            .register::<RoomBridgeStateEvent>()
            .register::<RoomBridgeState>()
            .register::<RoomPollHistoryAnswer>()
            .register::<RoomPollHistoryEntry>()
            .register::<RoomPollHistoryState>()
            .register::<GlobalNotificationState>()
            .register::<RoomNotificationState>()
            .register::<RoomNotificationModeSetting>()
            .register::<RoomNotificationSettingsState>()
            .register::<SpaceNotificationMode>()
            .register::<SpaceNotificationSummary>()
            .register::<SpaceNotificationUpdateResult>()
            .register::<SpaceNotificationState>()
            .register::<CreateRoomRequest>()
            .register::<Emoticon>()
            .register::<EmoticonPack>()
            .register::<EmoticonPackRef>()
            .register::<GlobalEmoticonPack>()
            .register::<ImagePack>()
            .register::<ImagePackImage>()
            .register::<EmoticonUsage>()
            .register::<RoomEmoticonState>()
            .register::<AccountImagePackRoomRef>()
            .register::<TungstnEmojiMeta>()
            .register::<TungstnEmojiRepair>()
            .register::<TungstnEmojiRepairRequest>()
            .register::<EventContent>()
            .register::<EventStatus>()
            .register::<ReactionGroup>()
            .register::<MessageReaction>()
            .register::<MessageReactionPage>()
            .register::<TimelineDiff>()
            .register::<TimelineEventData>()
            .register::<TimelineItemData>()
            .register::<TimelineReceiptType>()
            .register::<FullyReadMarkerMode>()
            .register::<TimelineReadReceiptEntry>()
            .register::<TimelineEventReadReceipts>()
            .register::<TimelineReadReceiptDelta>()
            .register::<TimelineEventReadReceiptsPage>()
            .register::<ThreadReplyAction>()
            .register::<ThreadSubmissionState>()
            .register::<TimelineScope>()
            .register::<TimelineView>()
            .register::<RoomThreadCard>()
            .register::<RoomThreadReply>()
            .register::<RoomThreadSender>()
            .register::<RoomThreadSummary>()
            .register::<RoomThreadPage>()
            .register::<ResolvedEventNavigation>()
            .register::<TimelineSubscription>()
            .register::<WarmRoomIntentKind>()
            .register::<WarmRoomIntentResult>()
            .register::<WarmingCandidateKind>()
            .register::<WarmingCandidate>()
            .register::<SetWarmingContextResult>()
            .register::<TimelinePaginationDirection>()
            .register::<TimelinePaginationReason>()
            .register::<TimelinePaginationOptions>()
            .register::<TimelinePaginationResult>()
            .register::<LocalSendFailureAction>()
            .register::<LocalSendFailureScope>()
            .register::<LocalSendFailureResolutionResult>()
            .register::<MemberInfo>()
            .register::<MemberPresence>()
            .register::<MemberRole>()
            .register::<PreferenceValue>()
            .register::<PushRule>()
            .register::<Permissions>()
            .register::<EmojiRepairRunResult>()
            .register::<RoomType>()
            .register::<RoomVisibility>()
            .register::<SearchScope>()
            .register::<SearchResultSource>()
            .register::<SearchWarning>()
            .register::<SearchContextEvent>()
            .register::<SearchResult>()
            .register::<SearchResponse>()
            .register::<SearchIndexStatus>()
            .register::<SearchIndexRoomKind>()
            .register::<SearchIndexRoomStats>()
            .register::<SearchIndexJobState>()
            .register::<SearchIndexJob>()
            .register::<SpaceSummary>()
            .register::<RailUnreadCounts>()
            .register::<SpaceRailBadges>()
            .register::<SpaceRailBadgeSnapshot>()
            .register::<SpaceRailGroup>()
            .register::<SpaceRailSnapshot>()
            .register::<SpaceRoomFilter>()
            .register::<SpaceJoinRule>()
            .register::<SpaceGuestAccess>()
            .register::<SpaceHistoryVisibility>()
            .register::<SpaceBranchPagination>()
            .register::<SpaceBranchRoom>()
            .register::<SpaceBranchSnapshot>()
            .register::<SpaceSettingsState>()
            .register::<ClientSyncStatus>()
            .register::<SyncLifecycle>()
            .register::<RoomListStatus>()
            .register::<UrlPreview>()
            .register::<DirectCallEligibility>()
            .register::<RtcCallIntent>()
            .register::<tungstn_ipc_types::VoipFocusSource>()
            .register::<tungstn_ipc_types::VoipFocusResolution>()
            .register::<VoipJoinResult>()
            .register::<VoipE2eeAuthority>()
            .register::<VoipE2eeStatus>()
            .register::<VoipAudioDeviceKind>()
            .register::<VoipAudioDeviceInfo>()
            .register::<VoipAudioProcessingConfig>()
            .register::<VoipAudioSessionConfig>()
            .register::<VoipScreenShareConfig>()
            .register::<VoipScreenAudioSourceKind>()
            .register::<VoipScreenAudioCandidate>()
            .register::<VoipScreenCaptureBackend>()
            .register::<VoipScreenCaptureMemoryPath>()
            .register::<VoipScreenCaptureSourceKind>()
            .register::<VoipVideoAcceleration>()
            .register::<VoipVideoCodec>()
            .register::<VoipJitterBufferMinimumDelayState>()
            .register::<VoipVideoStreamDirection>()
            .register::<VoipVideoStreamStats>()
            .register::<VoipVoiceConnectionStats>()
            .register::<VoipScreenShareCapabilities>()
            .register::<VoipScreenShareRuntime>()
            .register::<VoipMediaSessionLifecycle>()
            .register::<VoipMediaConnectionQuality>()
            .register::<VoipMediaParticipantState>()
            .register::<VoipMediaPublicationKind>()
            .register::<VoipMediaPublicationSource>()
            .register::<VoipMediaSubscriptionState>()
            .register::<VoipMediaPublication>()
            .register::<VoipMediaParticipant>()
            .register::<VoipMediaSessionSnapshot>()
            .register::<VoipRoomParticipant>()
            .register::<IceCandidate>()
            .register::<SoundboardItem>()
            .register::<SoundboardPackScope>()
            .register::<SoundboardPack>()
            .register::<RoomSoundboardPolicy>()
            .register::<RoomSoundboardState>()
            .register::<SoundboardPickerSectionKind>()
            .register::<SoundboardPickerRoomKind>()
            .register::<SoundboardPickerSound>()
            .register::<SoundboardPickerRoomGroup>()
            .register::<SoundboardPickerSection>()
            .register::<SoundboardPickerCatalog>()
            .register::<SoundboardFavoriteRef>()
            .register::<SoundboardEntranceRef>()
            .register::<SoundboardPreferences>()
            .register::<PersonalSoundboardVaultStatus>()
            .register::<SubscribedSoundboardPackRef>()
            .register::<AccountSoundboardState>()
            .register::<SharedSoundboardPackResult>()
            .register::<SoundboardShareInviteFailure>()
            .register::<SoundboardPrefetchItem>()
            .register::<SoundboardPrefetchResult>()
            .register::<SoundboardTriggerRequest>()
            .register::<SoundboardTriggerResult>()
            .register::<SoundboardStopResult>()
            .register::<SoundboardAudioResponse>()
            .register::<CommandError>()
            .register::<ErrorKind>();

        let type_defs = types.typescript();
        let type_defs = type_defs
            .lines()
            .map(str::trim_end)
            .collect::<Vec<_>>()
            .join("\n");
        format!("{}\n{}\n", COMMANDS.trim_start(), type_defs.trim())
    }

    #[test]
    fn generated_wire_artifacts_match_checked_in_snapshots() {
        crate::binding_export::assert_current(&bindings_typescript(), COMMANDS, CORE_COMMAND_IDS);
    }
    #[test]
    fn bindings_typescript_renders_read_marker_contracts() {
        let rendered = bindings_typescript();
        assert!(rendered.contains("export type FullyReadMarkerMode ="));
        assert!(rendered.contains("\"advance_only\""));
        assert!(rendered.contains("\"explicit_reposition\""));
        assert!(rendered.contains("domain: \"RoomReadMarkerUpdated\""));
        assert!(rendered.contains("fullyReadEventId?: string | null;"));
        assert!(rendered.contains("isMarkedUnread?: boolean;"));
        assert!(rendered.contains("is_marked_unread?: boolean"));
        assert!(rendered.contains("await invoke(\"mark_room_as_read\""));
        assert!(rendered.contains("await invoke(\"set_room_marked_unread\""));
    }
    #[test]
    fn bindings_typescript_renders_read_receipt_contracts() {
        let rendered = bindings_typescript();
        assert!(rendered.contains("export type TimelineReadReceiptEntry ="));
        assert!(rendered.contains("export type TimelineEventReadReceipts ="));
        assert!(rendered.contains("export type TimelineReadReceiptDelta ="));
        assert!(rendered.contains("export type TimelineEventReadReceiptsPage ="));
        assert!(rendered.contains("domain: \"TimelineReadReceiptsUpdated\""));
        assert!(rendered.contains("readReceipts?:"));
        assert!(rendered.contains("await invoke(\"get_event_read_receipts\""));
    }
    #[test]
    fn bindings_typescript_renders_space_notification_contracts() {
        let rendered = bindings_typescript();
        assert!(rendered.contains("export type SpaceNotificationMode ="));
        assert!(rendered.contains("export type SpaceNotificationSummary ="));
        assert!(rendered.contains("export type SpaceNotificationUpdateResult ="));
        assert!(rendered.contains("space_notifications?:"));
        assert!(rendered.contains("domain: \"SpaceNotificationUpdateProgress\""));
        assert!(rendered.contains("await invoke(\"set_space_notification_setting\""));
    }
    #[test]
    fn bindings_typescript_renders_trimmed_timeline_event_and_raw_json_command() {
        let rendered = bindings_typescript();
        assert!(!rendered.contains("raw_json: JsonValue;"));
        assert!(rendered.contains("remote_transaction_id?: string | null;"));
        assert!(rendered.contains("is_replacement?: boolean;"));
        assert!(rendered.contains("rtc_raw_type?: string | null;"));
        assert!(rendered.contains("await invoke(\"get_timeline_event_raw_json\""));
    }
    #[test]
    fn bindings_typescript_renders_warm_room_intent_contract() {
        let rendered = bindings_typescript();
        assert!(rendered.contains("export type WarmRoomIntentKind = \"hover\" | \"press\""));
        assert!(rendered.contains("export type WarmRoomIntentResult ="));
        assert!(rendered.contains("await invoke(\"warm_room_intent\""));
    }
    #[test]
    fn bindings_typescript_renders_set_warming_context_contract() {
        let rendered = bindings_typescript();
        assert!(rendered.contains("export type WarmingCandidateKind = \"text\" | \"voice\""));
        assert!(rendered.contains("export type WarmingCandidate ="));
        assert!(rendered.contains("export type SetWarmingContextResult ="));
        assert!(rendered.contains("await invoke(\"set_warming_context\""));
    }
    #[test]
    fn export_bindings() {
        crate::binding_export::write(&bindings_typescript(), CORE_COMMAND_IDS);
    }

    #[tokio::test]
    async fn inflight_request_byte_semaphore_caps_concurrent_large_frames_and_releases_permits() {
        use std::sync::Arc;
        use tokio::sync::Semaphore;

        let concurrency = Arc::new(Semaphore::new(super::MAX_CONCURRENT_REQUESTS));
        let budget = Arc::new(Semaphore::new(super::MAX_INFLIGHT_REQUEST_UNITS));
        let large_frame_bytes = crate::request_lines::MAX_REQUEST_BYTES;
        let large_frame_permits = super::request_budget_permits(large_frame_bytes);
        assert!(large_frame_permits > 0);
        assert!(large_frame_permits as usize <= super::MAX_INFLIGHT_REQUEST_UNITS);
        assert!(
            (large_frame_permits as usize) * 2 > super::MAX_INFLIGHT_REQUEST_UNITS,
            "two 96 MiB frames must exceed the 160 MiB aggregate byte budget"
        );
        assert_eq!(super::request_budget_permits(0), 1);
        assert_eq!(super::request_budget_permits(1), 1);
        assert_eq!(
            super::request_budget_permits(super::REQUEST_BUDGET_UNIT_BYTES + 1),
            2
        );

        // First 96 MiB upload acquires permits immediately.
        let first = super::try_acquire_request_permits(&concurrency, &budget, large_frame_bytes)
            .expect("first large frame fits within 160 MiB budget");

        // Second concurrent 96 MiB frame is rejected non-blockingly (releasing its concurrency
        // permit too) so the stdin reader loop stays free to process CancelUpload immediately.
        assert!(
            super::try_acquire_request_permits(&concurrency, &budget, large_frame_bytes).is_none(),
            "second concurrent 96 MiB frame must fail fast without blocking stdin"
        );
        assert_eq!(
            concurrency.available_permits(),
            super::MAX_CONCURRENT_REQUESTS - 1,
            "rejected large frame must not leak a concurrency permit"
        );

        // Small control/normal commands still fit within remaining 64 MiB headroom.
        let small = super::try_acquire_request_permits(&concurrency, &budget, 512)
            .expect("small command fits alongside one 96 MiB upload");
        drop(small);

        // Cancelling / completing the first upload releases its permits cleanly.
        drop(first);
        assert_eq!(
            budget.available_permits(),
            super::MAX_INFLIGHT_REQUEST_UNITS
        );
        assert_eq!(
            concurrency.available_permits(),
            super::MAX_CONCURRENT_REQUESTS
        );
        let second = super::try_acquire_request_permits(&concurrency, &budget, large_frame_bytes)
            .expect("large frame succeeds once first upload finishes or is cancelled");
        drop(second);
    }

    #[test]
    fn cancel_download_incoming_frame_parses_strictly_and_bypasses_request_permits() {
        use std::sync::Arc;
        use tokio::sync::Semaphore;

        let cancel_frame = br#"{"cancel_download":"11111111-1111-4111-8111-111111111111"}"#;
        let parsed = serde_json::from_slice::<super::IncomingRequest>(cancel_frame)
            .expect("valid cancel_download frame");
        assert!(matches!(
            parsed,
            super::IncomingRequest::CancelDownload(super::CancelDownloadRequest { ref cancel_download })
                if cancel_download == "11111111-1111-4111-8111-111111111111"
        ));

        // Unknown fields on CancelDownload / CancelUpload must be rejected.
        assert!(
            serde_json::from_slice::<super::IncomingRequest>(
                br#"{"cancel_download":"11111111-1111-4111-8111-111111111111","extra":true}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_slice::<super::IncomingRequest>(
                br#"{"cancel_upload":"req-1","extra":true}"#
            )
            .is_err()
        );

        // Even when all 64 RPC concurrency permits AND the entire 160 MiB byte budget
        // are saturated, CancelDownload is parsed and dispatched before permit acquisition.
        let concurrency = Arc::new(Semaphore::new(super::MAX_CONCURRENT_REQUESTS));
        let budget = Arc::new(Semaphore::new(super::MAX_INFLIGHT_REQUEST_UNITS));
        let _exhausted_concurrency = concurrency
            .clone()
            .try_acquire_many_owned(super::MAX_CONCURRENT_REQUESTS as u32)
            .expect("exhaust concurrency");
        let _exhausted_budget = budget
            .clone()
            .try_acquire_many_owned(super::MAX_INFLIGHT_REQUEST_UNITS as u32)
            .expect("exhaust byte budget");
        assert!(
            super::try_acquire_request_permits(&concurrency, &budget, 64).is_none(),
            "normal RPC commands must be rejected while saturated"
        );
        // Parsing and dispatching CancelDownload does not require acquiring any permit.
        let parsed_under_load = serde_json::from_slice::<super::IncomingRequest>(cancel_frame)
            .expect("cancel_download parses under saturation");
        assert!(matches!(
            parsed_under_load,
            super::IncomingRequest::CancelDownload(_)
        ));
    }
}
