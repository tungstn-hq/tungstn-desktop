//! Events sent from the core event bus over the sidecar bridge.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{
    ClientSyncStatus, MemberPresence, NotificationDeliveryItem, RoomNotificationModeSetting,
    RoomSummary, RtcCallIntent, SpaceRailBadgeSnapshot, SpaceRailSnapshot, SpaceSummary,
    TimelineDiff, TimelineReadReceiptDelta, TimelineScope, TimelineView, VerificationSession,
    VoipE2eeStatus, VoipMediaSessionSnapshot, VoipScreenShareRuntime,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum ThreadRootChange {
    Edited,
    RelationRedacted,
    Redacted,
    KeysReceived,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GlobalShortcutBindingStatus {
    pub command_id: String,
    pub description: String,
    pub preferred_trigger: Option<String>,
    pub trigger_description: Option<String>,
    pub bound: bool,
    #[serde(default)]
    pub unsupported_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub enum GlobalShortcutsPortalState {
    Unavailable,
    Unsupported,
    Ready,
    NeedsSetup,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GlobalShortcutsStatus {
    pub state: GlobalShortcutsPortalState,
    pub message: Option<String>,
    pub version: Option<u32>,
    pub can_configure: bool,
    #[serde(default)]
    pub pending_apply: bool,
    #[serde(default)]
    pub desktop_environment: Option<String>,
    pub shortcuts: Vec<GlobalShortcutBindingStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GlobalShortcutAction {
    Pressed,
    Released,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RtcCallNotificationKind {
    #[default]
    Rtc,
    Legacy,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountRetirementProof {
    pub generation: String,
    pub store_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentUploadPhase {
    Staging,
    Preparing,
    Encrypting,
    Uploading,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUploadProgress {
    pub upload_id: String,
    pub phase: AttachmentUploadPhase,
    pub bytes_sent: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RoomJoinPhase {
    ResolvingAddress,
    JoiningServer,
    SyncingRoom,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoomJoinProgress {
    pub operation_id: String,
    pub client_id: String,
    pub phase: RoomJoinPhase,
    pub server_name: Option<String>,
    pub room_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MediaDownloadPhase {
    Queued,
    Connecting,
    Downloading,
    Verifying,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MediaDownloadErrorCode {
    InvalidSource,
    NotFound,
    Forbidden,
    SessionInvalidated,
    RateLimited,
    TooLarge,
    Stalled,
    Network,
    IntegrityMismatch,
    UnsupportedEncryption,
    DiskFull,
    Cancelled,
    TooManyConcurrentDownloads,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MediaDownloadProgress {
    pub download_id: String,
    pub client_id: String,
    pub phase: MediaDownloadPhase,
    pub bytes_received: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub total_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum MediaDownloadOutcome {
    #[serde(rename_all = "camelCase")]
    Completed {
        staged_filename: String,
        size: u64,
        sha256: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        content_type: Option<String>,
    },
    Cancelled,
    #[serde(rename_all = "camelCase")]
    Failed {
        code: MediaDownloadErrorCode,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        retry_after_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        resumable: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        bytes_received: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        total_bytes: Option<u64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MediaDownloadFinished {
    pub download_id: String,
    pub client_id: String,
    pub outcome: MediaDownloadOutcome,
}

/// A typed event emitted by the core to the frontend.
///
/// Every variant carries all data the frontend needs to update its
/// state — no follow-up queries required for common updates.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "domain", content = "payload")]
pub enum AppEvent {
    // ── Client lifecycle ────────────────────────────────
    ClientAdded {
        client_id: String,
    },
    ClientRemoved {
        client_id: String,
    },
    SyncCompleted {
        client_id: String,
    },
    ClientSyncStatusChanged {
        status: ClientSyncStatus,
    },
    ResyncNeeded {
        missed_events: u64,
    },
    SessionInvalidated {
        client_id: String,
        soft_logout: bool,
        message: String,
        #[serde(default)]
        retirement: Option<AccountRetirementProof>,
    },

    // ── Room list ───────────────────────────────────────
    RoomAdded {
        client_id: String,
        room_id: String,
    },
    RoomRemoved {
        client_id: String,
        room_id: String,
    },
    RoomUpdated {
        client_id: String,
        room_id: String,
    },
    RoomListEntryUpdated {
        room: RoomSummary,
    },
    RoomListEntryRemoved {
        client_id: String,
        room_id: String,
    },
    RoomNotificationModesChanged {
        client_id: String,
    },
    IgnoredUsersChanged {
        client_id: String,
        user_ids: Vec<String>,
    },
    // ── Space hierarchy ─────────────────────────────────
    SpaceAdded {
        client_id: String,
        space_id: String,
    },
    SpaceRemoved {
        client_id: String,
        space_id: String,
    },
    SpaceChildrenChanged {
        client_id: String,
        space_id: String,
    },
    SpaceRailUpdated(SpaceRailSnapshot),
    SpaceRailBadgesUpdated(SpaceRailBadgeSnapshot),
    SpaceNotificationUpdateProgress {
        client_id: String,
        space_id: String,
        operation_id: u64,
        mode: RoomNotificationModeSetting,
        total_rooms: u32,
        completed_rooms: u32,
        failed_rooms: u32,
        done: bool,
    },
    SpaceBranchUpdated {
        client_id: String,
        branch_id: String,
        space_id: String,
        revision: u64,
    },
    SpaceListEntryUpdated {
        space: SpaceSummary,
    },
    SpaceListEntryRemoved {
        client_id: String,
        space_id: String,
    },

    // ── Timeline ────────────────────────────────────────
    /// Diff-based update from the matrix-sdk-ui Timeline subscription.
    /// Sent for rooms whose timeline has been opened via `open_room_timeline`.
    TimelineUpdate {
        #[serde(default)]
        scope: TimelineScope,
        generation: u64,
        client_id: String,
        room_id: String,
        diffs: Vec<TimelineDiff>,
    },

    /// Incremental public read-receipt deltas for an open room or thread timeline.
    TimelineReadReceiptsUpdated {
        view: TimelineView,
        generation: u64,
        updates: Vec<TimelineReadReceiptDelta>,
    },

    /// The ordered, empty-key pin state was replaced, including clearing all pins.
    RoomPinsChanged {
        client_id: String,
        room_id: String,
        event_ids: Vec<String>,
    },

    /// A detached message reference may have received an edit or a decryption key.
    RoomPreviewChanged {
        client_id: String,
        room_id: String,
        event_id: Option<String>,
    },

    /// A synced reply can move its thread even when the room is focused on older history.
    ThreadListActivity {
        client_id: String,
        room_id: String,
        root_id: String,
        timestamp: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        event_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        sender_id: Option<String>,
        #[serde(default)]
        mentions_user: bool,
    },

    /// Own read receipt advanced for a thread (sent locally or synced from another device),
    /// or an unthreaded room receipt synced that can satisfy older threads.
    ThreadReadReceiptUpdated {
        client_id: String,
        room_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        root_id: Option<String>,
        event_id: String,
    },

    /// Room `m.fully_read` account-data marker updated via sync.
    RoomReadMarkerUpdated {
        client_id: String,
        room_id: String,
        event_id: String,
    },

    /// An accepted sync redaction also applies to previews outside the current timeline.
    RoomEventRedacted {
        client_id: String,
        room_id: String,
        event_id: String,
    },

    /// Re-resolve a detached thread root when the SDK receives a change that
    /// can affect it before the thread's own pages have reached the root.
    ThreadRootChanged {
        view: TimelineView,
        generation: u64,
        change: ThreadRootChange,
    },

    // ── Typing ──────────────────────────────────────────
    TypingChanged {
        client_id: String,
        room_id: String,
        user_ids: Vec<String>,
    },

    // ── Presence ─────────────────────────────────────────
    PresenceChanged {
        client_id: String,
        user_id: String,
        presence: MemberPresence,
    },

    /// A room's MatrixRTC `call.member` state changed, so voice participant
    /// rosters and active-session identity maps should refresh immediately.
    RoomVoiceParticipantsChanged {
        client_id: String,
        room_id: String,
    },

    // ── Emoticons ────────────────────────────────────────
    /// Room or account-level emoticon/image-pack state changed via sync.
    /// `room_id` is `Some` for room/space state events and `None` for global
    /// account-data changes (`m.image_pack.rooms`, `im.ponies.emote_rooms`,
    /// `im.ponies.user_emotes`).
    EmoticonsChanged {
        client_id: String,
        room_id: Option<String>,
    },

    // ── VoIP ────────────────────────────────────────────
    /// Emitted when a room voice session ends unexpectedly (heartbeat failure, etc.).
    /// Normal leave is synchronous and does not emit this.
    VoipSessionEnded {
        session_id: String,
    },
    /// Emitted while in an active voice session when a remote participant joins
    /// from an external LiveKit SFU origin that has not yet been approved for
    /// Matrix OpenID token exchange in this session.
    VoipExternalFocusConsentRequired {
        client_id: String,
        room_id: String,
        session_id: String,
        focus_origin: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        own_focus_origin: Option<String>,
        source_user_id: String,
        source_server_name: String,
    },
    VoipE2eeStatusChanged(VoipE2eeStatus),
    VoipE2eeVerificationRequired {
        client_id: String,
        room_id: String,
        session_id: String,
    },
    /// Latest non-secret state from the Rust-owned native media session.
    VoipMediaSessionChanged(VoipMediaSessionSnapshot),
    /// Volatile screen-share diagnostics, isolated from structural media-session state.
    VoipScreenShareRuntimeChanged {
        session_id: String,
        generation: u64,
        revision: u64,
        runtime: Option<VoipScreenShareRuntime>,
    },
    /// Volatile active-speaker state, isolated from structural media-session state.
    VoipActiveSpeakersChanged {
        session_id: String,
        generation: u64,
        revision: u64,
        active_speakers: Vec<String>,
    },
    /// A verified soundboard trigger arrived over the active room voice session.
    VoipSoundboardPlayed {
        session_id: String,
        room_id: String,
        sender_user_id: String,
        sender_identity: String,
        play_id: String,
        mxc: String,
        shortcode: String,
        body: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        emoji: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        sha256: Option<String>,
        volume: f32,
        received_at_ms: i64,
    },
    /// A verified soundboard stop signal arrived over the active room voice session.
    VoipSoundboardStopped {
        session_id: String,
        room_id: String,
        sender_user_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        play_id: Option<String>,
        all_for_sender: bool,
    },
    VoipE2eeError {
        client_id: String,
        room_id: String,
        session_id: String,
        message: String,
    },
    /// Received m.rtc.notification from a remote party for a MatrixRTC room call.
    RtcCallIncoming {
        client_id: String,
        room_id: String,
        notification_event_id: String,
        #[serde(default)]
        notification_kind: RtcCallNotificationKind,
        #[serde(default)]
        call_intent: Option<RtcCallIntent>,
        caller_id: String,
        lifetime_ms: u32,
    },
    /// Received m.rtc.decline for a previously sent m.rtc.notification.
    RtcCallDeclined {
        client_id: String,
        room_id: String,
        notification_event_id: String,
        sender_id: String,
    },

    // ── Notifications ───────────────────────────────────
    Notification(NotificationDeliveryItem),

    // ── Verification ────────────────────────────────────
    VerificationSessionChanged {
        session: VerificationSession,
    },

    // ── Media uploads ───────────────────────────────────
    AttachmentUploadProgress {
        progress: AttachmentUploadProgress,
    },

    // ── Media downloads (internal main-process only; intercepted in main.ts) ──
    MediaDownloadProgress(MediaDownloadProgress),
    MediaDownloadFinished(MediaDownloadFinished),

    // ── Room join ───────────────────────────────────────
    RoomJoinProgress {
        progress: RoomJoinProgress,
    },

    // ── Shell / desktop integration ──────────────────────
    /// A native shell integration requested execution of a frontend command.
    /// The frontend owns command behavior; this event only carries a stable ID.
    CommandRequested {
        command_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        action: Option<GlobalShortcutAction>,
    },
    GlobalShortcutsStatusChanged(GlobalShortcutsStatus),
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::RoomNotificationModeSetting;

    use super::{
        AppEvent, MediaDownloadErrorCode, MediaDownloadFinished, MediaDownloadOutcome,
        MediaDownloadPhase, MediaDownloadProgress,
    };

    #[test]
    fn space_notification_update_progress_round_trips_wire_contract() {
        let wire = json!({
            "domain": "SpaceNotificationUpdateProgress",
            "payload": {
                "client_id": "client-1",
                "space_id": "!space:example.org",
                "operation_id": 42,
                "mode": "DontNotify",
                "total_rooms": 10,
                "completed_rooms": 4,
                "failed_rooms": 1,
                "done": false
            }
        });
        let decoded: AppEvent =
            serde_json::from_value(wire.clone()).expect("deserialize progress event");
        assert!(matches!(
            decoded,
            AppEvent::SpaceNotificationUpdateProgress {
                operation_id: 42,
                mode: RoomNotificationModeSetting::DontNotify,
                total_rooms: 10,
                completed_rooms: 4,
                failed_rooms: 1,
                done: false,
                ..
            }
        ));
        assert_eq!(
            serde_json::to_value(decoded).expect("serialize progress event"),
            wire
        );
    }

    #[test]
    fn media_download_events_round_trip_frozen_wire_contract() {
        let progress_wire = json!({
            "domain": "MediaDownloadProgress",
            "payload": {
                "downloadId": "11111111-1111-4111-8111-111111111111",
                "clientId": "client-1",
                "phase": "downloading",
                "bytesReceived": 131_072,
                "totalBytes": 104_857_600
            }
        });
        let progress_event: AppEvent =
            serde_json::from_value(progress_wire.clone()).expect("decode progress");
        assert!(matches!(
            progress_event,
            AppEvent::MediaDownloadProgress(MediaDownloadProgress {
                phase: MediaDownloadPhase::Downloading,
                bytes_received: 131_072,
                total_bytes: Some(104_857_600),
                ..
            })
        ));
        assert_eq!(
            serde_json::to_value(&progress_event).expect("encode progress"),
            progress_wire
        );

        // Optional totalBytes omitted when None.
        let progress_no_total = AppEvent::MediaDownloadProgress(MediaDownloadProgress {
            download_id: "11111111-1111-4111-8111-111111111111".to_owned(),
            client_id: "client-1".to_owned(),
            phase: MediaDownloadPhase::Queued,
            bytes_received: 0,
            total_bytes: None,
        });
        let progress_no_total_wire =
            serde_json::to_value(&progress_no_total).expect("encode progress without total");
        assert_eq!(
            progress_no_total_wire,
            json!({
                "domain": "MediaDownloadProgress",
                "payload": {
                    "downloadId": "11111111-1111-4111-8111-111111111111",
                    "clientId": "client-1",
                    "phase": "queued",
                    "bytesReceived": 0
                }
            })
        );
        let decoded_no_total: AppEvent =
            serde_json::from_value(progress_no_total_wire).expect("decode without total");
        assert!(matches!(
            decoded_no_total,
            AppEvent::MediaDownloadProgress(MediaDownloadProgress {
                total_bytes: None,
                phase: MediaDownloadPhase::Queued,
                ..
            })
        ));

        let completed_wire = json!({
            "domain": "MediaDownloadFinished",
            "payload": {
                "downloadId": "11111111-1111-4111-8111-111111111111",
                "clientId": "client-1",
                "outcome": {
                    "status": "completed",
                    "stagedFilename": "11111111-1111-4111-8111-111111111111.verified",
                    "size": 104_857_600,
                    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "contentType": "video/mp4"
                }
            }
        });
        let completed_event: AppEvent =
            serde_json::from_value(completed_wire.clone()).expect("decode completed");
        assert!(matches!(
            completed_event,
            AppEvent::MediaDownloadFinished(MediaDownloadFinished {
                outcome: MediaDownloadOutcome::Completed {
                    size: 104_857_600,
                    content_type: Some(_),
                    ..
                },
                ..
            })
        ));
        assert_eq!(
            serde_json::to_value(&completed_event).expect("encode completed"),
            completed_wire
        );

        let cancelled_wire = json!({
            "domain": "MediaDownloadFinished",
            "payload": {
                "downloadId": "11111111-1111-4111-8111-111111111111",
                "clientId": "client-1",
                "outcome": {
                    "status": "cancelled"
                }
            }
        });
        let cancelled_event: AppEvent =
            serde_json::from_value(cancelled_wire.clone()).expect("decode cancelled");
        assert!(matches!(
            cancelled_event,
            AppEvent::MediaDownloadFinished(MediaDownloadFinished {
                outcome: MediaDownloadOutcome::Cancelled,
                ..
            })
        ));
        assert_eq!(
            serde_json::to_value(&cancelled_event).expect("encode cancelled"),
            cancelled_wire
        );

        let failed_wire = json!({
            "domain": "MediaDownloadFinished",
            "payload": {
                "downloadId": "11111111-1111-4111-8111-111111111111",
                "clientId": "client-1",
                "outcome": {
                    "status": "failed",
                    "code": "disk_full",
                    "message": "Not enough free disk space.",
                    "retryAfterMs": 5000,
                    "resumable": true,
                    "bytesReceived": 524_288,
                    "totalBytes": 1_048_576
                }
            }
        });
        let failed_event: AppEvent =
            serde_json::from_value(failed_wire.clone()).expect("decode failed");
        assert!(matches!(
            failed_event,
            AppEvent::MediaDownloadFinished(MediaDownloadFinished {
                outcome: MediaDownloadOutcome::Failed {
                    code: MediaDownloadErrorCode::DiskFull,
                    retry_after_ms: Some(5000),
                    resumable: Some(true),
                    bytes_received: Some(524_288),
                    total_bytes: Some(1_048_576),
                    ..
                },
                ..
            })
        ));
        assert_eq!(
            serde_json::to_value(&failed_event).expect("encode failed"),
            failed_wire
        );

        // Optional retryAfterMs, resumable, bytesReceived, totalBytes omitted when None.
        let failed_no_retry = AppEvent::MediaDownloadFinished(MediaDownloadFinished {
            download_id: "11111111-1111-4111-8111-111111111111".to_owned(),
            client_id: "client-1".to_owned(),
            outcome: MediaDownloadOutcome::Failed {
                code: MediaDownloadErrorCode::TooManyConcurrentDownloads,
                message: "Too many downloads in progress.".to_owned(),
                retry_after_ms: None,
                resumable: None,
                bytes_received: None,
                total_bytes: None,
            },
        });
        let failed_no_retry_wire =
            serde_json::to_value(&failed_no_retry).expect("encode failed without retryAfterMs");
        assert_eq!(
            failed_no_retry_wire,
            json!({
                "domain": "MediaDownloadFinished",
                "payload": {
                    "downloadId": "11111111-1111-4111-8111-111111111111",
                    "clientId": "client-1",
                    "outcome": {
                        "status": "failed",
                        "code": "too_many_concurrent_downloads",
                        "message": "Too many downloads in progress."
                    }
                }
            })
        );
    }
}
