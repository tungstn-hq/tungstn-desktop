//! Room voice session: Matrix-side state for a single VoipRoom call.
//!
//! Responsibilities:
//! - Write and maintain the MatrixRTC membership state event (MSC3401)
//! - Heartbeat via MSC4140 delayed events (or plain re-write fallback)
//! - Clear membership state on leave
//!
//! The native media actor owns the LiveKit connection, microphone capture, remote audio,
//! E2EE key installation, and participant tracking. Electron receives only projected state.

use aws_lc_rs::hmac;
use matrix_sdk::deserialized_responses::{AlgorithmInfo, EncryptionInfo};
use matrix_sdk::ruma::events::room::member::{MembershipState, OriginalSyncRoomMemberEvent};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use crate::client::ClientRuntime;
use crate::error::{CoreError, Result, SoundboardErrorCode};
use anyhow::Context;
use matrix_sdk::Client as MatrixClient;
use matrix_sdk::event_handler::EventHandlerDropGuard;
use matrix_sdk::ruma::api::client::delayed_events::update_delayed_event::UpdateAction;
use matrix_sdk::ruma::events::call::member::CallMemberEventContent;
use matrix_sdk::ruma::events::{AnySyncStateEvent, AnyToDeviceEvent, StateEventType};
use matrix_sdk::ruma::serde::Raw;
use matrix_sdk::ruma::{OwnedEventId, OwnedUserId};
use parking_lot::{Mutex, RwLock};
use tokio::task::AbortHandle;
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::{
    RoomSoundboardPolicy, SoundboardPackScope, SoundboardStopResult, SoundboardTriggerRequest,
    SoundboardTriggerResult, VoipAudioProcessingConfig, VoipAudioSessionConfig, VoipE2eeStatus,
    VoipJoinResult, VoipMediaSessionLifecycle, VoipScreenShareConfig, VoipVideoStreamStats,
    VoipVoiceConnectionStats,
};
use tungstn_media::{
    AudioProcessingConfig, MediaSessionId, MediaSessionLifecycle, ScreenAudioSourceId,
    SessionGeneration, VideoCodec, VideoResolution,
};
use tungstn_media_worker_protocol::{
    CaptureCursorMode, CaptureId, CaptureSourceTypes, ScreenShareRequest,
};
use zeroize::Zeroizing;

use crate::event_bus::{AppEvent, EventBus};
use crate::media::validated_mxc;
use crate::room::local_soundboard_policy;
use crate::room::soundboard::{
    find_local_encrypted_soundboard_file, read_local_room_soundboard_packs,
};
use crate::soundboard::{
    ROOM_SOUNDBOARD_POLICY_EVENT_TYPE, SOUNDBOARD_ROOMS_READ_EVENT_TYPES, SOUNDBOARD_STOP_TOPIC,
    clamp_soundboard_volume, is_room_soundboard_event_type, is_soundboard_play_topic,
    is_valid_read_shortcode, parse_soundboard_room_refs,
};
use crate::soundboard_defaults::{find_builtin_clip_by_mxc, is_builtin_soundboard_mxc};
use crate::voip::e2ee::{
    EncryptionKeysEventContent, MAX_FUTURE_SKEW_MS, SenderKey, VOIP_E2EE_EVENT_TYPE,
    VOIP_E2EE_PERIODIC_ROTATION_MS, VOIP_E2EE_USE_KEY_DELAY_MS, generate_sender_key, now_ms,
    parse_encryption_keys_event_content,
};
use crate::voip::focus::{
    AuthorizedPrimaryFocus, parse_approved_focus_origin, remote_sfu_targets_from_memberships,
};
use crate::voip::join_handshake::fetch_join_credentials;
use crate::voip::key_transport::{
    DeviceTrustDecision, KeyDeliveryOutcome, MediaKeyShares, evaluate_device_trust,
    send_key_to_devices,
};
use crate::voip::media_ipc::{
    MediaSnapshotOverlay, audio_config_from_ipc, device_selection_from_ipc,
    project_media_snapshot_with_overlay, project_screen_audio_candidate, project_screen_share,
    project_video_stream_stats, video_codec_from_ipc,
};
use crate::voip::media_session::{
    IncomingSoundboardPacket, MediaSessionConnectRequest, MediaSessionHandle,
    SubscriberRoomConnectRequest,
};
use crate::voip::member_state::{
    ActiveCallMembership, active_room_call_memberships, has_non_msc4577_connected_remote_peers,
};
use crate::voip::membership::{
    CALL_MEMBER_EVENT_TYPE, DelayedEventError, FALLBACK_MEMBERSHIP_EXPIRES_MS,
    MEMBERSHIP_EXPIRES_MS, MediaLifecycleWatcher, MembershipHeartbeatContext, MembershipParams,
    MembershipServerTimestamps, PendingDelayedLeaveMap, ScheduledDelayedLeave,
    WATCHDOG_HTTP_TIMEOUT, WatchdogInit, bounded_leave_request_config, membership_content_initial,
    membership_state_key, record_observed_local_event_value, record_pending_delayed_leave,
    run_membership_heartbeat, schedule_delayed_leave, state_to_json, supports_msc4140,
    update_delayed_event, write_membership,
};
use crate::voip::participants::{
    CallParticipantDevice, RoomVoiceMembership, collect_call_memberships, key_sender_membership,
    legacy_participant_identity, participant_identity_aliases_from_memberships,
    participant_identity_hints, participant_user_ids_from_memberships, remote_memberships,
};
use crate::voip::screen_share::NativeScreenShareController;
use crate::voip::soundboard_transport::{
    IncomingPlayContext, IncomingStopContext, LiveKitSoundboardTransport, LocalSoundMetadata,
    SoundboardDropReason, SoundboardEnforcementEngine, SoundboardPlaySignal, SoundboardStopSignal,
    SoundboardTransport, decode_compat_pcm_i16_base64, decode_play_signal, decode_stop_signal,
    sanitize_play_id,
};

const MEMBERSHIP_WATCH_INTERVAL: Duration = Duration::from_secs(5);
const SUBSCRIBER_RETRY_COOLDOWN: Duration = Duration::from_secs(30);
const VOIP_E2EE_STALE_KEY_GRACE_MS: u64 = 30_000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum KeyShareTrigger {
    MembershipCheck,
    Publication,
    ScheduledRotation,
}

const MAX_ACKNOWLEDGEMENTS: usize = 512;
const MAX_TRACKED_REMOTE_E2EE_ERRORS: usize = 512;
const MAX_TRACKED_REMOTE_STOPPED_PLAY_IDS: usize = 32;

/// Serializes local `com.tungstn.soundboard.compat` play/stop commands against `MediaSessionActor`
/// without holding the gate across LiveKit `publish_play` network awaits.
#[derive(Default)]
struct SoundboardCompatGate {
    generation: u64,
    remote_stopped_play_ids: VecDeque<String>,
}

impl SoundboardCompatGate {
    fn bump_generation(&mut self) -> u64 {
        self.generation = self.generation.saturating_add(1);
        self.generation
    }

    fn record_remote_stopped_play_id(&mut self, play_id: String) {
        if self
            .remote_stopped_play_ids
            .iter()
            .any(|existing| existing == &play_id)
        {
            return;
        }
        if self.remote_stopped_play_ids.len() >= MAX_TRACKED_REMOTE_STOPPED_PLAY_IDS {
            self.remote_stopped_play_ids.pop_front();
        }
        self.remote_stopped_play_ids.push_back(play_id);
    }

    fn take_remote_stopped_play_id(&mut self, play_id: &str) -> bool {
        if let Some(pos) = self
            .remote_stopped_play_ids
            .iter()
            .position(|existing| existing == play_id)
        {
            self.remote_stopped_play_ids.remove(pos);
            true
        } else {
            false
        }
    }
}

#[derive(Default)]
struct E2eeErrorSources {
    local_key_share: Option<String>,
    remote_keys: HashMap<(String, String), String>,
    remote_trust_blocks: HashMap<(String, String), String>,
}

impl E2eeErrorSources {
    fn active_message(&self) -> Option<String> {
        self.local_key_share
            .clone()
            .or_else(|| {
                self.remote_trust_blocks
                    .iter()
                    .min_by(|(left, _), (right, _)| left.cmp(right))
                    .map(|(_, message)| message.clone())
            })
            .or_else(|| {
                self.remote_keys
                    .iter()
                    .min_by(|(left, _), (right, _)| left.cmp(right))
                    .map(|(_, message)| message.clone())
            })
    }

    fn set_local(&mut self, message: String) {
        self.local_key_share = Some(message);
    }

    fn clear_local(&mut self) {
        self.local_key_share = None;
    }

    fn set_remote(&mut self, sender: &str, device_id: &str, message: String) -> bool {
        let key = (sender.to_owned(), device_id.to_owned());
        if self.remote_keys.get(&key) == Some(&message) {
            return false;
        }
        if !self.remote_keys.contains_key(&key)
            && self.remote_keys.len() >= MAX_TRACKED_REMOTE_E2EE_ERRORS
            && let Some(oldest_key) = self.remote_keys.keys().min().cloned()
        {
            self.remote_keys.remove(&oldest_key);
        }
        self.remote_keys.insert(key, message);
        true
    }

    fn clear_remote(&mut self, sender: &str, device_id: &str) {
        self.remote_keys
            .remove(&(sender.to_owned(), device_id.to_owned()));
    }

    fn set_remote_trust_block(&mut self, sender: &str, device_id: &str, message: String) -> bool {
        let key = (sender.to_owned(), device_id.to_owned());
        if self.remote_trust_blocks.get(&key) == Some(&message) {
            return false;
        }
        if !self.remote_trust_blocks.contains_key(&key)
            && self.remote_trust_blocks.len() >= MAX_TRACKED_REMOTE_E2EE_ERRORS
            && let Some(oldest_key) = self.remote_trust_blocks.keys().min().cloned()
        {
            self.remote_trust_blocks.remove(&oldest_key);
        }
        self.remote_trust_blocks.insert(key, message);
        true
    }

    fn clear_remote_trust_block(&mut self, sender: &str, device_id: &str) {
        self.remote_trust_blocks
            .remove(&(sender.to_owned(), device_id.to_owned()));
    }

    fn retain_remote_memberships(&mut self, memberships: &[RoomVoiceMembership]) {
        let is_active = |(user_id, device_id): &(String, String), _: &mut String| {
            memberships
                .iter()
                .any(|member| member.user_id == *user_id && member.device_id == *device_id)
        };
        self.remote_keys.retain(is_active);
        self.remote_trust_blocks.retain(is_active);
    }

    fn clear_all(&mut self) {
        self.local_key_share = None;
        self.remote_keys.clear();
        self.remote_trust_blocks.clear();
    }
}

struct E2eeStatusState {
    status: VoipE2eeStatus,
    errors: E2eeErrorSources,
}

impl E2eeStatusState {
    fn new(status: VoipE2eeStatus) -> Self {
        Self {
            status,
            errors: E2eeErrorSources::default(),
        }
    }

    fn sync_error_message(&mut self) -> bool {
        let next = self.errors.active_message();
        if self.status.error_message == next {
            return false;
        }
        self.status.error_message = next;
        true
    }
}

struct KeyAcknowledgements {
    mac_key: hmac::Key,
    digests: VecDeque<[u8; 32]>,
}

impl Default for KeyAcknowledgements {
    fn default() -> Self {
        Self {
            mac_key: hmac::Key::new(hmac::HMAC_SHA256, uuid::Uuid::new_v4().as_bytes()),
            digests: VecDeque::new(),
        }
    }
}

impl KeyAcknowledgements {
    fn mark(
        &mut self,
        sender: &str,
        device_id: &str,
        member_id: &str,
        index: u8,
        key: &str,
    ) -> Option<[u8; 32]> {
        let mut mac = hmac::Context::with_key(&self.mac_key);
        mac.update(&[index]);
        for field in [sender, device_id, member_id, key] {
            mac.update(&(field.len() as u64).to_be_bytes());
            mac.update(field.as_bytes());
        }
        let digest = mac.sign().as_ref().try_into().expect("SHA-256 digest size");
        if self.digests.contains(&digest) {
            return None;
        }
        if self.digests.len() == MAX_ACKNOWLEDGEMENTS {
            self.digests.pop_front();
        }
        self.digests.push_back(digest);
        Some(digest)
    }

    fn remove(&mut self, digest: &[u8; 32]) {
        self.digests.retain(|entry| entry != digest);
    }
}

fn authenticated_sender<'a>(
    info: Option<&'a EncryptionInfo>,
    sender: &str,
    device_id: &str,
) -> Option<(
    &'a matrix_sdk::ruma::UserId,
    &'a matrix_sdk::ruma::DeviceId,
    &'a str,
)> {
    let info = info?;
    let device = info.sender_device.as_deref()?;
    let AlgorithmInfo::OlmV1Curve25519AesSha2 {
        curve25519_public_key_base64,
    } = &info.algorithm_info
    else {
        return None;
    };
    (info.sender.as_str() == sender && device.as_str() == device_id).then_some((
        &info.sender,
        device,
        curve25519_public_key_base64,
    ))
}

/// Tracks `(generation, effective_revision)` across all revision-bearing VoIP runtime events
/// (`VoipMediaSessionChanged`, `VoipActiveSpeakersChanged`, `VoipScreenShareRuntimeChanged`,
/// and join-time `VoipJoinResult.media`) for a single voice session so out-of-band room policy
/// refreshes never collide with or regress subsequent LiveKit snapshot or runtime updates.
#[derive(Debug, Default)]
struct MonotonicSnapshotRevision {
    last: Option<(u64, u64)>,
}

impl MonotonicSnapshotRevision {
    fn next_revision(&mut self, generation: u64, snapshot_revision: u64) -> u64 {
        let effective = match self.last {
            Some((last_generation, last_revision)) if last_generation == generation => {
                snapshot_revision.max(last_revision.saturating_add(1))
            }
            _ => snapshot_revision,
        };
        self.last = Some((generation, effective));
        effective
    }
}

/// Classifies the part of a native media snapshot that drives interactive UI.
/// Screen-share runtime data has its own event channel because its counters
/// change on a fixed cadence and must not invalidate structural voice state.
fn media_session_structure_changed(
    previous: &tungstn_media::MediaSessionSnapshot,
    current: &tungstn_media::MediaSessionSnapshot,
) -> bool {
    previous.session_id() != current.session_id()
        || previous.generation() != current.generation()
        || previous.lifecycle() != current.lifecycle()
        || previous.audio() != current.audio()
        || previous.audio_devices() != current.audio_devices()
        || previous.can_publish_data() != current.can_publish_data()
        || participant_structure_changed(previous.participants(), current.participants())
}

fn participant_structure_changed(
    previous: &[tungstn_media::MediaParticipantSnapshot],
    current: &[tungstn_media::MediaParticipantSnapshot],
) -> bool {
    previous.len() != current.len()
        || previous.iter().zip(current).any(|(previous, current)| {
            previous.id() != current.id()
                || previous.identity() != current.identity()
                || previous.name() != current.name()
                || previous.local() != current.local()
                || previous.state() != current.state()
                || previous.connection_quality() != current.connection_quality()
                || previous.encrypted() != current.encrypted()
                || previous.publications() != current.publications()
        })
}

fn active_speakers(snapshot: &tungstn_media::MediaSessionSnapshot) -> Vec<String> {
    snapshot
        .participants()
        .iter()
        .filter(|participant| participant.speaking())
        .map(|participant| participant.identity().to_owned())
        .collect()
}

// ── RoomVoiceSession ──────────────────────────────────────────────────────────

/// Holds the Matrix-side state for an active room voice call.
///
/// This struct owns both the MatrixRTC membership tasks and the native LiveKit actor.
pub struct RoomVoiceSession {
    pub session_id: String,
    pub client_id: String,
    pub room_id: String,
    created_ts: u64,
    local_participant_identity: String,
    primary_focus_url: String,
    primary_livekit_alias: String,
    own_focus_origin: Option<String>,
    approved_focus_origins: RwLock<HashSet<String>>,
    prompted_focus_origins: RwLock<HashSet<String>>,
    subscriber_retry_after: RwLock<HashMap<String, Instant>>,
    subscriber_reconcile_gate: tokio::sync::Mutex<()>,
    heartbeat_cancel: CancellationToken,
    heartbeat_task: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    e2ee_rotation_abort: RwLock<Option<AbortHandle>>,
    membership_watch_abort: RwLock<Option<AbortHandle>>,
    media_snapshot_abort: RwLock<Option<AbortHandle>>,
    soundboard_receiver_abort: RwLock<Option<AbortHandle>>,
    events: Arc<EventBus>,
    matrix_client: MatrixClient,
    client_runtime: Option<Arc<ClientRuntime>>,
    state_key: String,
    membership_written: AtomicBool,
    leave_delay_id: Arc<RwLock<Option<ScheduledDelayedLeave>>>,
    membership_timestamps: Arc<RwLock<MembershipServerTimestamps>>,
    known_membership_event_ids: Arc<RwLock<Vec<OwnedEventId>>>,
    pre_join_event_id: RwLock<Option<String>>,
    local_membership_cleared: Arc<tokio::sync::Notify>,
    pending_delayed_leaves: Option<PendingDelayedLeaveMap>,
    event_handler_guards: RwLock<Vec<EventHandlerDropGuard>>,
    e2ee_status: Mutex<E2eeStatusState>,
    active_key: RwLock<Option<SenderKey>>,
    media_session: RwLock<Option<MediaSessionHandle>>,
    screen_share: NativeScreenShareController,
    soundboard_engine: Mutex<SoundboardEnforcementEngine>,
    soundboard_policy: RwLock<RoomSoundboardPolicy>,
    soundboard_trigger_next_seq: AtomicU64,
    soundboard_committed_or_stopped_seq: AtomicU64,
    soundboard_publish_lock: tokio::sync::Mutex<u64>,
    soundboard_compat_gate: tokio::sync::Mutex<SoundboardCompatGate>,
    initial_key_share_completed: AtomicBool,
    latest_call_memberships: RwLock<Vec<ActiveCallMembership>>,
    has_non_msc4577_peers: AtomicBool,
    emitted_snapshot_cursor: Mutex<MonotonicSnapshotRevision>,
    key_shares: tokio::sync::Mutex<Option<MediaKeyShares>>,
    remote_key_membership: tokio::sync::Mutex<()>,
    publication_started: tokio::sync::Notify,
    memberships_changed: tokio::sync::Notify,
    stop_key_sharing: CancellationToken,
    acknowledged_remote_keys: RwLock<KeyAcknowledgements>,
}

impl RoomVoiceSession {
    #[cfg(test)]
    pub(super) fn connected_for_test(
        matrix_client: MatrixClient,
        room_id: &str,
        events: Arc<EventBus>,
        media_session: MediaSessionHandle,
    ) -> (Arc<Self>, Vec<tokio::task::JoinHandle<()>>) {
        use crate::voip::membership::DelayedEventProtocol;

        let tasks: Vec<_> = (0..2)
            .map(|_| tokio::spawn(std::future::pending::<()>()))
            .collect();
        let heartbeat_cancel = CancellationToken::new();
        let cancel_clone = heartbeat_cancel.clone();
        let heartbeat_handle = tokio::spawn(async move {
            cancel_clone.cancelled().await;
        });
        let session_id = media_session.snapshot().session_id().as_str().to_owned();
        let state_key = membership_state_key(
            matrix_client.user_id().expect("test user").as_str(),
            matrix_client.device_id().expect("test device").as_str(),
        );
        let session = Arc::new(Self {
            e2ee_status: Mutex::new(E2eeStatusState::new(VoipE2eeStatus {
                session_id: session_id.clone(),
                client_id: "client".to_owned(),
                room_id: room_id.to_owned(),
                enabled: true,
                has_setup: true,
                e2ee_required: true,
                verification_required: false,
                key_id: None,
                key_index: 0,
                authority: None,
                error_message: None,
            })),
            session_id,
            client_id: "client".to_owned(),
            room_id: room_id.to_owned(),
            created_ts: now_ms(),
            local_participant_identity: "local-device".to_owned(),
            primary_focus_url: "https://livekit.example.org/livekit/jwt".to_owned(),
            primary_livekit_alias: room_id.to_owned(),
            own_focus_origin: Some("https://livekit.example.org".to_owned()),
            approved_focus_origins: RwLock::new(HashSet::from([
                "https://livekit.example.org".to_owned()
            ])),
            prompted_focus_origins: RwLock::new(HashSet::new()),
            subscriber_retry_after: RwLock::new(HashMap::new()),
            subscriber_reconcile_gate: tokio::sync::Mutex::new(()),
            heartbeat_cancel,
            heartbeat_task: tokio::sync::Mutex::new(Some(heartbeat_handle)),
            e2ee_rotation_abort: RwLock::new(Some(tasks[0].abort_handle())),
            membership_watch_abort: RwLock::new(Some(tasks[1].abort_handle())),
            media_snapshot_abort: RwLock::new(None),
            soundboard_receiver_abort: RwLock::new(None),
            events,
            matrix_client,
            client_runtime: None,
            state_key,
            membership_written: AtomicBool::new(true),
            leave_delay_id: Arc::new(RwLock::new(Some(ScheduledDelayedLeave {
                delay_id: "delayed-leave".to_owned(),
                protocol: DelayedEventProtocol::V2,
            }))),
            membership_timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_membership_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: RwLock::new(None),
            local_membership_cleared: Arc::new(tokio::sync::Notify::new()),
            pending_delayed_leaves: None,
            event_handler_guards: Default::default(),
            active_key: RwLock::new(None),
            media_session: RwLock::new(Some(media_session.clone())),
            screen_share: NativeScreenShareController::new(),
            soundboard_engine: Mutex::new(SoundboardEnforcementEngine::default()),
            soundboard_policy: RwLock::new(RoomSoundboardPolicy::default()),
            soundboard_trigger_next_seq: AtomicU64::new(0),
            soundboard_committed_or_stopped_seq: AtomicU64::new(0),
            soundboard_publish_lock: tokio::sync::Mutex::new(0),
            soundboard_compat_gate: tokio::sync::Mutex::new(SoundboardCompatGate::default()),
            initial_key_share_completed: AtomicBool::new(false),
            latest_call_memberships: RwLock::new(Vec::new()),
            has_non_msc4577_peers: AtomicBool::new(false),
            emitted_snapshot_cursor: Mutex::new(MonotonicSnapshotRevision::default()),
            key_shares: Default::default(),
            publication_started: Default::default(),
            remote_key_membership: Default::default(),
            memberships_changed: Default::default(),
            stop_key_sharing: CancellationToken::new(),
            acknowledged_remote_keys: Default::default(),
        });
        session.start_media_snapshot_watch(media_session.subscribe());
        if let Some(rx) = media_session.take_soundboard_receiver() {
            session.start_soundboard_receiver_task(rx);
        }
        (session, tasks)
    }

    #[cfg(test)]
    pub(super) fn connected_for_test_with_ledger(
        matrix_client: MatrixClient,
        room_id: &str,
        events: Arc<EventBus>,
        media_session: MediaSessionHandle,
        pending_delayed_leaves: Option<PendingDelayedLeaveMap>,
        membership_written: bool,
        leave_delay: Option<ScheduledDelayedLeave>,
    ) -> (Arc<Self>, Vec<tokio::task::JoinHandle<()>>) {
        let tasks: Vec<_> = (0..2)
            .map(|_| tokio::spawn(std::future::pending::<()>()))
            .collect();
        let heartbeat_cancel = CancellationToken::new();
        let cancel_clone = heartbeat_cancel.clone();
        let heartbeat_handle = tokio::spawn(async move {
            cancel_clone.cancelled().await;
        });
        let session_id = media_session.snapshot().session_id().as_str().to_owned();
        let state_key = membership_state_key(
            matrix_client.user_id().expect("test user").as_str(),
            matrix_client.device_id().expect("test device").as_str(),
        );
        let session = Arc::new(Self {
            e2ee_status: Mutex::new(E2eeStatusState::new(VoipE2eeStatus {
                session_id: session_id.clone(),
                client_id: "client".to_owned(),
                room_id: room_id.to_owned(),
                enabled: true,
                has_setup: true,
                e2ee_required: true,
                verification_required: false,
                key_id: None,
                key_index: 0,
                authority: None,
                error_message: None,
            })),
            session_id,
            client_id: "client".to_owned(),
            room_id: room_id.to_owned(),
            created_ts: now_ms(),
            local_participant_identity: "local-device".to_owned(),
            primary_focus_url: "https://livekit.example.org/livekit/jwt".to_owned(),
            primary_livekit_alias: room_id.to_owned(),
            own_focus_origin: Some("https://livekit.example.org".to_owned()),
            approved_focus_origins: RwLock::new(HashSet::from([
                "https://livekit.example.org".to_owned()
            ])),
            prompted_focus_origins: RwLock::new(HashSet::new()),
            subscriber_retry_after: RwLock::new(HashMap::new()),
            subscriber_reconcile_gate: tokio::sync::Mutex::new(()),
            heartbeat_cancel,
            heartbeat_task: tokio::sync::Mutex::new(Some(heartbeat_handle)),
            e2ee_rotation_abort: RwLock::new(Some(tasks[0].abort_handle())),
            membership_watch_abort: RwLock::new(Some(tasks[1].abort_handle())),
            media_snapshot_abort: RwLock::new(None),
            soundboard_receiver_abort: RwLock::new(None),
            events,
            matrix_client,
            client_runtime: None,
            state_key,
            membership_written: AtomicBool::new(membership_written),
            leave_delay_id: Arc::new(RwLock::new(leave_delay)),
            membership_timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_membership_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: RwLock::new(None),
            local_membership_cleared: Arc::new(tokio::sync::Notify::new()),
            pending_delayed_leaves,
            event_handler_guards: Default::default(),
            active_key: RwLock::new(None),
            media_session: RwLock::new(Some(media_session.clone())),
            screen_share: NativeScreenShareController::new(),
            soundboard_engine: Mutex::new(SoundboardEnforcementEngine::default()),
            soundboard_policy: RwLock::new(RoomSoundboardPolicy::default()),
            soundboard_trigger_next_seq: AtomicU64::new(0),
            soundboard_committed_or_stopped_seq: AtomicU64::new(0),
            soundboard_publish_lock: tokio::sync::Mutex::new(0),
            soundboard_compat_gate: tokio::sync::Mutex::new(SoundboardCompatGate::default()),
            initial_key_share_completed: AtomicBool::new(false),
            latest_call_memberships: RwLock::new(Vec::new()),
            has_non_msc4577_peers: AtomicBool::new(false),
            emitted_snapshot_cursor: Mutex::new(MonotonicSnapshotRevision::default()),
            key_shares: Default::default(),
            publication_started: Default::default(),
            remote_key_membership: Default::default(),
            memberships_changed: Default::default(),
            stop_key_sharing: CancellationToken::new(),
            acknowledged_remote_keys: Default::default(),
        });
        session.start_media_snapshot_watch(media_session.subscribe());
        if let Some(rx) = media_session.take_soundboard_receiver() {
            session.start_soundboard_receiver_task(rx);
        }
        (session, tasks)
    }

    #[cfg(test)]
    pub(super) async fn replace_heartbeat_task_for_test(
        &self,
        handle: tokio::task::JoinHandle<()>,
    ) {
        if let Some(previous) = self.heartbeat_task.lock().await.replace(handle) {
            previous.abort();
        }
    }

    #[cfg(test)]
    pub(super) fn heartbeat_cancel_for_test(&self) -> CancellationToken {
        self.heartbeat_cancel.clone()
    }

    #[cfg(test)]
    pub(super) fn leave_delay_handle_for_test(&self) -> Arc<RwLock<Option<ScheduledDelayedLeave>>> {
        Arc::clone(&self.leave_delay_id)
    }

    #[cfg(test)]
    pub(super) fn state_key_for_test(&self) -> &str {
        &self.state_key
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "accepts pre-authorized primary focus alongside session media, microphone, and local mute parameters"
    )]
    pub(super) async fn connect(
        client_id: String,
        room_id: String,
        matrix_client: MatrixClient,
        client_runtime: Option<Arc<ClientRuntime>>,
        events: Arc<EventBus>,
        audio: VoipAudioSessionConfig,
        microphone_transmission_enabled: bool,
        microphone_transmission_revision: u64,
        primary_focus: AuthorizedPrimaryFocus,
        muted_remote_user_ids: Vec<String>,
        muted_remote_capture_audio_user_ids: Vec<String>,
        call_intent: tungstn_ipc_types::RtcCallIntent,
        pending_delayed_leaves: Option<PendingDelayedLeaveMap>,
    ) -> Result<(Arc<Self>, VoipJoinResult)> {
        let session_id = uuid::Uuid::new_v4().to_string();
        let ruma_room_id = matrix_sdk::ruma::RoomId::parse(&room_id).context("invalid room_id")?;
        let room = matrix_client
            .get_room(&ruma_room_id)
            .context("room not found")?;
        let e2ee_required = crate::room::confirmed_room_encryption(&room).await?;

        let user_id = matrix_client.user_id().context("not logged in")?.to_owned();
        let device_id = matrix_client
            .device_id()
            .context("no device_id")?
            .to_string();

        let credentials = fetch_join_credentials(
            &matrix_client,
            &user_id,
            &device_id,
            &client_id,
            &room_id,
            &primary_focus.livekit_alias,
            primary_focus.focus_url,
        )
        .await?;
        let focus_url = credentials.focus_url;
        let lk_url = credentials.lk_url;
        let livekit_server_url = lk_url.clone();
        let lk_token = credentials.lk_token;
        let local_participant_identity = credentials.local_participant_identity;

        let mut initial_approved_origins = HashSet::new();
        initial_approved_origins.insert(primary_focus.focus_origin);
        if let Some(own_origin) = &primary_focus.own_focus_origin {
            initial_approved_origins.insert(own_origin.clone());
        }

        let state_key = membership_state_key(user_id.as_ref(), &device_id);
        let created_ts = now_ms();
        let initial_status = VoipE2eeStatus {
            client_id: client_id.clone(),
            room_id: room_id.clone(),
            session_id: session_id.clone(),
            enabled: false,
            has_setup: false,
            e2ee_required,
            verification_required: false,
            key_id: None,
            key_index: 0,
            authority: None,
            error_message: None,
        };

        let initial_soundboard_policy = local_soundboard_policy(&room).await;
        let session = Arc::new(RoomVoiceSession {
            session_id: session_id.clone(),
            client_id,
            room_id,
            created_ts,
            local_participant_identity,
            primary_focus_url: focus_url.clone(),
            primary_livekit_alias: primary_focus.livekit_alias.clone(),
            own_focus_origin: primary_focus.own_focus_origin,
            approved_focus_origins: RwLock::new(initial_approved_origins),
            prompted_focus_origins: RwLock::new(HashSet::new()),
            subscriber_retry_after: RwLock::new(HashMap::new()),
            subscriber_reconcile_gate: tokio::sync::Mutex::new(()),
            heartbeat_cancel: CancellationToken::new(),
            heartbeat_task: tokio::sync::Mutex::new(None),
            e2ee_rotation_abort: RwLock::new(None),
            membership_watch_abort: RwLock::new(None),
            media_snapshot_abort: RwLock::new(None),
            soundboard_receiver_abort: RwLock::new(None),
            events,
            matrix_client,
            client_runtime,
            state_key,
            membership_written: AtomicBool::new(false),
            leave_delay_id: Arc::new(RwLock::new(None)),
            membership_timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_membership_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: RwLock::new(None),
            local_membership_cleared: Arc::new(tokio::sync::Notify::new()),
            pending_delayed_leaves,
            event_handler_guards: Default::default(),
            e2ee_status: Mutex::new(E2eeStatusState::new(initial_status)),
            active_key: RwLock::new(None),
            media_session: RwLock::new(None),
            screen_share: NativeScreenShareController::new(),
            soundboard_engine: Mutex::new(SoundboardEnforcementEngine::new(
                initial_soundboard_policy,
            )),
            soundboard_policy: RwLock::new(initial_soundboard_policy),
            soundboard_trigger_next_seq: AtomicU64::new(0),
            soundboard_committed_or_stopped_seq: AtomicU64::new(0),
            soundboard_publish_lock: tokio::sync::Mutex::new(0),
            soundboard_compat_gate: tokio::sync::Mutex::new(SoundboardCompatGate::default()),
            initial_key_share_completed: AtomicBool::new(!e2ee_required),
            latest_call_memberships: RwLock::new(Vec::new()),
            has_non_msc4577_peers: AtomicBool::new(false),
            emitted_snapshot_cursor: Mutex::new(MonotonicSnapshotRevision::default()),
            key_shares: Default::default(),
            publication_started: Default::default(),
            remote_key_membership: Default::default(),
            memberships_changed: Default::default(),
            stop_key_sharing: CancellationToken::new(),
            acknowledged_remote_keys: Default::default(),
        });
        session.refresh_soundboard_local_packs().await;

        let e2ee_started = std::time::Instant::now();
        let e2ee_status = match session.initialize_e2ee().await {
            Ok(status) => status,
            Err(error) => {
                session.leave().await;
                return Err(error);
            }
        };
        tracing::info!(
            client_id = %session.client_id,
            room_id = %session.room_id,
            elapsed_ms = e2ee_started.elapsed().as_millis() as u64,
            "voice join E2EE initialization completed"
        );

        let initial_memberships = active_room_call_memberships(&room).await;
        let initial_aliases = session.build_participant_identity_aliases(
            user_id.as_str(),
            device_id.as_str(),
            &initial_memberships,
        );
        let initial_identity_user_ids = participant_user_ids_from_memberships(&initial_memberships);
        let initial_muted_remote_user_ids: HashSet<String> = muted_remote_user_ids
            .into_iter()
            .filter(|muted_user_id| !muted_user_id.is_empty() && muted_user_id != user_id.as_str())
            .collect();
        let initial_muted_remote_capture_audio_user_ids: HashSet<String> =
            muted_remote_capture_audio_user_ids
                .into_iter()
                .filter(|muted_user_id| {
                    !muted_user_id.is_empty() && muted_user_id != user_id.as_str()
                })
                .collect();
        let media_request = session
            .media_connect_request(
                lk_url,
                lk_token,
                audio_config_from_ipc(&audio)?,
                microphone_transmission_enabled,
                microphone_transmission_revision,
            )?
            .with_initial_muted_remote_user_ids(initial_muted_remote_user_ids)
            .with_initial_muted_remote_capture_audio_user_ids(
                initial_muted_remote_capture_audio_user_ids,
            )
            .with_initial_participant_identity_maps(
                initial_aliases.clone(),
                initial_identity_user_ids.clone(),
            );
        let media_started = std::time::Instant::now();
        let media_session = match MediaSessionHandle::connect(media_request).await {
            Ok(handle) => handle,
            Err(error) => {
                session.leave().await;
                return Err(crate::error::CoreError::msg(format!(
                    "native LiveKit join failed: {error}"
                )));
            }
        };
        *session.media_session.write() = Some(media_session.clone());
        let latest_memberships = active_room_call_memberships(&room).await;
        *session.latest_call_memberships.write() = latest_memberships.clone();
        let _ = session.update_has_non_msc4577_peers_from_snapshot(&media_session.snapshot());
        let latest_aliases = session.build_participant_identity_aliases(
            user_id.as_str(),
            device_id.as_str(),
            &latest_memberships,
        );
        let latest_identity_user_ids = participant_user_ids_from_memberships(&latest_memberships);
        let _ = media_session
            .update_participant_identity_aliases(latest_aliases, latest_identity_user_ids)
            .await;
        session.start_media_snapshot_watch(media_session.subscribe());
        if let Some(rx) = media_session.take_soundboard_receiver() {
            session.start_soundboard_receiver_task(rx);
        }
        tracing::info!(
            client_id = %session.client_id,
            room_id = %session.room_id,
            elapsed_ms = media_started.elapsed().as_millis() as u64,
            "voice join native LiveKit connection completed"
        );

        // Capture any pre-existing state event ID for our state key before
        // publishing our join event so a stale pre-join state event cannot be
        // mistaken for this session's `initial_origin_server_ts`.
        let pre_join_event_id = room
            .get_state_event(StateEventType::CallMember, &session.state_key)
            .await
            .ok()
            .flatten()
            .and_then(|raw| state_to_json(&raw))
            .and_then(|v| {
                v.get("event_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
            });
        *session.pre_join_event_id.write() = pre_join_event_id.clone();

        session.register_event_handlers(&room, e2ee_required).await;

        let (initial_watchdog, initial_lease_ms) = session.prepare_join_watchdog().await;

        let membership_params = MembershipParams {
            room_id: session.room_id.clone(),
            state_key: session.state_key.clone(),
            focus_url: focus_url.clone(),
            livekit_alias: primary_focus.livekit_alias.clone(),
            focus_selection: primary_focus.advertised_focus_selection.to_owned(),
            device_id: device_id.clone(),
            membership_id: session.local_participant_identity.clone(),
            call_intent,
        };
        let initial_content = membership_content_initial(&membership_params, initial_lease_ms);
        let membership_started = std::time::Instant::now();
        let call_member_event_id = match write_membership(
            &session.matrix_client,
            &membership_params,
            initial_content,
            None,
        )
        .await
        {
            Ok(event_id) => event_id,
            Err(error) => {
                session.leave().await;
                return Err(error);
            }
        };
        session
            .known_membership_event_ids
            .write()
            .push(call_member_event_id.clone());
        session.membership_written.store(true, Ordering::Release);
        let join_instant = tokio::time::Instant::now();
        let join_wall_ms = now_ms();
        tracing::info!(
            client_id = %session.client_id,
            room_id = %session.room_id,
            elapsed_ms = membership_started.elapsed().as_millis() as u64,
            lease_ms = initial_lease_ms,
            "voice join current membership write completed"
        );

        if e2ee_required {
            *session.key_shares.lock().await = Some(MediaKeyShares::default());
        }
        session.start_membership_watch();

        let heartbeat_ctx = MembershipHeartbeatContext {
            client: session.matrix_client.clone(),
            params: membership_params,
            delayed_leave_id: Arc::clone(&session.leave_delay_id),
            initial_watchdog,
            join_instant,
            join_wall_ms,
            timestamps: Arc::clone(&session.membership_timestamps),
            known_event_ids: Arc::clone(&session.known_membership_event_ids),
            pre_join_event_id,
            media_watcher: MediaLifecycleWatcher::Snapshot(media_session.subscribe()),
            local_membership_cleared: Arc::clone(&session.local_membership_cleared),
            cancel: session.heartbeat_cancel.clone(),
        };
        let heartbeat_handle = tokio::spawn(run_membership_heartbeat(heartbeat_ctx));
        *session.heartbeat_task.lock().await = Some(heartbeat_handle);

        session.start_periodic_rotation();

        let initial_media = session.project_latest_media_snapshot(&media_session);
        if matches!(
            initial_media.lifecycle,
            VoipMediaSessionLifecycle::Closing
                | VoipMediaSessionLifecycle::Closed
                | VoipMediaSessionLifecycle::Failed
        ) {
            session.leave().await;
            return Err(crate::error::CoreError::msg(
                "native voice connection ended while joining",
            ));
        }

        Ok((
            session,
            VoipJoinResult {
                session_id,
                call_member_event_id: call_member_event_id.to_string(),
                livekit_server_url,
                e2ee_status,
                media: initial_media,
            },
        ))
    }

    pub fn e2ee_status(&self) -> VoipE2eeStatus {
        self.e2ee_status.lock().status.clone()
    }

    /// Wait for a terminal native connection state, independently of UI events.
    /// Reconnecting remains an active call; a closed snapshot stream also means
    /// the actor is gone, even if it could not publish a final snapshot.
    pub(super) async fn wait_for_media_end(&self) {
        let media_session = self.media_session.read().clone();
        let Some(media_session) = media_session else {
            return;
        };
        let mut snapshots = media_session.subscribe();
        loop {
            let lifecycle = snapshots.borrow_and_update().lifecycle();
            if matches!(
                lifecycle,
                MediaSessionLifecycle::Closed | MediaSessionLifecycle::Failed
            ) {
                tracing::info!(
                    session_id = %self.session_id,
                    ?lifecycle,
                    "native media ended; ending room voice session"
                );
                return;
            }
            if snapshots.changed().await.is_err() {
                tracing::warn!(
                    session_id = %self.session_id,
                    "native media snapshot stream closed; ending room voice session"
                );
                return;
            }
        }
    }

    pub async fn set_microphone_muted(&self, muted: bool) -> Result<()> {
        self.media_handle()?
            .set_microphone_muted(muted)
            .await
            .map_err(media_session_error)
    }

    pub async fn set_microphone_transmission_enabled(
        &self,
        enabled: bool,
        revision: u64,
    ) -> Result<()> {
        self.media_handle()?
            .set_microphone_transmission_enabled(enabled, revision)
            .await
            .map_err(media_session_error)
    }

    pub async fn set_deafened(&self, deafened: bool) -> Result<()> {
        self.media_handle()?
            .set_deafened(deafened)
            .await
            .map_err(media_session_error)
    }

    pub async fn set_remote_participant_muted(&self, user_id: String, muted: bool) -> Result<()> {
        if user_id.is_empty()
            || self
                .matrix_client
                .user_id()
                .is_some_and(|own| own.as_str() == user_id)
        {
            return Ok(());
        }
        self.media_handle()?
            .set_remote_participant_muted(user_id, muted)
            .await
            .map_err(media_session_error)
    }

    pub async fn set_remote_capture_audio_muted(&self, user_id: String, muted: bool) -> Result<()> {
        if user_id.is_empty()
            || self
                .matrix_client
                .user_id()
                .is_some_and(|own| own.as_str() == user_id)
        {
            return Ok(());
        }
        self.media_handle()?
            .set_remote_capture_audio_muted(user_id, muted)
            .await
            .map_err(media_session_error)
    }

    pub async fn set_remote_video_watched(
        &self,
        participant_identity: String,
        track_sid: String,
        watched: bool,
    ) -> Result<()> {
        self.media_handle()?
            .set_remote_video_watched(participant_identity, track_sid, watched)
            .await
            .map_err(media_session_error)
    }

    pub async fn video_stats(
        &self,
        participant_identity: String,
        track_sid: String,
    ) -> Result<Option<VoipVideoStreamStats>> {
        self.media_handle()?
            .video_stats(participant_identity, track_sid)
            .await
            .map(|stats| stats.map(project_video_stream_stats))
            .map_err(media_session_error)
    }

    pub async fn connection_stats(&self) -> Result<VoipVoiceConnectionStats> {
        self.media_handle()?
            .connection_stats()
            .await
            .map(|stats| VoipVoiceConnectionStats {
                session_id: self.session_id.clone(),
                latency_ms: stats.latency_ms,
                packet_loss_percent: stats.packet_loss_percent,
            })
            .map_err(media_session_error)
    }

    pub async fn switch_input_device(&self, device_id: Option<&str>) -> Result<()> {
        self.media_handle()?
            .switch_input_device(device_selection_from_ipc(device_id)?)
            .await
            .map_err(media_session_error)
    }

    pub async fn switch_output_device(&self, device_id: Option<&str>) -> Result<()> {
        self.media_handle()?
            .switch_output_device(device_selection_from_ipc(device_id)?)
            .await
            .map_err(media_session_error)
    }

    pub async fn set_audio_processing(&self, config: VoipAudioProcessingConfig) -> Result<()> {
        self.media_handle()?
            .set_audio_processing(AudioProcessingConfig::new(
                config.echo_cancellation,
                config.noise_suppression,
                config.automatic_gain_control,
            ))
            .await
            .map_err(media_session_error)
    }

    pub async fn start_screen_share(&self, config: VoipScreenShareConfig) -> Result<()> {
        let codec = config.codec.map_or(VideoCodec::H264, video_codec_from_ipc);
        let source = screen_share_source(config.source)?;
        let audio_source_id = config
            .audio_source_id
            .map(ScreenAudioSourceId::new)
            .transpose()
            .map_err(|error| crate::error::CoreError::msg(error.to_string()))?;
        let resolution = VideoResolution::new(config.max_width, config.max_height)
            .map_err(|error| crate::error::CoreError::msg(error.to_string()))?;
        let request = ScreenShareRequest::new(
            CaptureId::new(1).map_err(|error| crate::error::CoreError::msg(error.to_string()))?,
            CaptureSourceTypes::MONITOR_AND_WINDOW,
            CaptureCursorMode::Embedded,
            codec,
            resolution,
            config.max_fps,
            config.target_bitrate_bps,
        )
        .and_then(|request| request.with_source(source))
        .map_err(|error| crate::error::CoreError::msg(error.to_string()))?;

        self.screen_share
            .start(self.media_handle()?, request, audio_source_id)
            .await
            .map_err(native_screen_share_error)?;
        if self.e2ee_status.lock().status.e2ee_required {
            self.publication_started.notify_one();
        }
        Ok(())
    }

    pub async fn screen_audio_candidates(
        &self,
    ) -> Result<Vec<tungstn_ipc_types::VoipScreenAudioCandidate>> {
        self.screen_share
            .screen_audio_candidates()
            .await
            .map(|candidates| {
                candidates
                    .iter()
                    .map(project_screen_audio_candidate)
                    .collect()
            })
            .map_err(native_screen_share_error)
    }

    pub async fn stop_screen_share(&self) -> Result<()> {
        self.screen_share
            .stop()
            .await
            .map_err(native_screen_share_error)
    }

    pub async fn set_screen_share_preview_enabled(&self, enabled: bool) -> Result<()> {
        self.screen_share
            .set_preview_enabled(enabled)
            .await
            .map_err(native_screen_share_error)
    }

    /// Publish an MSC4577 soundboard play trigger over the active room voice session.
    pub async fn trigger_soundboard(
        &self,
        request: SoundboardTriggerRequest,
    ) -> Result<SoundboardTriggerResult> {
        self.trigger_soundboard_with_builtin_resolver(request, |_| async { Ok(None) })
            .await
    }

    /// Publish an MSC4577 soundboard play trigger, lazily resolving bundled built-in clips
    /// to homeserver `mxc://` URLs via `resolve_builtin` after room policy checks succeed.
    pub async fn trigger_soundboard_with_builtin_resolver<F, Fut>(
        &self,
        request: SoundboardTriggerRequest,
        resolve_builtin: F,
    ) -> Result<SoundboardTriggerResult>
    where
        F: FnOnce(String) -> Fut,
        Fut: std::future::Future<Output = Result<Option<(String, String)>>>,
    {
        let trigger_seq = self
            .soundboard_trigger_next_seq
            .fetch_add(1, Ordering::SeqCst)
            + 1;
        let media = self.media_handle()?;
        if !media.snapshot().can_publish_data() {
            return Err(CoreError::soundboard(
                SoundboardErrorCode::PublishDataDenied,
                "This voice server does not allow publishing soundboard triggers",
            ));
        }

        let mxc = validated_mxc(&request.mxc)
            .ok_or_else(|| CoreError::msg("Invalid soundboard media URL"))?;
        let shortcode = request.shortcode.trim();
        if !is_valid_read_shortcode(shortcode) {
            return Err(CoreError::msg("Invalid soundboard shortcode"));
        }

        let room = self.room()?;
        // Strict room-only scoping for encrypted room packs: reject triggering an encrypted clip
        // belonging to another subscribed room or parent Space outside its owning room.
        if self.is_encrypted_sound_from_other_room(&room, mxc).await {
            return Err(CoreError::InvalidInput(
                "Encrypted soundboard clips can only be played in their owning room".to_owned(),
            ));
        }

        let own_user_id = self
            .matrix_client
            .user_id()
            .context("not logged in")?
            .to_owned();
        let sender_power_level = room.power_levels_or_default().await.for_user(&own_user_id);

        // Enforce room policy BEFORE any lazy built-in upload so disallowed triggers perform
        // zero homeserver uploads.
        let policy_result = self
            .soundboard_engine
            .lock()
            .check_local_play_policy(sender_power_level, mxc);
        if let Err(CoreError::Soundboard {
            code: SoundboardErrorCode::ExternalSoundsDisallowed,
            ..
        }) = &policy_result
        {
            self.refresh_soundboard_local_packs().await;
            self.soundboard_engine
                .lock()
                .check_local_play_policy(sender_power_level, mxc)?;
        } else {
            policy_result?;
        }

        let (wire_mxc, wire_sha256) = if is_builtin_soundboard_mxc(mxc) {
            let Some(clip) = find_builtin_clip_by_mxc(mxc) else {
                return Err(CoreError::msg("Built-in soundboard clip not found"));
            };
            match resolve_builtin(mxc.to_owned()).await {
                Ok(Some((uploaded_mxc, canonical_sha256))) => {
                    (uploaded_mxc, Some(canonical_sha256))
                }
                Ok(None) => (mxc.to_owned(), Some(clip.sha256.clone())),
                Err(error) => {
                    tracing::warn!(
                        session_id = %self.session_id,
                        room_id = %self.room_id,
                        shortcode = clip.shortcode,
                        %error,
                        "Failed to upload built-in soundboard clip to homeserver; falling back to built-in MXC"
                    );
                    (mxc.to_owned(), Some(clip.sha256.clone()))
                }
            }
        } else {
            (mxc.to_owned(), request.sha256)
        };

        let media = self.media_handle()?;
        if !media.snapshot().can_publish_data() {
            return Err(CoreError::soundboard(
                SoundboardErrorCode::PublishDataDenied,
                "This voice server does not allow publishing soundboard triggers",
            ));
        }

        self.soundboard_engine
            .lock()
            .check_local_play_policy(sender_power_level, mxc)?;

        // Drop triggers already overtaken by a newer committed trigger or stop-all before
        // allocating/decoding compat PCM or publishing stale clips onto the wire.
        if trigger_seq
            <= self
                .soundboard_committed_or_stopped_seq
                .load(Ordering::SeqCst)
        {
            return Ok(SoundboardTriggerResult {
                play_id: String::new(),
            });
        }

        // Decode optional legacy compat PCM only AFTER room policy and E2EE room-scoping
        // succeed so rejected triggers perform zero PCM allocations.
        let compat_pcm = if self.has_non_msc4577_peers() {
            request
                .compat_pcm_base64
                .as_deref()
                .map(decode_compat_pcm_i16_base64)
                .transpose()?
        } else {
            None
        };

        let play_id = uuid::Uuid::new_v4().to_string();
        let signal = SoundboardPlaySignal {
            url: wire_mxc,
            shortcode: shortcode.to_owned(),
            play_id: play_id.clone(),
            body: request.body,
            emoji: request.emoji,
            sha256: wire_sha256,
            volume: clamp_soundboard_volume(request.volume.unwrap_or(1.0)),
        };

        let transport = LiveKitSoundboardTransport::new(media);
        // Serialize wire publish, active-play tracking, and compat audio preemption so
        // rapid back-to-back triggers always agree on the single winning clip.
        // Lock ordering: `soundboard_publish_lock` -> `soundboard_compat_gate`.
        let mut committed_seq = self.soundboard_publish_lock.lock().await;
        if trigger_seq <= *committed_seq
            || trigger_seq
                <= self
                    .soundboard_committed_or_stopped_seq
                    .load(Ordering::SeqCst)
        {
            return Ok(SoundboardTriggerResult {
                play_id: String::new(),
            });
        }
        let compat_generation = {
            let mut gate = self.soundboard_compat_gate.lock().await;
            gate.bump_generation()
        };
        transport.publish_play(&signal).await?;

        *committed_seq = trigger_seq;
        self.soundboard_committed_or_stopped_seq
            .fetch_max(trigger_seq, Ordering::SeqCst);
        self.soundboard_engine.lock().register_local_play(
            play_id.clone(),
            own_user_id.to_string(),
            Instant::now(),
        );

        let mut gate = self.soundboard_compat_gate.lock().await;
        let remotely_stopped = gate.take_remote_stopped_play_id(&play_id);
        if gate.generation == compat_generation && !remotely_stopped {
            if let Some(pcm_i16) = compat_pcm
                && self.has_non_msc4577_peers()
            {
                if let Err(error) = transport.play_compat_audio(&play_id, pcm_i16).await {
                    tracing::warn!(
                        session_id = %self.session_id,
                        room_id = %self.room_id,
                        play_id = %play_id,
                        %error,
                        "Failed to stream optional legacy compatibility soundboard audio"
                    );
                }
            } else {
                // Cut off any prior local compat stream even when the replacement trigger has
                // no compat PCM payload (or no legacy peers remain).
                let _ = transport.stop_compat_audio(None).await;
            }
        }
        drop(gate);
        drop(committed_seq);

        Ok(SoundboardTriggerResult { play_id })
    }

    /// Publish a Tungstn soundboard stop signal over the active room voice session.
    pub async fn stop_soundboard(
        &self,
        play_id: Option<String>,
        all: bool,
    ) -> Result<SoundboardStopResult> {
        let media = self.media_handle()?;

        let trimmed_play_id = play_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let signal = match (trimmed_play_id, all) {
            (Some(_), true) => {
                return Err(CoreError::msg(
                    "Specify either playId or all: true, not both",
                ));
            }
            (None, false) => {
                return Err(CoreError::msg(
                    "Specify either a playId or all: true to stop soundboard playback",
                ));
            }
            (Some(raw_id), false) => {
                let sanitized = sanitize_play_id(raw_id)
                    .ok_or_else(|| CoreError::msg("Invalid soundboard playId"))?;
                SoundboardStopSignal::PlayId(sanitized)
            }
            (None, true) => SoundboardStopSignal::All,
        };

        // Always stop any matching local compatibility audio stream BEFORE checking
        // `can_publish_data` so mid-clip permission revocation never leaves fallback
        // audio stuck streaming.
        let compat_target = match &signal {
            SoundboardStopSignal::PlayId(id) => Some(id.clone()),
            SoundboardStopSignal::All => None,
        };
        if matches!(signal, SoundboardStopSignal::All) {
            let stop_seq = self
                .soundboard_trigger_next_seq
                .fetch_add(1, Ordering::SeqCst)
                + 1;
            self.soundboard_committed_or_stopped_seq
                .fetch_max(stop_seq, Ordering::SeqCst);
        }
        {
            let mut gate = self.soundboard_compat_gate.lock().await;
            if compat_target.is_none() {
                gate.bump_generation();
            }
            let _ = media.stop_soundboard_compat_audio(compat_target).await;
        }

        if !media.snapshot().can_publish_data() {
            return Err(CoreError::soundboard(
                SoundboardErrorCode::PublishDataDenied,
                "This voice server does not allow publishing soundboard triggers",
            ));
        }

        let room = self.room()?;
        let own_user_id = self
            .matrix_client
            .user_id()
            .context("not logged in")?
            .to_owned();
        let can_redact_other = room
            .power_levels_or_default()
            .await
            .user_can_redact_event_of_other(&own_user_id);

        self.soundboard_engine.lock().validate_local_stop(
            own_user_id.as_str(),
            can_redact_other,
            &signal,
            Instant::now(),
        )?;

        LiveKitSoundboardTransport::new(media)
            .publish_stop(&signal)
            .await?;

        self.soundboard_engine.lock().commit_local_stop(
            own_user_id.as_str(),
            &signal,
            Instant::now(),
        );

        Ok(SoundboardStopResult { ok: true })
    }

    pub fn has_non_msc4577_peers(&self) -> bool {
        self.has_non_msc4577_peers.load(Ordering::SeqCst)
    }

    fn snapshot_overlay(&self) -> MediaSnapshotOverlay {
        MediaSnapshotOverlay {
            soundboard_policy: *self.soundboard_policy.read(),
            initial_key_share_completed: self.initial_key_share_completed.load(Ordering::SeqCst),
            has_non_msc4577_peers: self.has_non_msc4577_peers.load(Ordering::SeqCst),
        }
    }

    fn project_latest_media_snapshot(
        &self,
        media_session: &MediaSessionHandle,
    ) -> tungstn_ipc_types::VoipMediaSessionSnapshot {
        // Lock ordering: emitted_snapshot_cursor -> media_session snapshot -> soundboard_policy.
        let mut cursor = self.emitted_snapshot_cursor.lock();
        let snapshot = media_session.snapshot();
        let overlay = self.snapshot_overlay();
        let effective_revision =
            cursor.next_revision(snapshot.generation().get(), snapshot.revision());
        let mut projected = project_media_snapshot_with_overlay(&snapshot, overlay);
        projected.revision = effective_revision;
        projected
    }

    fn emit_latest_media_snapshot(&self) {
        // Lock ordering: emitted_snapshot_cursor -> media_session read -> soundboard_policy read.
        let mut cursor = self.emitted_snapshot_cursor.lock();
        let Some(snapshot) = self
            .media_session
            .read()
            .as_ref()
            .map(MediaSessionHandle::snapshot)
        else {
            return;
        };
        let overlay = self.snapshot_overlay();
        let effective_revision =
            cursor.next_revision(snapshot.generation().get(), snapshot.revision());
        let mut projected = project_media_snapshot_with_overlay(&snapshot, overlay);
        projected.revision = effective_revision;
        // Emit while holding the cursor lock so broadcast delivery order strictly matches
        // the assigned monotonic revision even when policy and media updates race.
        self.events
            .emit(AppEvent::VoipMediaSessionChanged(projected));
    }

    fn emit_screen_share_runtime_changed(&self) {
        // Lock ordering: emitted_snapshot_cursor -> media_session read.
        let mut cursor = self.emitted_snapshot_cursor.lock();
        let Some(snapshot) = self
            .media_session
            .read()
            .as_ref()
            .map(MediaSessionHandle::snapshot)
        else {
            return;
        };
        let generation = snapshot.generation().get();
        let effective_revision = cursor.next_revision(generation, snapshot.revision());
        self.events.emit(AppEvent::VoipScreenShareRuntimeChanged {
            session_id: snapshot.session_id().as_str().to_owned(),
            generation,
            revision: effective_revision,
            runtime: snapshot.screen_share().map(project_screen_share),
        });
    }

    fn emit_active_speakers_changed(&self) {
        // Lock ordering: emitted_snapshot_cursor -> media_session read.
        let mut cursor = self.emitted_snapshot_cursor.lock();
        let Some(snapshot) = self
            .media_session
            .read()
            .as_ref()
            .map(MediaSessionHandle::snapshot)
        else {
            return;
        };
        let generation = snapshot.generation().get();
        let effective_revision = cursor.next_revision(generation, snapshot.revision());
        self.events.emit(AppEvent::VoipActiveSpeakersChanged {
            session_id: snapshot.session_id().as_str().to_owned(),
            generation,
            revision: effective_revision,
            active_speakers: active_speakers(&snapshot),
        });
    }

    async fn register_event_handlers(
        self: &Arc<Self>,
        room: &matrix_sdk::Room,
        e2ee_required: bool,
    ) {
        let to_device_handle = self.matrix_client.add_event_handler({
            let session = Arc::clone(self);
            move |raw: Raw<AnyToDeviceEvent>, info: Option<EncryptionInfo>| {
                let session = Arc::clone(&session);
                async move {
                    session.handle_to_device_event(raw, info).await;
                }
            }
        });
        let to_device_handler_guard = self
            .matrix_client
            .event_handler_drop_guard(to_device_handle);
        self.event_handler_guards
            .write()
            .push(to_device_handler_guard);
        {
            let weak = Arc::downgrade(self);
            let handle = room.add_event_handler(move |raw: Raw<AnySyncStateEvent>| {
                let weak = weak.clone();
                async move {
                    let event_type = raw.get_field::<String>("type").ok().flatten();
                    match event_type.as_deref() {
                        Some("org.matrix.msc3401.call.member" | "m.call.member") => {
                            if let Some(session) = weak.upgrade() {
                                session.memberships_changed.notify_one();
                                session.observe_local_call_member_sync_event(&raw);
                            }
                        }
                        Some(ROOM_SOUNDBOARD_POLICY_EVENT_TYPE) => {
                            if let Some(session) = weak.upgrade() {
                                session.refresh_soundboard_policy(true).await;
                            }
                        }
                        Some(event_type) if is_room_soundboard_event_type(event_type) => {
                            if let Some(session) = weak.upgrade() {
                                session.refresh_soundboard_local_packs().await;
                            }
                        }
                        _ => {}
                    }
                }
            });
            self.event_handler_guards
                .write()
                .push(self.matrix_client.event_handler_drop_guard(handle));
        }
        {
            let weak = Arc::downgrade(self);
            let handle = self.matrix_client.add_event_handler(
                move |raw: Raw<AnySyncStateEvent>, event_room: matrix_sdk::Room| {
                    let weak = weak.clone();
                    async move {
                        let event_type = raw.get_field::<String>("type").ok().flatten();
                        if event_type
                            .as_deref()
                            .is_some_and(is_room_soundboard_event_type)
                            && event_room.is_space()
                            && let Some(session) = weak.upgrade()
                            && event_room.room_id().as_str() != session.room_id
                        {
                            session.refresh_soundboard_local_packs().await;
                        }
                    }
                },
            );
            self.event_handler_guards
                .write()
                .push(self.matrix_client.event_handler_drop_guard(handle));
        }
        // Re-read soundboard policy & local packs AFTER registering the state handlers so any
        // state event that arrived during `MediaSessionHandle::connect` cannot be missed.
        self.refresh_soundboard_policy(false).await;
        self.refresh_soundboard_local_packs().await;
        if e2ee_required {
            let weak = Arc::downgrade(self);
            let handle = room.add_event_handler(move |event: OriginalSyncRoomMemberEvent| {
                let weak = weak.clone();
                async move {
                    if matches!(
                        event.content.membership,
                        MembershipState::Leave | MembershipState::Ban
                    ) && let Some(session) = weak.upgrade()
                        && session
                            .key_shares
                            .lock()
                            .await
                            .as_mut()
                            .is_some_and(|s| s.record_room_departure(event.state_key.as_str()))
                    {
                        session.memberships_changed.notify_one();
                    }
                }
            });
            self.event_handler_guards
                .write()
                .push(self.matrix_client.event_handler_drop_guard(handle));
        }
    }

    async fn refresh_soundboard_policy(&self, emit_on_change: bool) {
        let Ok(room) = self.room() else {
            return;
        };
        let policy = local_soundboard_policy(&room).await;
        self.soundboard_engine.lock().set_policy(policy);
        let changed = {
            let mut guard = self.soundboard_policy.write();
            let previous = *guard;
            *guard = policy;
            previous != policy
        };
        if emit_on_change && changed {
            self.emit_latest_media_snapshot();
        }
    }

    async fn is_encrypted_sound_from_other_room(
        &self,
        current_room: &matrix_sdk::Room,
        mxc: &str,
    ) -> bool {
        is_encrypted_sound_owned_by_other_room(
            &self.matrix_client,
            self.client_runtime.as_deref(),
            current_room,
            mxc,
        )
        .await
    }

    async fn refresh_soundboard_local_packs(&self) {
        let Ok(room) = self.room() else {
            return;
        };
        let mut allowed_mxcs = HashSet::new();
        let mut local_metadata = HashMap::new();

        if let Ok(room_packs) =
            read_local_room_soundboard_packs(&room, SoundboardPackScope::Room, false).await
        {
            for pack in room_packs {
                for item in pack.sounds {
                    if item.url.is_empty() {
                        continue;
                    }
                    allowed_mxcs.insert(item.url.clone());
                    local_metadata
                        .entry(item.url)
                        .or_insert(LocalSoundMetadata {
                            body: item.body,
                            emoji: item.emoji,
                            volume: item.volume,
                            sha256: item.sha256,
                        });
                }
            }
        }

        if let Some(runtime) = &self.client_runtime
            && let Ok(parent_spaces) = runtime.joined_parent_spaces_for_room(&self.room_id).await
        {
            for space in parent_spaces {
                if let Ok(space_packs) = read_local_room_soundboard_packs(
                    &space,
                    SoundboardPackScope::ParentSpace,
                    false,
                )
                .await
                {
                    for pack in space_packs {
                        for item in pack.sounds {
                            if item.url.is_empty() || item.has_encrypted_file {
                                continue;
                            }
                            allowed_mxcs.insert(item.url.clone());
                            // Room metadata takes precedence over parent Space metadata.
                            local_metadata
                                .entry(item.url)
                                .or_insert(LocalSoundMetadata {
                                    body: item.body,
                                    emoji: item.emoji,
                                    volume: item.volume,
                                    sha256: item.sha256,
                                });
                        }
                    }
                }
            }
        }

        self.soundboard_engine
            .lock()
            .set_local_packs(allowed_mxcs, local_metadata);
    }

    fn start_soundboard_receiver_task(
        self: &Arc<Self>,
        mut rx: tokio::sync::mpsc::Receiver<IncomingSoundboardPacket>,
    ) {
        let session = Arc::clone(self);
        let handle = tokio::spawn(async move {
            while let Some(packet) = rx.recv().await {
                session.handle_incoming_soundboard_packet(packet).await;
            }
        });
        *self.soundboard_receiver_abort.write() = Some(handle.abort_handle());
    }

    async fn handle_incoming_soundboard_packet(&self, packet: IncomingSoundboardPacket) {
        let session_is_encrypted = packet.is_encrypted_session || self.e2ee_status().e2ee_required;
        let Ok(room) = self.room() else {
            return;
        };
        let Ok(parsed_user_id) = OwnedUserId::try_from(packet.resolved_user_id.as_str()) else {
            tracing::debug!(
                session_id = %self.session_id,
                sender_identity = %packet.sender_identity,
                "Dropping soundboard packet with invalid Matrix sender user ID"
            );
            return;
        };
        let is_joined = room
            .get_member_no_sync(&parsed_user_id)
            .await
            .ok()
            .flatten()
            .is_some_and(|member| member.membership() == &MembershipState::Join);
        let power_levels = room.power_levels_or_default().await;

        if is_soundboard_play_topic(&packet.topic) {
            self.handle_incoming_soundboard_play(
                packet,
                session_is_encrypted,
                &parsed_user_id,
                is_joined,
                power_levels.for_user(&parsed_user_id),
            )
            .await;
        } else if packet.topic == SOUNDBOARD_STOP_TOPIC {
            self.handle_incoming_soundboard_stop(
                packet,
                session_is_encrypted,
                &parsed_user_id,
                is_joined,
                power_levels.user_can_redact_event_of_other(&parsed_user_id),
            )
            .await;
        }
    }

    async fn handle_incoming_soundboard_play(
        &self,
        packet: IncomingSoundboardPacket,
        session_is_encrypted: bool,
        parsed_user_id: &OwnedUserId,
        is_joined: bool,
        sender_power_level: matrix_sdk::ruma::events::room::power_levels::UserPowerLevel,
    ) {
        let Some(signal) = decode_play_signal(&packet.payload) else {
            tracing::debug!(
                session_id = %self.session_id,
                sender = %parsed_user_id,
                "Dropping malformed soundboard play packet"
            );
            return;
        };
        let ctx = IncomingPlayContext {
            session_is_encrypted,
            encryption_type: packet.encryption_type,
            sender_user_id: Some(parsed_user_id.as_str()),
            sender_is_joined_member: is_joined,
            sender_power_level,
        };
        let evaluation =
            self.soundboard_engine
                .lock()
                .evaluate_incoming_play(ctx, signal, Instant::now());
        match evaluation {
            Ok(accepted) => {
                // If another device belonging to the local user triggered a new clip, stop any
                // active local compatibility audio stream so legacy peers also hear only one clip
                // from this participant at a time.
                if self
                    .matrix_client
                    .user_id()
                    .is_some_and(|own| own.as_str() == accepted.sender_user_id)
                {
                    let mut gate = self.soundboard_compat_gate.lock().await;
                    gate.bump_generation();
                    if let Ok(media) = self.media_handle() {
                        let _ = media.stop_soundboard_compat_audio(None).await;
                    }
                }
                self.events.emit(AppEvent::VoipSoundboardPlayed {
                    session_id: self.session_id.clone(),
                    room_id: self.room_id.clone(),
                    sender_user_id: accepted.sender_user_id,
                    sender_identity: packet.sender_identity,
                    play_id: accepted.play_id,
                    mxc: accepted.mxc,
                    shortcode: accepted.shortcode,
                    body: accepted.body,
                    emoji: accepted.emoji,
                    sha256: accepted.sha256,
                    volume: accepted.volume,
                    received_at_ms: i64::try_from(packet.received_at_ms).unwrap_or(i64::MAX),
                });
            }
            Err(SoundboardDropReason::UnencryptedInEncryptedSession) => {
                tracing::warn!(
                    session_id = %self.session_id,
                    sender = %parsed_user_id,
                    "Dropped unencrypted soundboard play packet in encrypted room"
                );
            }
            Err(reason) => {
                tracing::debug!(
                    session_id = %self.session_id,
                    sender = %parsed_user_id,
                    ?reason,
                    "Dropped inbound soundboard play trigger"
                );
            }
        }
    }

    async fn handle_incoming_soundboard_stop(
        &self,
        packet: IncomingSoundboardPacket,
        session_is_encrypted: bool,
        parsed_user_id: &OwnedUserId,
        is_joined: bool,
        sender_can_redact_other: bool,
    ) {
        let Some(signal) = decode_stop_signal(&packet.payload) else {
            tracing::debug!(
                session_id = %self.session_id,
                sender = %parsed_user_id,
                "Dropping malformed soundboard stop packet"
            );
            return;
        };
        let ctx = IncomingStopContext {
            session_is_encrypted,
            encryption_type: packet.encryption_type,
            sender_user_id: Some(parsed_user_id.as_str()),
            sender_is_joined_member: is_joined,
            sender_can_redact_other,
        };
        let evaluation =
            self.soundboard_engine
                .lock()
                .evaluate_incoming_stop(ctx, signal, Instant::now());
        match evaluation {
            Ok(accepted) => {
                // Halt any active local compatibility audio track matching an accepted remote
                // stop (moderator targeting our `play_id` or our own second device sending `all`).
                if let Ok(media) = self.media_handle() {
                    if let Some(play_id) = accepted.play_id.clone() {
                        let mut gate = self.soundboard_compat_gate.lock().await;
                        gate.record_remote_stopped_play_id(play_id.clone());
                        let _ = media.stop_soundboard_compat_audio(Some(play_id)).await;
                    } else if accepted.all_for_sender
                        && self
                            .matrix_client
                            .user_id()
                            .is_some_and(|own| own.as_str() == accepted.sender_user_id)
                    {
                        let mut gate = self.soundboard_compat_gate.lock().await;
                        gate.bump_generation();
                        let _ = media.stop_soundboard_compat_audio(None).await;
                    }
                }
                self.events.emit(AppEvent::VoipSoundboardStopped {
                    session_id: self.session_id.clone(),
                    room_id: self.room_id.clone(),
                    sender_user_id: accepted.sender_user_id,
                    play_id: accepted.play_id,
                    all_for_sender: accepted.all_for_sender,
                });
            }
            Err(SoundboardDropReason::UnencryptedInEncryptedSession) => {
                tracing::warn!(
                    session_id = %self.session_id,
                    sender = %parsed_user_id,
                    "Dropped unencrypted soundboard stop packet in encrypted room"
                );
            }
            Err(reason) => {
                tracing::debug!(
                    session_id = %self.session_id,
                    sender = %parsed_user_id,
                    ?reason,
                    "Dropped inbound soundboard stop signal"
                );
            }
        }
    }

    fn media_handle(&self) -> Result<MediaSessionHandle> {
        self.media_session
            .read()
            .clone()
            .ok_or_else(|| crate::error::CoreError::msg("native media session is not available"))
    }

    fn media_connect_request(
        &self,
        lk_url: String,
        lk_token: String,
        audio: tungstn_media::AudioSessionConfig,
        microphone_transmission_enabled: bool,
        microphone_transmission_revision: u64,
    ) -> Result<MediaSessionConnectRequest> {
        let session_id = MediaSessionId::new(self.session_id.clone())
            .map_err(|error| crate::error::CoreError::msg(error.to_string()))?;
        let request = if self.e2ee_status().e2ee_required {
            let key = self.active_key.read().clone().ok_or_else(|| {
                crate::error::CoreError::msg(
                    "MatrixRTC sender key missing before native LiveKit connect",
                )
            })?;
            MediaSessionConnectRequest::new(
                session_id,
                SessionGeneration::INITIAL,
                lk_url,
                lk_token,
                self.local_participant_identity.clone(),
                key.key_index,
                key.key_b64,
            )
        } else {
            MediaSessionConnectRequest::new_unencrypted(
                session_id,
                SessionGeneration::INITIAL,
                lk_url,
                lk_token,
                self.local_participant_identity.clone(),
            )
        }
        .map_err(|error| crate::error::CoreError::msg(error.to_string()))?;

        Ok(request.with_audio(audio).with_microphone_transmission(
            microphone_transmission_enabled,
            microphone_transmission_revision,
        ))
    }

    fn update_has_non_msc4577_peers_from_snapshot(
        &self,
        snapshot: &tungstn_media::MediaSessionSnapshot,
    ) -> bool {
        let Some(user_id) = self.matrix_client.user_id() else {
            return false;
        };
        let Some(device_id) = self.matrix_client.device_id() else {
            return false;
        };
        let memberships = self.latest_call_memberships.read();
        let next_has_non_msc4577_peers = has_non_msc4577_connected_remote_peers(
            &memberships,
            snapshot
                .participants()
                .iter()
                .filter(|participant| !participant.local())
                .map(tungstn_media::MediaParticipantSnapshot::identity),
            user_id.as_str(),
            device_id.as_str(),
            &self.local_participant_identity,
        );
        drop(memberships);
        self.has_non_msc4577_peers
            .swap(next_has_non_msc4577_peers, Ordering::SeqCst)
            != next_has_non_msc4577_peers
    }

    fn start_media_snapshot_watch(
        self: &Arc<Self>,
        mut snapshots: tokio::sync::watch::Receiver<tungstn_media::MediaSessionSnapshot>,
    ) {
        let mut previous = snapshots.borrow_and_update().clone();
        let session = Arc::clone(self);
        let handle = tokio::spawn(async move {
            while snapshots.changed().await.is_ok() {
                let current = snapshots.borrow_and_update().clone();
                let compat_peers_changed =
                    session.update_has_non_msc4577_peers_from_snapshot(&current);
                if previous.screen_share() != current.screen_share() {
                    session.emit_screen_share_runtime_changed();
                }
                if active_speakers(&previous) != active_speakers(&current) {
                    session.emit_active_speakers_changed();
                }
                if compat_peers_changed || media_session_structure_changed(&previous, &current) {
                    session.emit_latest_media_snapshot();
                }
                previous = current;
            }
        });
        *self.media_snapshot_abort.write() = Some(handle.abort_handle());
    }

    fn room(&self) -> Result<matrix_sdk::Room> {
        let room_id = matrix_sdk::ruma::RoomId::parse(&self.room_id).context("invalid room_id")?;
        Ok(self
            .matrix_client
            .get_room(&room_id)
            .context("room not found")?)
    }

    async fn initialize_e2ee(&self) -> Result<VoipE2eeStatus> {
        if !self.e2ee_status.lock().status.e2ee_required {
            self.update_status_state(|state| {
                state.errors.clear_all();
                state.status.enabled = false;
                state.status.has_setup = false;
                state.status.verification_required = false;
                state.status.key_id = None;
                state.status.error_message = None;
            });
            return Ok(self.e2ee_status());
        }

        let verification_started = std::time::Instant::now();
        let local_device_verified = self.is_local_device_verified().await?;
        tracing::info!(
            client_id = %self.client_id,
            room_id = %self.room_id,
            session_id = %self.session_id,
            elapsed_ms = verification_started.elapsed().as_millis() as u64,
            verified = local_device_verified,
            "voice join device verification completed"
        );
        if !local_device_verified {
            self.update_status(|status| {
                status.verification_required = true;
                status.error_message =
                    Some("Verify this device before joining encrypted room voice.".into());
            });
            self.events.emit(AppEvent::VoipE2eeVerificationRequired {
                client_id: self.client_id.clone(),
                room_id: self.room_id.clone(),
                session_id: self.session_id.clone(),
            });
            return Err(crate::error::CoreError::msg(
                "device verification required for encrypted room voice".to_string(),
            ));
        }

        // LiveKit needs its local key at connect. Distribution starts after our
        // receive handler and our published Matrix membership are both ready.
        let key = generate_sender_key(None)?;
        *self.active_key.write() = Some(key.clone());
        self.apply_local_key(key, true).await?;
        Ok(self.e2ee_status())
    }

    async fn verify_inbound_key_sender_trust(
        &self,
        user_id: &matrix_sdk::ruma::UserId,
        device_id: &matrix_sdk::ruma::DeviceId,
        sender_key: &str,
        sender: &str,
        claimed_device_id: &str,
    ) -> bool {
        let Ok(Some(device)) = self
            .matrix_client
            .encryption()
            .get_device(user_id, device_id)
            .await
        else {
            return false;
        };
        if device
            .curve25519_key()
            .is_none_or(|key| key.to_base64() != sender_key)
        {
            return false;
        }
        let Ok(user_identity) = self
            .matrix_client
            .encryption()
            .get_user_identity(user_id)
            .await
        else {
            tracing::warn!(
                room_id = %self.room_id,
                session_id = %self.session_id,
                sender = %sender,
                device_id = %device_id,
                "rejecting inbound MatrixRTC key because sender identity lookup failed"
            );
            return false;
        };
        match evaluate_device_trust(&device, user_identity.as_ref()) {
            DeviceTrustDecision::Allow => {
                self.clear_remote_trust_error(sender, claimed_device_id);
                true
            }
            DeviceTrustDecision::Block(violation) => {
                tracing::warn!(
                    room_id = %self.room_id,
                    session_id = %self.session_id,
                    sender = %sender,
                    device_id = %device_id,
                    ?violation,
                    "rejecting inbound MatrixRTC key from untrusted device"
                );
                self.record_remote_trust_error(
                    sender,
                    claimed_device_id,
                    violation.user_message(sender),
                );
                false
            }
        }
    }

    async fn handle_to_device_event(
        &self,
        raw: Raw<AnyToDeviceEvent>,
        info: Option<EncryptionInfo>,
    ) {
        if info.is_none() || !self.e2ee_status.lock().status.e2ee_required {
            return;
        }
        let Ok(value) = raw.deserialize_as::<serde_json::Value>() else {
            return;
        };

        if value.get("type").and_then(serde_json::Value::as_str) != Some(VOIP_E2EE_EVENT_TYPE) {
            return;
        }

        let Some(sender) = value.get("sender").and_then(serde_json::Value::as_str) else {
            return;
        };
        let Some(content) = value.get("content").cloned() else {
            return;
        };
        let Some(key_event) = parse_encryption_keys_event_content(&content) else {
            tracing::warn!(
                room_id = %self.room_id,
                session_id = %self.session_id,
                sender = %sender,
                "failed to parse io.element.call.encryption_keys content"
            );
            return;
        };
        if key_event.room_id != self.room_id {
            tracing::debug!(
                room_id = %self.room_id,
                session_id = %self.session_id,
                sender = %sender,
                event_room_id = %key_event.room_id,
                "ignoring encryption key event for different room"
            );
            return;
        }
        let Some((user_id, device_id, sender_key)) =
            authenticated_sender(info.as_ref(), sender, &key_event.member.claimed_device_id)
        else {
            return;
        };
        let Ok(room) = self.room() else { return };
        if !super::member_state::is_joined(&room, user_id).await
            || key_event.sent_ts > now_ms().saturating_add(MAX_FUTURE_SKEW_MS)
            || !key_event.session.call_id.is_empty()
            || key_event.session.application != "m.call"
            || key_event.session.scope != "m.room"
        {
            return;
        }
        if key_event
            .sent_ts
            .saturating_add(VOIP_E2EE_STALE_KEY_GRACE_MS)
            < self.created_ts
        {
            tracing::warn!(
                room_id = %self.room_id,
                session_id = %self.session_id,
                sender = %sender,
                sent_ts = key_event.sent_ts,
                session_created_ts = self.created_ts,
                "ignoring stale io.element.call.encryption_keys event"
            );
            return;
        }

        if !self
            .verify_inbound_key_sender_trust(
                user_id,
                device_id,
                sender_key,
                sender,
                &key_event.member.claimed_device_id,
            )
            .await
        {
            return;
        }

        // Order this membership snapshot and installation against periodic retirement.
        let membership_guard = self.remote_key_membership.lock().await;
        let Some(membership) = key_sender_membership(
            collect_call_memberships(&room).await,
            sender,
            &key_event.member.claimed_device_id,
            key_event.member.id.as_deref(),
        ) else {
            return;
        };
        let participant_identity_hints = membership.participant_identity_hints;
        tracing::info!(
            room_id = %self.room_id,
            session_id = %self.session_id,
            sender = %sender,
            claimed_device_id = %key_event.member.claimed_device_id,
            member_id = %membership.member_id,
            key_index = key_event.keys.index,
            "received io.element.call.encryption_keys"
        );
        let media_session = self.media_session.read().clone();
        let Some(media_session) = media_session else {
            tracing::warn!(
                room_id = %self.room_id,
                session_id = %self.session_id,
                sender = %sender,
                "native media actor unavailable for received MatrixRTC key"
            );
            return;
        };
        if let Err(error) = media_session
            .set_remote_key(
                membership.user_id,
                participant_identity_hints,
                key_event.keys.index,
                key_event.sent_ts,
                key_event.keys.key.clone(),
            )
            .await
        {
            let message = format!("failed to install remote MatrixRTC key: {error}");
            self.record_remote_e2ee_error(sender, &key_event.member.claimed_device_id, message);
            return;
        }
        self.clear_remote_e2ee_error(sender, &key_event.member.claimed_device_id);

        drop(membership_guard);
        tokio::select! {
            _ = self.stop_key_sharing.cancelled() => {}
            _ = self.acknowledge_remote_key(sender, &membership.member_id, &key_event) => {}
        }
    }

    async fn acknowledge_remote_key(
        &self,
        sender: &str,
        member_id: &str,
        key_event: &EncryptionKeysEventContent,
    ) {
        let recipient = CallParticipantDevice {
            user_id: sender.to_owned(),
            device_id: key_event.member.claimed_device_id.clone(),
        };
        // Serialize a reciprocal offer with rotations and only send to a device
        // currently advertised in this call. The watcher covers late membership.
        let mut state = self.key_shares.lock().await;
        let Some(shares) = state.as_mut() else {
            return;
        };
        let Ok(memberships) = self.collect_key_share_memberships().await else {
            return;
        };
        if !memberships.iter().any(|m| {
            m.user_id == recipient.user_id
                && m.device_id == recipient.device_id
                && m.member_id == member_id
        }) {
            return;
        }
        let Some(remote_key_fingerprint) = self.acknowledged_remote_keys.write().mark(
            sender,
            &key_event.member.claimed_device_id,
            member_id,
            key_event.keys.index,
            &key_event.keys.key,
        ) else {
            return;
        };

        let Some(local_key) = self.active_key.read().clone() else {
            self.acknowledged_remote_keys
                .write()
                .remove(&remote_key_fingerprint);
            return;
        };
        match send_key_to_devices(
            &self.matrix_client,
            &self.room_id,
            &self.local_participant_identity,
            &local_key,
            &[recipient],
        )
        .await
        {
            Ok(outcome) => {
                for (device, violation) in &outcome.blocked {
                    self.record_remote_trust_error(
                        &device.user_id,
                        &device.device_id,
                        violation.user_message(&device.user_id),
                    );
                }
                for device in &outcome.submitted {
                    self.clear_remote_trust_error(&device.user_id, &device.device_id);
                }
                if !outcome.submitted.is_empty() {
                    shares.note_reciprocal_submission(&memberships, &outcome.submitted);
                    tracing::info!(
                        room_id = %self.room_id,
                        session_id = %self.session_id,
                        sender = %sender,
                        device_id = %key_event.member.claimed_device_id,
                        key_index = local_key.key_index,
                        "acknowledged remote MatrixRTC key with current local key"
                    );
                } else {
                    self.acknowledged_remote_keys
                        .write()
                        .remove(&remote_key_fingerprint);
                }
            }
            Err(error) => {
                self.acknowledged_remote_keys
                    .write()
                    .remove(&remote_key_fingerprint);
                tracing::warn!(
                    room_id = %self.room_id,
                    session_id = %self.session_id,
                    sender = %sender,
                    device_id = %key_event.member.claimed_device_id,
                    %error,
                    "failed to acknowledge remote MatrixRTC key"
                );
            }
        }
    }

    async fn collect_key_share_memberships(&self) -> Result<Vec<RoomVoiceMembership>> {
        let room = self.room()?;
        let user = self.matrix_client.user_id().context("not logged in")?;
        let device = self.matrix_client.device_id().context("no device id")?;
        Ok(remote_memberships(
            collect_call_memberships(&room).await,
            user.as_str(),
            device.as_str(),
        ))
    }

    async fn is_local_device_verified(&self) -> Result<bool> {
        Ok(self
            .matrix_client
            .encryption()
            .get_own_device()
            .await?
            .is_some_and(|device| device.is_verified()))
    }

    async fn share_e2ee_key(&self, trigger: KeyShareTrigger) -> Result<()> {
        self.share_e2ee_key_with(trigger, |key, pending| async move {
            send_key_to_devices(
                &self.matrix_client,
                &self.room_id,
                &self.local_participant_identity,
                &key,
                &pending,
            )
            .await
        })
        .await
    }

    async fn share_e2ee_key_with<F, Fut>(&self, trigger: KeyShareTrigger, send_fn: F) -> Result<()>
    where
        F: FnOnce(SenderKey, Vec<CallParticipantDevice>) -> Fut,
        Fut: std::future::Future<Output = Result<KeyDeliveryOutcome>>,
    {
        let mut state = self.key_shares.lock().await;
        let Some(shares) = state.as_mut() else {
            return Ok(());
        };
        // Persist the request before any fallible lookup or network submission.
        if trigger == KeyShareTrigger::Publication {
            shares.schedule_publication_offer();
        }
        let membership_guard = self.remote_key_membership.lock().await;
        let memberships = self.collect_key_share_memberships().await?;
        self.retain_remote_e2ee_errors(&memberships);
        let media = self.media_session.read().clone();
        if let Some(media) = media {
            let mut active =
                std::collections::HashMap::<String, std::collections::HashSet<String>>::new();
            for member in &memberships {
                active
                    .entry(member.user_id.clone())
                    .or_default()
                    .extend(member.participant_identity_hints.iter().cloned());
            }
            if let Err(error) = media.retain_remote_key_identities(active).await {
                // Still rotate the local sender key for departed recipients.
                tracing::warn!(room_id = %self.room_id, %error, "failed to retire remote MatrixRTC receive keys");
            }
        }
        drop(membership_guard);
        let mut next = shares.for_memberships(&memberships);
        let Some(active) = self.active_key.read().clone() else {
            return Ok(());
        };
        let departure = next.rotation_due_to_departure;
        let rotate = trigger == KeyShareTrigger::ScheduledRotation || departure;
        let key = if rotate {
            next.reset_for_rotation();
            generate_sender_key(Some(&active))?
        } else {
            active
        };
        if departure {
            // Revoke the departed device even if the next identity query or Olm send fails.
            self.apply_local_key(key.clone(), true).await?;
            *self.active_key.write() = Some(key.clone());
        }
        let pending = next.pending();
        let delivery = send_fn(key.clone(), pending).await;
        let outcome = match delivery {
            Ok(outcome) => outcome,
            Err(error) => {
                if departure {
                    *shares = next;
                }
                return Err(error);
            }
        };
        for (device, violation) in &outcome.blocked {
            self.record_remote_trust_error(
                &device.user_id,
                &device.device_id,
                violation.user_message(&device.user_id),
            );
        }
        for device in &outcome.submitted {
            self.clear_remote_trust_error(&device.user_id, &device.device_id);
        }
        if rotate && !departure {
            if !outcome.submitted.is_empty() {
                tokio::time::sleep(Duration::from_millis(VOIP_E2EE_USE_KEY_DELAY_MS)).await;
            }
            self.apply_local_key(key.clone(), true).await?;
            *self.active_key.write() = Some(key);
        }
        next.record(&outcome.submitted, trigger == KeyShareTrigger::Publication);
        *shares = next;
        if trigger == KeyShareTrigger::MembershipCheck
            && !self
                .initial_key_share_completed
                .swap(true, Ordering::SeqCst)
        {
            drop(state);
            self.emit_latest_media_snapshot();
        }
        Ok(())
    }

    async fn apply_local_key(&self, key: SenderKey, enabled: bool) -> Result<()> {
        let media_session = self.media_session.read().clone();
        if let Some(media_session) = media_session {
            media_session
                .set_local_key(key.key_index, key.key_b64.clone())
                .await
                .map_err(|error| {
                    crate::error::CoreError::msg(format!(
                        "failed to install local MatrixRTC key: {error}"
                    ))
                })?;
        }
        self.update_status_state(|state| {
            state.errors.clear_local();
            state.status.enabled = enabled;
            state.status.has_setup = true;
            state.status.key_id = Some(key.key_id.clone());
            state.status.key_index = key.key_index;
            state.status.error_message = state.errors.active_message();
            state.status.verification_required = false;
        });
        Ok(())
    }

    fn update_status(&self, update: impl FnOnce(&mut VoipE2eeStatus)) {
        self.update_status_state(|state| update(&mut state.status));
    }

    fn update_status_state(&self, update: impl FnOnce(&mut E2eeStatusState)) {
        let mut state = self.e2ee_status.lock();
        update(&mut state);
        self.events
            .emit(AppEvent::VoipE2eeStatusChanged(state.status.clone()));
    }

    fn record_local_e2ee_error(&self, message: String) {
        let mut state = self.e2ee_status.lock();
        state.errors.set_local(message.clone());
        state.sync_error_message();
        self.events.emit(AppEvent::VoipE2eeError {
            client_id: self.client_id.clone(),
            room_id: self.room_id.clone(),
            session_id: self.session_id.clone(),
            message,
        });
        self.events
            .emit(AppEvent::VoipE2eeStatusChanged(state.status.clone()));
    }

    fn clear_local_e2ee_error(&self) {
        let mut state = self.e2ee_status.lock();
        state.errors.clear_local();
        if state.sync_error_message() {
            self.events
                .emit(AppEvent::VoipE2eeStatusChanged(state.status.clone()));
        }
    }

    fn record_remote_e2ee_error(&self, sender: &str, device_id: &str, message: String) {
        let mut state = self.e2ee_status.lock();
        let changed = state.errors.set_remote(sender, device_id, message.clone());
        let status_changed = state.sync_error_message();
        if changed {
            self.events.emit(AppEvent::VoipE2eeError {
                client_id: self.client_id.clone(),
                room_id: self.room_id.clone(),
                session_id: self.session_id.clone(),
                message,
            });
        }
        if changed || status_changed {
            self.events
                .emit(AppEvent::VoipE2eeStatusChanged(state.status.clone()));
        }
    }

    fn clear_remote_e2ee_error(&self, sender: &str, device_id: &str) {
        let mut state = self.e2ee_status.lock();
        state.errors.clear_remote(sender, device_id);
        if state.sync_error_message() {
            self.events
                .emit(AppEvent::VoipE2eeStatusChanged(state.status.clone()));
        }
    }

    fn record_remote_trust_error(&self, sender: &str, device_id: &str, message: String) {
        let mut state = self.e2ee_status.lock();
        let changed = state
            .errors
            .set_remote_trust_block(sender, device_id, message.clone());
        let status_changed = state.sync_error_message();
        if changed {
            self.events.emit(AppEvent::VoipE2eeError {
                client_id: self.client_id.clone(),
                room_id: self.room_id.clone(),
                session_id: self.session_id.clone(),
                message,
            });
        }
        if changed || status_changed {
            self.events
                .emit(AppEvent::VoipE2eeStatusChanged(state.status.clone()));
        }
    }

    fn clear_remote_trust_error(&self, sender: &str, device_id: &str) {
        let mut state = self.e2ee_status.lock();
        state.errors.clear_remote_trust_block(sender, device_id);
        if state.sync_error_message() {
            self.events
                .emit(AppEvent::VoipE2eeStatusChanged(state.status.clone()));
        }
    }

    fn retain_remote_e2ee_errors(&self, memberships: &[RoomVoiceMembership]) {
        let mut state = self.e2ee_status.lock();
        state.errors.retain_remote_memberships(memberships);
        if state.sync_error_message() {
            self.events
                .emit(AppEvent::VoipE2eeStatusChanged(state.status.clone()));
        }
    }

    fn start_periodic_rotation(self: &Arc<Self>) {
        if !self.e2ee_status().e2ee_required || self.e2ee_rotation_abort.read().is_some() {
            return;
        }

        let session = Arc::clone(self);
        let handle = tokio::spawn(async move {
            let mut interval =
                tokio::time::interval(Duration::from_millis(VOIP_E2EE_PERIODIC_ROTATION_MS));
            interval.tick().await;
            loop {
                interval.tick().await;
                if let Err(error) = session
                    .share_e2ee_key(KeyShareTrigger::ScheduledRotation)
                    .await
                {
                    session.record_local_e2ee_error(error.to_string());
                }
            }
        });
        *self.e2ee_rotation_abort.write() = Some(handle.abort_handle());
    }

    /// Authorize an external LiveKit SFU origin for subscribe-only multi-SFU
    /// connections during this active voice session and reconcile immediately.
    pub async fn approve_subscriber_focus_origin(&self, approved_focus_origin: &str) -> Result<()> {
        let origin = parse_approved_focus_origin(approved_focus_origin)?;
        self.approved_focus_origins.write().insert(origin.clone());
        self.prompted_focus_origins.write().remove(&origin);
        self.subscriber_retry_after
            .write()
            .retain(|focus_key, _| !focus_key.starts_with(&origin));
        self.reconcile_remote_sfus().await;
        self.memberships_changed.notify_one();
        Ok(())
    }

    fn build_participant_identity_aliases(
        &self,
        local_user_id: &str,
        local_device_id: &str,
        memberships: &[ActiveCallMembership],
    ) -> HashMap<String, String> {
        let mut aliases = participant_identity_aliases_from_memberships(memberships);
        let local_canonical = legacy_participant_identity(local_user_id, local_device_id);
        for hint in participant_identity_hints(
            local_user_id,
            local_device_id,
            &self.local_participant_identity,
        ) {
            aliases.insert(hint, local_canonical.clone());
        }
        aliases.insert(self.local_participant_identity.clone(), local_canonical);
        aliases
    }

    async fn reconcile_remote_sfus(&self) {
        let _reconcile_guard = self.subscriber_reconcile_gate.lock().await;
        if self.stop_key_sharing.is_cancelled() {
            return;
        }
        let Ok(room) = self.room() else {
            return;
        };
        let Some(user_id) = self.matrix_client.user_id().map(ToOwned::to_owned) else {
            return;
        };
        let Some(device_id) = self.matrix_client.device_id().map(ToOwned::to_owned) else {
            return;
        };
        let Some(media_session) = self.media_session.read().clone() else {
            return;
        };

        let memberships = active_room_call_memberships(&room).await;
        *self.latest_call_memberships.write() = memberships.clone();
        if self.update_has_non_msc4577_peers_from_snapshot(&media_session.snapshot()) {
            self.emit_latest_media_snapshot();
        }
        let aliases = self.build_participant_identity_aliases(
            user_id.as_str(),
            device_id.as_str(),
            &memberships,
        );
        let identity_user_ids = participant_user_ids_from_memberships(&memberships);
        if let Err(error) = media_session
            .update_participant_identity_aliases(aliases, identity_user_ids)
            .await
        {
            tracing::debug!(
                session_id = %self.session_id,
                %error,
                "failed to update participant identity aliases on media actor"
            );
        }

        let targets = remote_sfu_targets_from_memberships(
            memberships,
            room.room_id().as_str(),
            user_id.as_str(),
            device_id.as_str(),
            &self.primary_focus_url,
            &self.primary_livekit_alias,
        );
        let desired_keys: HashSet<&str> = targets
            .iter()
            .map(|target| target.focus_key.as_str())
            .collect();

        let attached_keys: HashSet<String> = media_session
            .attached_subscriber_keys()
            .await
            .unwrap_or_default()
            .into_iter()
            .collect();

        for stale_key in attached_keys
            .iter()
            .filter(|key| !desired_keys.contains(key.as_str()))
        {
            if let Err(error) = media_session
                .detach_subscriber_room(stale_key.clone())
                .await
            {
                tracing::warn!(
                    session_id = %self.session_id,
                    focus_key = %stale_key,
                    %error,
                    "failed to detach stale multi-SFU subscriber room"
                );
            }
        }
        self.subscriber_retry_after
            .write()
            .retain(|key, _| desired_keys.contains(key.as_str()));

        let now = Instant::now();
        for target in targets {
            if attached_keys.contains(&target.focus_key)
                || self
                    .subscriber_retry_after
                    .read()
                    .get(&target.focus_key)
                    .is_some_and(|retry_after| *retry_after > now)
            {
                continue;
            }
            self.reconcile_single_remote_sfu(&user_id, device_id.as_str(), &media_session, target)
                .await;
        }
    }

    async fn reconcile_single_remote_sfu(
        &self,
        user_id: &matrix_sdk::ruma::OwnedUserId,
        device_id: &str,
        media_session: &MediaSessionHandle,
        target: crate::voip::focus::RemoteSfuTarget,
    ) {
        let approved = self.own_focus_origin.as_deref() == Some(target.focus_origin.as_str())
            || self
                .approved_focus_origins
                .read()
                .contains(&target.focus_origin);
        if !approved {
            self.prompt_external_subscriber_consent(target);
            return;
        }

        if self.stop_key_sharing.is_cancelled() {
            return;
        }
        let credentials = match fetch_join_credentials(
            &self.matrix_client,
            user_id,
            device_id,
            &self.client_id,
            &self.room_id,
            &target.livekit_alias,
            target.focus_url.clone(),
        )
        .await
        {
            Ok(credentials) => credentials,
            Err(error) => {
                tracing::warn!(
                    session_id = %self.session_id,
                    room_id = %self.room_id,
                    focus_origin = %target.focus_origin,
                    %error,
                    "multi-SFU subscriber SFU handshake failed"
                );
                self.subscriber_retry_after
                    .write()
                    .insert(target.focus_key, Instant::now() + SUBSCRIBER_RETRY_COOLDOWN);
                return;
            }
        };

        if self.stop_key_sharing.is_cancelled() {
            return;
        }
        let request = SubscriberRoomConnectRequest {
            focus_key: target.focus_key.clone(),
            url: credentials.lk_url.into(),
            access_token: Zeroizing::new(credentials.lk_token),
            expected_local_identity: credentials.local_participant_identity.into(),
        };
        match media_session.attach_subscriber_room(request).await {
            Ok(()) => {
                self.subscriber_retry_after
                    .write()
                    .remove(&target.focus_key);
                tracing::info!(
                    session_id = %self.session_id,
                    room_id = %self.room_id,
                    focus_origin = %target.focus_origin,
                    livekit_alias = %target.livekit_alias,
                    "attached multi-SFU subscriber LiveKit room"
                );
            }
            Err(error) => {
                tracing::warn!(
                    session_id = %self.session_id,
                    room_id = %self.room_id,
                    focus_origin = %target.focus_origin,
                    %error,
                    "failed to attach multi-SFU subscriber LiveKit room"
                );
                self.subscriber_retry_after
                    .write()
                    .insert(target.focus_key, Instant::now() + SUBSCRIBER_RETRY_COOLDOWN);
            }
        }
    }

    fn prompt_external_subscriber_consent(&self, target: crate::voip::focus::RemoteSfuTarget) {
        if !self
            .prompted_focus_origins
            .write()
            .insert(target.focus_origin.clone())
        {
            return;
        }
        tracing::info!(
            session_id = %self.session_id,
            room_id = %self.room_id,
            focus_origin = %target.focus_origin,
            source_user_id = %target.source_user_id,
            "requesting user approval for mid-call external multi-SFU subscriber origin"
        );
        self.events
            .emit(AppEvent::VoipExternalFocusConsentRequired {
                client_id: self.client_id.clone(),
                room_id: self.room_id.clone(),
                session_id: self.session_id.clone(),
                focus_origin: target.focus_origin,
                own_focus_origin: self.own_focus_origin.clone(),
                source_user_id: target.source_user_id,
                source_server_name: target.source_server_name,
            });
    }

    fn start_membership_watch(self: &Arc<Self>) {
        if self.membership_watch_abort.read().is_some() {
            return;
        }

        let session = Arc::clone(self);
        let handle = tokio::spawn(async move {
            let mut interval = tokio::time::interval(MEMBERSHIP_WATCH_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                let trigger = tokio::select! {
                    _ = interval.tick() => KeyShareTrigger::MembershipCheck,
                    _ = session.memberships_changed.notified() => KeyShareTrigger::MembershipCheck,
                    _ = session.publication_started.notified() => KeyShareTrigger::Publication,
                };
                if trigger == KeyShareTrigger::MembershipCheck {
                    session.reconcile_remote_sfus().await;
                }
                if session.e2ee_status().e2ee_required {
                    match session.share_e2ee_key(trigger).await {
                        Ok(()) => session.clear_local_e2ee_error(),
                        Err(error) => session.record_local_e2ee_error(error.to_string()),
                    }
                }
            }
        });
        *self.membership_watch_abort.write() = Some(handle.abort_handle());
    }

    async fn prepare_join_watchdog(&self) -> (WatchdogInit, u64) {
        if !supports_msc4140(&self.matrix_client).await {
            tracing::info!(
                client_id = %self.client_id,
                room_id = %self.room_id,
                "homeserver does not advertise MSC4140; using fallback 15m membership lease"
            );
            return (WatchdogInit::Unsupported, FALLBACK_MEMBERSHIP_EXPIRES_MS);
        }

        let watchdog_started = std::time::Instant::now();
        let scheduled_at = tokio::time::Instant::now();
        match schedule_delayed_leave(&self.matrix_client, &self.room_id, &self.state_key, None)
            .await
        {
            Ok(scheduled) => {
                tracing::info!(
                    client_id = %self.client_id,
                    room_id = %self.room_id,
                    delay_id = %scheduled.delay_id,
                    protocol = ?scheduled.protocol,
                    elapsed_ms = watchdog_started.elapsed().as_millis() as u64,
                    "voice join delayed leave scheduling completed before membership write"
                );
                *self.leave_delay_id.write() = Some(scheduled.clone());
                (
                    WatchdogInit::Active {
                        scheduled,
                        scheduled_at,
                    },
                    MEMBERSHIP_EXPIRES_MS,
                )
            }
            Err(DelayedEventError::Unsupported { detail }) => {
                tracing::info!(
                    client_id = %self.client_id,
                    room_id = %self.room_id,
                    %detail,
                    "MSC4140 delayed leave permanently rejected at join; using fallback 15m lease"
                );
                (WatchdogInit::Unsupported, FALLBACK_MEMBERSHIP_EXPIRES_MS)
            }
            Err(DelayedEventError::RateLimited {
                retry_after,
                detail,
            }) => {
                tracing::warn!(
                    client_id = %self.client_id,
                    room_id = %self.room_id,
                    ?retry_after,
                    %detail,
                    "MSC4140 delayed leave rate-limited at join; scheduling background retry"
                );
                (
                    WatchdogInit::NeedsReschedule { retry_after },
                    MEMBERSHIP_EXPIRES_MS,
                )
            }
            Err(error) => {
                tracing::warn!(
                    client_id = %self.client_id,
                    room_id = %self.room_id,
                    %error,
                    "MSC4140 delayed leave failed transiently at join; scheduling background retry"
                );
                (
                    WatchdogInit::NeedsReschedule { retry_after: None },
                    MEMBERSHIP_EXPIRES_MS,
                )
            }
        }
    }

    fn observe_local_call_member_sync_event(&self, raw: &Raw<AnySyncStateEvent>) {
        let Ok(Some(state_key)) = raw.get_field::<String>("state_key") else {
            return;
        };
        if state_key != self.state_key {
            return;
        }
        let Ok(value) = raw.deserialize_as::<serde_json::Value>() else {
            return;
        };
        let Some(content_value) = value.get("content") else {
            return;
        };
        let pre_join_event_id = self.pre_join_event_id.read().clone();

        if let Ok(CallMemberEventContent::Empty(_)) =
            serde_json::from_value::<CallMemberEventContent>(content_value.clone())
        {
            let event_id = value.get("event_id").and_then(serde_json::Value::as_str);
            if let (Some(pre_id), Some(ev_id)) = (pre_join_event_id.as_deref(), event_id)
                && pre_id == ev_id
            {
                return;
            }
            if !self.stop_key_sharing.is_cancelled()
                && self.membership_written.load(Ordering::Acquire)
                && self
                    .room()
                    .is_ok_and(|room| room.state() == matrix_sdk::RoomState::Joined)
            {
                self.local_membership_cleared.notify_one();
            }
            return;
        }

        record_observed_local_event_value(
            &value,
            &self.local_participant_identity,
            &self.membership_timestamps,
            &self.known_membership_event_ids,
            pre_join_event_id.as_deref(),
        );
    }

    fn record_pending_delayed_leave(&self, scheduled: ScheduledDelayedLeave) {
        if let Some(ledger) = &self.pending_delayed_leaves {
            record_pending_delayed_leave(
                ledger,
                &self.client_id,
                &self.room_id,
                &self.state_key,
                scheduled,
            );
        }
    }

    fn abort_background_tasks(&self) {
        if let Some(h) = self.e2ee_rotation_abort.write().take() {
            h.abort();
        }
        if let Some(h) = self.membership_watch_abort.write().take() {
            h.abort();
        }
        if let Some(h) = self.media_snapshot_abort.write().take() {
            h.abort();
        }
        if let Some(h) = self.soundboard_receiver_abort.write().take() {
            h.abort();
        }
        self.event_handler_guards.write().clear();
    }

    async fn await_heartbeat_shutdown(&self) {
        let heartbeat_handle = self.heartbeat_task.lock().await.take();
        if let Some(mut handle) = heartbeat_handle
            && tokio::time::timeout(WATCHDOG_HTTP_TIMEOUT + Duration::from_secs(1), &mut handle)
                .await
                .is_err()
        {
            tracing::warn!(
                session_id = %self.session_id,
                "membership heartbeat did not finish within shutdown grace window; aborting"
            );
            handle.abort();
            let _ = handle.await;
        }
    }

    async fn send_empty_membership_state(&self) -> bool {
        match self.room() {
            Ok(room) => match room
                .send_state_event_raw(
                    CALL_MEMBER_EVENT_TYPE,
                    &self.state_key,
                    serde_json::Value::Object(Default::default()),
                )
                .with_request_config(bounded_leave_request_config())
                .await
            {
                Ok(_) => true,
                Err(error) => {
                    tracing::warn!(
                        session_id = %self.session_id,
                        %error,
                        "failed to clear voice membership; retaining delayed leave"
                    );
                    false
                }
            },
            Err(error) => {
                tracing::warn!(
                    session_id = %self.session_id,
                    %error,
                    "voice room unavailable during leave; retaining delayed leave"
                );
                false
            }
        }
    }

    async fn cancel_or_record_delayed_leave(&self, scheduled: ScheduledDelayedLeave) {
        match update_delayed_event(&self.matrix_client, &scheduled, UpdateAction::Cancel).await {
            Ok(()) | Err(DelayedEventError::MissingDelay { .. }) => {}
            Err(error) => {
                tracing::warn!(
                    session_id = %self.session_id,
                    delay_id = %scheduled.delay_id,
                    %error,
                    "failed to cancel delayed leave; recording for rejoin cleanup"
                );
                self.record_pending_delayed_leave(scheduled);
            }
        }
    }

    async fn leave_network_cleanup(&self) {
        let membership_written = self.membership_written.load(Ordering::Acquire);
        let leave_delay = self.leave_delay_id.write().take();

        if !membership_written {
            // Initial membership was never published; never emit a spurious PUT {},
            // but still cancel any pre-scheduled delayed leave.
            if let Some(scheduled) = leave_delay {
                self.cancel_or_record_delayed_leave(scheduled).await;
            }
            return;
        }

        let delay_to_cancel_after_put = match leave_delay {
            Some(scheduled) => {
                // Atomic 1-RTT clean leave: immediately dispatch `{}` and finalize the delay.
                match update_delayed_event(&self.matrix_client, &scheduled, UpdateAction::Send)
                    .await
                {
                    Ok(()) => return,
                    Err(DelayedEventError::MissingDelay { .. }) => {
                        // Already fired or finalized; follow up with an idempotent PUT {}.
                        None
                    }
                    Err(error) => {
                        tracing::warn!(
                            session_id = %self.session_id,
                            delay_id = %scheduled.delay_id,
                            %error,
                            "atomic delayed leave Send failed; falling back to direct PUT {{}}"
                        );
                        Some(scheduled)
                    }
                }
            }
            None => None,
        };

        let membership_cleared = self.send_empty_membership_state().await;
        if let Some(scheduled) = delay_to_cancel_after_put {
            if membership_cleared {
                self.cancel_or_record_delayed_leave(scheduled).await;
            } else {
                // Keep the server-side watchdog when offline so the server clears
                // membership, and track it in memory so a rapid rejoin cancels it first.
                self.record_pending_delayed_leave(scheduled);
            }
        }
    }

    pub async fn leave(&self) {
        tracing::info!(session_id = %self.session_id, "leaving native room voice session");
        self.stop_key_sharing.cancel();
        self.heartbeat_cancel.cancel();
        self.abort_background_tasks();

        if let Err(error) = self.screen_share.stop().await {
            tracing::warn!(
                session_id = %self.session_id,
                %error,
                "native screen share did not stop cleanly"
            );
        }

        let media_session = self.media_session.write().take();
        if let Some(media_session) = media_session
            && let Err(error) = media_session.shutdown().await
        {
            tracing::warn!(
                session_id = %self.session_id,
                %error,
                "native media actor did not shut down cleanly"
            );
        }

        *self.active_key.write() = None;
        self.key_shares.lock().await.take();
        self.acknowledged_remote_keys.write().digests.clear();
        self.update_status_state(|state| {
            state.errors.clear_all();
            state.status.enabled = false;
            state.status.has_setup = false;
            state.status.key_id = None;
            state.status.error_message = None;
        });

        // Local media is gone. Notify the renderer before awaiting heartbeat
        // shutdown or network leave, which may time out while offline.
        self.events.emit(AppEvent::VoipSessionEnded {
            session_id: self.session_id.clone(),
        });

        self.await_heartbeat_shutdown().await;
        self.leave_network_cleanup().await;
    }
}

#[cfg(test)]
mod remote_key_acknowledgement_tests {
    use super::*;

    #[test]
    fn monotonic_snapshot_revision_advances_across_policy_and_media_updates() {
        let mut cursor = MonotonicSnapshotRevision::default();

        // Initial media snapshot (gen=1, rev=5)
        assert_eq!(cursor.next_revision(1, 5), 5);
        // Live soundboard policy refresh while media is still (gen=1, rev=5) -> advances to 6
        assert_eq!(cursor.next_revision(1, 5), 6);
        // Subsequent LiveKit snapshot (gen=1, rev=6) -> advances to 7 (strictly increasing!)
        assert_eq!(cursor.next_revision(1, 6), 7);
        // Subsequent LiveKit snapshot jumping ahead (gen=1, rev=10) -> adopts 10
        assert_eq!(cursor.next_revision(1, 10), 10);
        // New session generation (gen=2, rev=1) -> resets cleanly to 1
        assert_eq!(cursor.next_revision(2, 1), 1);
        // Policy update in generation 2 (still gen=2, rev=1) -> advances to 2
        assert_eq!(cursor.next_revision(2, 1), 2);
    }

    async fn test_voice_session(
        session_id: &str,
    ) -> (
        matrix_sdk::test_utils::mocks::MatrixMockServer,
        Arc<RoomVoiceSession>,
        MediaSessionHandle,
        tokio::sync::mpsc::UnboundedSender<livekit::prelude::RoomEvent>,
        tokio::sync::broadcast::Receiver<AppEvent>,
        Vec<tokio::task::JoinHandle<()>>,
    ) {
        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let events = Arc::new(EventBus::new());
        let rx = events.subscribe();
        let (media, room_events) = MediaSessionHandle::connected_for_test(session_id);
        let (session, workers) = RoomVoiceSession::connected_for_test(
            client,
            "!voice:example.org",
            events,
            media.clone(),
        );
        (server, session, media, room_events, rx, workers)
    }

    #[tokio::test]
    async fn policy_refresh_keeps_active_speakers_and_screen_share_revisions_strictly_monotonic() {
        let (_server, session, media, _room_events, mut rx, workers) =
            test_voice_session("session-r1-timeline").await;
        if let Some(abort) = session.media_snapshot_abort.write().take() {
            abort.abort();
        }

        for step in 0..5 {
            media
                .set_microphone_muted(step % 2 == 0)
                .await
                .expect("advance media snapshot revision");
        }
        assert_eq!(media.snapshot().revision(), 5);

        // Join-time projection seeds runtime store at (gen=1, rev=5).
        let initial = session.project_latest_media_snapshot(&media);
        assert_eq!(initial.generation, 1);
        assert_eq!(initial.revision, 5);
        assert!(initial.soundboard_policy.enabled);

        // Live soundboard policy refresh while raw media is still rev=5 bumps emitted rev to 6.
        let disabled_policy = RoomSoundboardPolicy {
            enabled: false,
            ..RoomSoundboardPolicy::default()
        };
        *session.soundboard_policy.write() = disabled_policy;
        session.emit_latest_media_snapshot();

        match rx.try_recv().expect("policy refresh snapshot event") {
            AppEvent::VoipMediaSessionChanged(snapshot) => {
                assert_eq!(snapshot.generation, 1);
                assert_eq!(snapshot.revision, 6);
                assert_eq!(snapshot.soundboard_policy, disabled_policy);
            }
            other => panic!("expected VoipMediaSessionChanged, got {other:?}"),
        }

        // Advance raw media revision to 6 (which previously collided with emitted rev 6 and got
        // dropped by useNativeMediaRuntimeStore).
        media.set_deafened(true).await.expect("deafen media");
        assert_eq!(media.snapshot().revision(), 6);

        session.emit_active_speakers_changed();
        match rx.try_recv().expect("active speakers event") {
            AppEvent::VoipActiveSpeakersChanged {
                generation,
                revision,
                ..
            } => {
                assert_eq!(generation, 1);
                assert_eq!(revision, 7);
            }
            other => panic!("expected VoipActiveSpeakersChanged, got {other:?}"),
        }

        session.emit_screen_share_runtime_changed();
        match rx.try_recv().expect("screen share runtime event") {
            AppEvent::VoipScreenShareRuntimeChanged {
                generation,
                revision,
                ..
            } => {
                assert_eq!(generation, 1);
                assert_eq!(revision, 8);
            }
            other => panic!("expected VoipScreenShareRuntimeChanged, got {other:?}"),
        }

        for worker in workers {
            worker.abort();
        }
        let _ = media.shutdown().await;
    }

    #[tokio::test]
    async fn snapshot_watch_emits_strictly_higher_revision_after_policy_refresh() {
        let (_server, session, media, _room_events, mut rx, workers) =
            test_voice_session("session-r1-watch").await;

        let initial = session.project_latest_media_snapshot(&media);
        assert_eq!(initial.revision, 0);

        let updated_policy = RoomSoundboardPolicy {
            enabled: false,
            allow_external_sounds: false,
            play_power_level: 50,
            ..RoomSoundboardPolicy::default()
        };
        *session.soundboard_policy.write() = updated_policy;
        session.emit_latest_media_snapshot();

        match tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("policy event timeout")
            .expect("policy event")
        {
            AppEvent::VoipMediaSessionChanged(snapshot) => {
                assert_eq!(snapshot.revision, 1);
                assert_eq!(snapshot.soundboard_policy, updated_policy);
                assert!(!snapshot.audio.deafened);
            }
            other => panic!("expected VoipMediaSessionChanged, got {other:?}"),
        }

        // Structural media change advances raw revision from 0 -> 1; live watch must emit rev 2.
        media.set_deafened(true).await.expect("deafen media");
        assert_eq!(media.snapshot().revision(), 1);

        match tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("watch event timeout")
            .expect("watch event")
        {
            AppEvent::VoipMediaSessionChanged(snapshot) => {
                assert_eq!(snapshot.revision, 2);
                assert!(snapshot.audio.deafened);
                assert_eq!(snapshot.soundboard_policy, updated_policy);
            }
            other => panic!("expected VoipMediaSessionChanged from watch, got {other:?}"),
        }

        if let Some(abort) = session.media_snapshot_abort.write().take() {
            abort.abort();
        }
        for worker in workers {
            worker.abort();
        }
        let _ = media.shutdown().await;
    }

    #[tokio::test]
    async fn snapshot_projection_and_emission_read_fresh_media_and_policy_inside_cursor_lock() {
        let (_server, session, media, _room_events, mut rx, workers) =
            test_voice_session("session-r2-fresh-read").await;
        if let Some(abort) = session.media_snapshot_abort.write().take() {
            abort.abort();
        }

        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let holder_session = Arc::clone(&session);
        let holder = std::thread::spawn(move || {
            let _cursor_guard = holder_session.emitted_snapshot_cursor.lock();
            locked_tx.send(()).expect("signal cursor locked");
            release_rx.recv().expect("wait for cursor release");
        });
        locked_rx.recv().expect("cursor locked");

        // Start both an emitter and a join-time projector BEFORE mutating policy & media.
        // Because both must read media + policy inside `emitted_snapshot_cursor.lock()`, neither
        // can snapshot the stale pre-mutation state and emit it at a higher revision later.
        let (emit_entered_tx, emit_entered_rx) = std::sync::mpsc::channel();
        let emit_session = Arc::clone(&session);
        let emitter = std::thread::spawn(move || {
            emit_entered_tx.send(()).expect("signal emitter entered");
            emit_session.emit_latest_media_snapshot();
        });
        emit_entered_rx.recv().expect("emitter entered");

        let (project_entered_tx, project_entered_rx) = std::sync::mpsc::channel();
        let project_session = Arc::clone(&session);
        let project_media = media.clone();
        let projector = std::thread::spawn(move || {
            project_entered_tx
                .send(())
                .expect("signal projector entered");
            project_session.project_latest_media_snapshot(&project_media)
        });
        project_entered_rx.recv().expect("projector entered");

        tokio::time::sleep(Duration::from_millis(20)).await;

        let updated_policy = RoomSoundboardPolicy {
            enabled: false,
            allow_external_sounds: false,
            play_power_level: 75,
            ..RoomSoundboardPolicy::default()
        };
        *session.soundboard_policy.write() = updated_policy;
        media.set_deafened(true).await.expect("deafen media");
        assert!(media.snapshot().audio().deafened());
        assert_eq!(media.snapshot().revision(), 1);

        release_tx.send(()).expect("release cursor lock");
        holder.join().expect("join cursor holder");
        emitter.join().expect("join emitter");
        let projected = projector.join().expect("join projector");

        let emitted = match rx.try_recv().expect("emitted media snapshot") {
            AppEvent::VoipMediaSessionChanged(snapshot) => snapshot,
            other => panic!("expected VoipMediaSessionChanged, got {other:?}"),
        };

        assert!(emitted.audio.deafened);
        assert_eq!(emitted.soundboard_policy, updated_policy);
        assert!(projected.audio.deafened);
        assert_eq!(projected.soundboard_policy, updated_policy);
        assert_ne!(emitted.revision, projected.revision);
        assert_eq!(emitted.revision.min(projected.revision), 1);
        assert_eq!(emitted.revision.max(projected.revision), 2);

        for worker in workers {
            worker.abort();
        }
        let _ = media.shutdown().await;
    }

    #[test]
    fn media_session_structure_changed_detects_can_publish_data_toggle() {
        let session_id = MediaSessionId::new("session-sb").expect("valid session ID");
        let allowed = tungstn_media::MediaSessionSnapshot::new(
            session_id.clone(),
            SessionGeneration::INITIAL,
            1,
            MediaSessionLifecycle::Joined,
        )
        .with_can_publish_data(true);
        let denied = tungstn_media::MediaSessionSnapshot::new(
            session_id,
            SessionGeneration::INITIAL,
            2,
            MediaSessionLifecycle::Joined,
        )
        .with_can_publish_data(false);

        assert!(media_session_structure_changed(&allowed, &denied));
        assert!(!media_session_structure_changed(&denied, &denied));
    }

    #[test]
    fn acknowledges_new_keys_and_bounds_session_digests() {
        let mut acks = KeyAcknowledgements::default();
        let first = acks
            .mark("sender", "device", "member", 0, "key")
            .expect("first key acknowledgement");
        assert!(acks.mark("sender", "device", "member", 0, "key").is_none());
        let mut other_session = KeyAcknowledgements::default();
        assert_ne!(
            first,
            other_session
                .mark("sender", "device", "member", 0, "key")
                .expect("other session acknowledgement")
        );
        for n in 1..=MAX_ACKNOWLEDGEMENTS {
            assert!(
                acks.mark("sender", "device", "member", 0, &n.to_string())
                    .is_some()
            );
        }
        assert_eq!(acks.digests.len(), MAX_ACKNOWLEDGEMENTS);
        assert!(!acks.digests.contains(&first));
    }

    #[test]
    fn only_olm_metadata_from_the_claimed_user_and_device_is_accepted() {
        use matrix_sdk::deserialized_responses::VerificationState;
        use matrix_sdk::ruma::{device_id, user_id};

        let mut info = EncryptionInfo {
            sender: user_id!("@alice:example.org").into(),
            sender_device: Some(device_id!("A").into()),
            algorithm_info: AlgorithmInfo::OlmV1Curve25519AesSha2 {
                curve25519_public_key_base64: "sender key".into(),
            },
            verification_state: VerificationState::Verified,
            forwarder: None,
        };
        assert!(authenticated_sender(None, "@alice:example.org", "A").is_none());
        assert!(authenticated_sender(Some(&info), "@alice:example.org", "B").is_none());
        assert!(authenticated_sender(Some(&info), "@bob:example.org", "A").is_none());
        assert!(authenticated_sender(Some(&info), "@alice:example.org", "A").is_some());
        info.sender_device = None;
        assert!(authenticated_sender(Some(&info), "@alice:example.org", "A").is_none());
    }

    #[test]
    fn e2ee_error_sources_track_local_and_remote_recovery_independently() {
        let mut state = E2eeStatusState::new(VoipE2eeStatus {
            client_id: "client".to_owned(),
            room_id: "!room:example.org".to_owned(),
            session_id: "session-1".to_owned(),
            enabled: true,
            has_setup: true,
            e2ee_required: true,
            verification_required: false,
            key_id: Some("k1".to_owned()),
            key_index: 0,
            authority: None,
            error_message: None,
        });

        // A remote key install failure must NOT be cleared by an unrelated local key-share success.
        state
            .errors
            .set_remote("@henk:matrix.org", "DEV1", "remote key failed".to_owned());
        assert!(state.sync_error_message());
        assert_eq!(
            state.status.error_message.as_deref(),
            Some("remote key failed")
        );

        state.errors.clear_local();
        assert!(!state.sync_error_message());
        assert_eq!(
            state.status.error_message.as_deref(),
            Some("remote key failed")
        );

        // A second failing peer keeps the error active when the first recovers.
        state
            .errors
            .set_remote("@bob:matrix.org", "DEV2", "bob key failed".to_owned());
        assert!(state.sync_error_message());
        assert_eq!(
            state.status.error_message.as_deref(),
            Some("bob key failed")
        );

        state.errors.clear_remote("@bob:matrix.org", "DEV2");
        assert!(state.sync_error_message());
        assert_eq!(
            state.status.error_message.as_deref(),
            Some("remote key failed")
        );

        // Departure of the failing remote device clears its error.
        let remaining = vec![RoomVoiceMembership {
            user_id: "@other:matrix.org".to_owned(),
            device_id: "DEV3".to_owned(),
            member_id: "m3".to_owned(),
            participant_identity_hints: vec!["@other:matrix.org:DEV3".to_owned()],
            created_ts: 1,
        }];
        state.errors.retain_remote_memberships(&remaining);
        assert!(state.sync_error_message());
        assert_eq!(state.status.error_message, None);

        // Local key-share error is unaffected by remote recovery and clears only when local clears.
        state.errors.set_local("key share failed".to_owned());
        assert!(state.sync_error_message());
        assert_eq!(
            state.status.error_message.as_deref(),
            Some("key share failed")
        );
        state.errors.clear_remote("@henk:matrix.org", "DEV1");
        assert!(!state.sync_error_message());
        assert_eq!(
            state.status.error_message.as_deref(),
            Some("key share failed")
        );
        state.errors.clear_local();
        assert!(state.sync_error_message());
        assert_eq!(state.status.error_message, None);
    }

    #[tokio::test]
    async fn soundboard_cross_room_encrypted_guard_blocks_unsubscribed_joined_rooms() {
        use matrix_sdk::ruma::{RoomVersionId, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use serde_json::json;

        use crate::soundboard::{
            ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE, placeholder_encrypted_file_json,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);

        let voice_room_id = room_id!("!voice-room:example.org");
        let other_e2ee_room_id = room_id!("!other-secret:example.org");

        let mut own_file = placeholder_encrypted_file_json();
        own_file.as_object_mut().expect("obj").insert(
            "url".to_owned(),
            serde_json::Value::String("mxc://example.org/own-secret".to_owned()),
        );
        let mut other_file = placeholder_encrypted_file_json();
        other_file.as_object_mut().expect("obj").insert(
            "url".to_owned(),
            serde_json::Value::String("mxc://example.org/other-secret".to_owned()),
        );

        let make_pack_ev = |event_id: &str, file: serde_json::Value| {
            serde_json::from_value::<
                matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
            >(json!({
                "type": ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
                "state_key": "default",
                "sender": user_id,
                "event_id": event_id,
                "origin_server_ts": 100,
                "content": {
                    "pack": { "display_name": "Secret Pack" },
                    "sounds": {
                        "sec": { "file": file, "body": "Secret" }
                    }
                }
            }))
            .expect("pack event")
        };

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11))
                    .add_state_event(make_pack_ev("$ev-own", own_file)),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(other_e2ee_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11))
                    .add_state_event(make_pack_ev("$ev-other", other_file)),
            )
            .await;

        let voice_room = client.get_room(voice_room_id).expect("voice room");

        // Own room's encrypted clip is allowed.
        assert!(
            !super::is_encrypted_sound_owned_by_other_room(
                &client,
                None,
                &voice_room,
                "mxc://example.org/own-secret",
            )
            .await
        );
        // Encrypted clip from another joined (even unsubscribed!) room MUST be blocked.
        assert!(
            super::is_encrypted_sound_owned_by_other_room(
                &client,
                None,
                &voice_room,
                "mxc://example.org/other-secret",
            )
            .await
        );
        // Unrelated plaintext MXC is not flagged as a cross-room encrypted clip.
        assert!(
            !super::is_encrypted_sound_owned_by_other_room(
                &client,
                None,
                &voice_room,
                "mxc://example.org/normal-clip",
            )
            .await
        );
    }

    #[tokio::test]
    async fn initial_key_share_completion_flips_readiness_and_emits_monotonic_snapshot() {
        use std::sync::Arc;

        use matrix_sdk::ruma::{RoomVersionId, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        use super::{KeyShareTrigger, MediaKeyShares, generate_sender_key};
        use crate::event_bus::{AppEvent, EventBus};
        use crate::voip::media_session::MediaSessionHandle;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("user id").to_owned();
        let events_factory = EventFactory::new().sender(&user_id);
        let voice_room_id = room_id!("!e2ee-entrance:example.org");
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events_factory.create(&user_id, RoomVersionId::V11)),
            )
            .await;

        let event_bus = Arc::new(EventBus::new());
        let mut event_rx_bus = event_bus.subscribe();
        let (media_handle, _room_event_tx, _, _) =
            MediaSessionHandle::spawn_connected_soundboard_test("e2ee-key-share-test");

        let (session, tasks) = super::RoomVoiceSession::connected_for_test(
            client,
            voice_room_id.as_str(),
            event_bus,
            media_handle.clone(),
        );
        let initial_snap = session.project_latest_media_snapshot(&media_handle);
        assert!(
            !initial_snap.initial_key_share_completed,
            "E2EE session must start with initial_key_share_completed = false"
        );

        *session.active_key.write() = Some(generate_sender_key(None).expect("sender key"));
        *session.key_shares.lock().await = Some(MediaKeyShares::default());

        session
            .share_e2ee_key(KeyShareTrigger::MembershipCheck)
            .await
            .expect("initial membership key share pass succeeds");

        let ready_snap = session.project_latest_media_snapshot(&media_handle);
        assert!(ready_snap.initial_key_share_completed);
        assert!(
            ready_snap.revision >= initial_snap.revision,
            "snapshot revision must remain monotonic"
        );

        // Drain bus events until we observe the readiness snapshot change event.
        let mut saw_ready_event = false;
        while let Ok(event) = event_rx_bus.try_recv() {
            if let AppEvent::VoipMediaSessionChanged(snapshot) = event
                && snapshot.initial_key_share_completed
            {
                saw_ready_event = true;
            }
        }
        assert!(
            saw_ready_event,
            "completing initial key share must emit VoipMediaSessionChanged"
        );

        for task in tasks {
            task.abort();
        }
        media_handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn trigger_soundboard_gates_compat_audio_on_non_msc4577_peers_and_policy() {
        use std::sync::{Arc, atomic::Ordering};

        use base64::Engine as _;
        use matrix_sdk::ruma::{RoomVersionId, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use tungstn_ipc_types::{RoomSoundboardPolicy, SoundboardTriggerRequest};

        use crate::event_bus::EventBus;
        use crate::voip::media_session::{MediaSessionHandle, TestCompatAudioEvent};

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("user id").to_owned();
        let events_factory = EventFactory::new().sender(&user_id);
        let voice_room_id = room_id!("!compat-gate:example.org");
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events_factory.create(&user_id, RoomVersionId::V11)),
            )
            .await;

        let (media_handle, _room_event_tx, published_data, compat_audio_log) =
            MediaSessionHandle::spawn_connected_soundboard_test("compat-gate-test");

        let (session, tasks) = super::RoomVoiceSession::connected_for_test(
            client,
            voice_room_id.as_str(),
            Arc::new(EventBus::new()),
            media_handle.clone(),
        );

        let enabled_policy = RoomSoundboardPolicy {
            version: 1,
            enabled: true,
            allow_external_sounds: true,
            play_power_level: 0,
        };
        *session.soundboard_policy.write() = enabled_policy;
        session.soundboard_engine.lock().set_policy(enabled_policy);

        let pcm_samples = vec![1200i16; 960];
        let mut pcm_bytes = Vec::with_capacity(pcm_samples.len() * 2);
        for sample in &pcm_samples {
            pcm_bytes.extend_from_slice(&sample.to_le_bytes());
        }
        let pcm_b64 = base64::engine::general_purpose::STANDARD.encode(&pcm_bytes);

        // 1. When all peers support MSC4577 (has_non_msc4577_peers == false), compat PCM is ignored.
        session.has_non_msc4577_peers.store(false, Ordering::SeqCst);
        let first = session
            .trigger_soundboard(SoundboardTriggerRequest {
                mxc: "mxc://example.org/airhorn".to_owned(),
                shortcode: "airhorn".to_owned(),
                body: Some("Airhorn".to_owned()),
                emoji: None,
                sha256: None,
                volume: Some(1.0),
                compat_pcm_base64: Some(pcm_b64.clone()),
            })
            .await
            .expect("first trigger succeeds");
        assert!(!first.play_id.is_empty());
        assert_eq!(published_data.lock().expect("lock").len(), 1);
        assert!(
            compat_audio_log.lock().expect("lock").is_empty(),
            "compat audio must NOT stream when has_non_msc4577_peers is false"
        );

        // 2. When a non-MSC4577 peer is present, immediate retrigger succeeds (no cooldown) and streams compat PCM.
        session.has_non_msc4577_peers.store(true, Ordering::SeqCst);
        let second = session
            .trigger_soundboard(SoundboardTriggerRequest {
                mxc: "mxc://example.org/airhorn".to_owned(),
                shortcode: "airhorn".to_owned(),
                body: Some("Airhorn".to_owned()),
                emoji: None,
                sha256: None,
                volume: Some(1.0),
                compat_pcm_base64: Some(pcm_b64.clone()),
            })
            .await
            .expect("second trigger succeeds immediately with compat audio");
        assert_eq!(published_data.lock().expect("lock").len(), 2);
        assert_eq!(
            *compat_audio_log.lock().expect("lock"),
            vec![TestCompatAudioEvent::Played {
                play_id: second.play_id.clone(),
                sample_count: 960,
                preempted: false,
            }]
        );

        // 3. Immediate subsequent trigger succeeds with no cooldown and preempts prior compat audio.
        let third = session
            .trigger_soundboard(SoundboardTriggerRequest {
                mxc: "mxc://example.org/airhorn".to_owned(),
                shortcode: "airhorn".to_owned(),
                body: None,
                emoji: None,
                sha256: None,
                volume: Some(1.0),
                compat_pcm_base64: Some(pcm_b64.clone()),
            })
            .await
            .expect("immediate retrigger must succeed without cooldown");
        assert_eq!(published_data.lock().expect("lock").len(), 3);
        assert_eq!(
            *compat_audio_log.lock().expect("lock"),
            vec![
                TestCompatAudioEvent::Played {
                    play_id: second.play_id.clone(),
                    sample_count: 960,
                    preempted: false,
                },
                TestCompatAudioEvent::Played {
                    play_id: third.play_id.clone(),
                    sample_count: 960,
                    preempted: true,
                },
            ]
        );

        // 4. Subsequent trigger without compat PCM stops the previously playing compat stream.
        let fourth = session
            .trigger_soundboard(SoundboardTriggerRequest {
                mxc: "mxc://example.org/airhorn".to_owned(),
                shortcode: "airhorn".to_owned(),
                body: None,
                emoji: None,
                sha256: None,
                volume: Some(1.0),
                compat_pcm_base64: None,
            })
            .await
            .expect("trigger without compat PCM succeeds");
        assert!(!fourth.play_id.is_empty());
        assert_eq!(published_data.lock().expect("lock").len(), 4);
        assert_eq!(
            compat_audio_log.lock().expect("lock").last(),
            Some(&TestCompatAudioEvent::Stopped { play_id: None })
        );

        // 5. Disabled policy rejects trigger BEFORE decoding compat_pcm_base64 (zero PCM allocation).
        let disabled_policy = RoomSoundboardPolicy {
            enabled: false,
            ..enabled_policy
        };
        *session.soundboard_policy.write() = disabled_policy;
        session.soundboard_engine.lock().set_policy(disabled_policy);
        let policy_err = session
            .trigger_soundboard(SoundboardTriggerRequest {
                mxc: "mxc://example.org/airhorn".to_owned(),
                shortcode: "airhorn".to_owned(),
                body: None,
                emoji: None,
                sha256: None,
                volume: Some(1.0),
                compat_pcm_base64: Some("!!!not-valid-base64!!!".to_owned()),
            })
            .await
            .expect_err("disabled policy must block trigger before compat PCM decode");
        assert!(
            matches!(
                policy_err,
                crate::error::CoreError::Soundboard {
                    code: crate::error::SoundboardErrorCode::PolicyDisabled,
                    ..
                }
            ),
            "expected PolicyDisabled before base64 decode, got {policy_err:?}"
        );
        let _ = pcm_b64;
        assert_eq!(
            compat_audio_log.lock().expect("lock").len(),
            3,
            "policy-blocked trigger must not stream compat audio"
        );

        for task in tasks {
            task.abort();
        }
        media_handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn transient_key_share_failure_keeps_readiness_false_until_subsequent_pass_succeeds() {
        use std::sync::Arc;

        use matrix_sdk::ruma::{RoomVersionId, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        use super::{KeyShareTrigger, MediaKeyShares, generate_sender_key};
        use crate::error::CoreError;
        use crate::event_bus::{AppEvent, EventBus};
        use crate::voip::media_session::MediaSessionHandle;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("user id").to_owned();
        let events_factory = EventFactory::new().sender(&user_id);
        let voice_room_id = room_id!("!e2ee-transient:example.org");
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events_factory.create(&user_id, RoomVersionId::V11)),
            )
            .await;

        let event_bus = Arc::new(EventBus::new());
        let mut event_rx_bus = event_bus.subscribe();
        let (media_handle, _room_event_tx, _, _) =
            MediaSessionHandle::spawn_connected_soundboard_test("e2ee-transient-test");

        let (session, tasks) = super::RoomVoiceSession::connected_for_test(
            client,
            voice_room_id.as_str(),
            event_bus,
            media_handle.clone(),
        );
        *session.active_key.write() = Some(generate_sender_key(None).expect("sender key"));
        *session.key_shares.lock().await = Some(MediaKeyShares::default());

        // Pass 1: transient send_key_to_devices error must NOT flip initial_key_share_completed.
        let err = session
            .share_e2ee_key_with(KeyShareTrigger::MembershipCheck, |_key, _pending| async {
                Err(CoreError::msg("transient homeserver 503"))
            })
            .await;
        assert!(err.is_err());
        assert!(
            !session
                .project_latest_media_snapshot(&media_handle)
                .initial_key_share_completed,
            "transient key-share failure must keep initial_key_share_completed = false"
        );
        while let Ok(event) = event_rx_bus.try_recv() {
            if let AppEvent::VoipMediaSessionChanged(snapshot) = event {
                assert!(
                    !snapshot.initial_key_share_completed,
                    "must not emit initial_key_share_completed = true after failed pass"
                );
            }
        }

        // Pass 2: subsequent MembershipCheck pass succeeds -> flips true and emits snapshot.
        session
            .share_e2ee_key_with(KeyShareTrigger::MembershipCheck, |_key, _pending| async {
                Ok(super::KeyDeliveryOutcome::default())
            })
            .await
            .expect("retry key share succeeds");
        assert!(
            session
                .project_latest_media_snapshot(&media_handle)
                .initial_key_share_completed
        );
        let mut saw_ready = false;
        while let Ok(event) = event_rx_bus.try_recv() {
            if let AppEvent::VoipMediaSessionChanged(snapshot) = event
                && snapshot.initial_key_share_completed
            {
                saw_ready = true;
            }
        }
        assert!(saw_ready);

        for task in tasks {
            task.abort();
        }
        media_handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn remote_trust_blocks_surface_deduped_e2ee_error_preserve_legitimate_peers_and_clear_on_departure()
     {
        use std::collections::HashSet;
        use std::sync::Arc;

        use matrix_sdk::ruma::{RoomVersionId, room_id, user_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use serde_json::json;

        use super::{
            CallParticipantDevice, KeyDeliveryOutcome, KeyShareTrigger, MediaKeyShares,
            RoomVoiceMembership, generate_sender_key,
        };
        use crate::event_bus::{AppEvent, EventBus};
        use crate::voip::key_transport::DeviceTrustViolation;
        use crate::voip::media_session::MediaSessionHandle;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user = client.user_id().expect("own user id").to_owned();
        let bob_user = user_id!("@bob:example.org").to_owned();
        let eve_user = user_id!("@eve:example.org").to_owned();
        let voice_room_id = room_id!("!e2ee-trust-block:example.org");
        let events_factory = EventFactory::new().room(voice_room_id).sender(&own_user);

        let now = super::now_ms();
        let make_member_ev =
            |sender: &matrix_sdk::ruma::UserId, device_id: &str, event_id: &str| {
                serde_json::from_value::<
                    matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
                >(json!({
                    "type": super::CALL_MEMBER_EVENT_TYPE,
                    "state_key": format!("_{sender}_{device_id}_m.call"),
                    "sender": sender,
                    "event_id": event_id,
                    "origin_server_ts": now,
                    "content": {
                        "application": "m.call",
                        "call_id": "",
                        "scope": "m.room",
                        "device_id": device_id,
                        "membershipID": format!("mem-{device_id}"),
                        "expires": 3_600_000,
                        "created_ts": now,
                        "focus_active": {
                            "focus_selection": "oldest_membership",
                            "type": "livekit"
                        },
                        "foci_preferred": [{
                            "type": "livekit",
                            "livekit_alias": voice_room_id.as_str(),
                            "livekit_service_url": "https://lk.example.org"
                        }]
                    }
                }))
                .expect("call member state event")
            };

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events_factory.create(&own_user, RoomVersionId::V11))
                    .add_state_event(events_factory.member(&own_user))
                    .add_state_event(events_factory.member(&bob_user))
                    .add_state_event(events_factory.member(&eve_user))
                    .add_state_event(make_member_ev(&bob_user, "BOB_VERIFIED", "$m-bob"))
                    .add_state_event(make_member_ev(&eve_user, "EVE_UNSIGNED", "$m-eve")),
            )
            .await;

        let event_bus = Arc::new(EventBus::new());
        let mut bus_rx = event_bus.subscribe();
        let (media_handle, _room_event_tx, _, _) =
            MediaSessionHandle::spawn_connected_soundboard_test("e2ee-trust-test");
        let (session, tasks) = super::RoomVoiceSession::connected_for_test(
            client,
            voice_room_id.as_str(),
            event_bus,
            media_handle.clone(),
        );
        *session.active_key.write() = Some(generate_sender_key(None).expect("sender key"));
        *session.key_shares.lock().await = Some(MediaKeyShares::default());

        let bob_device = CallParticipantDevice {
            user_id: bob_user.to_string(),
            device_id: "BOB_VERIFIED".to_owned(),
        };
        let eve_device = CallParticipantDevice {
            user_id: eve_user.to_string(),
            device_id: "EVE_UNSIGNED".to_owned(),
        };

        // Pass 1: Eve's unsigned device is blocked while Bob's verified device succeeds.
        for pass in 0..2 {
            let bob_clone = bob_device.clone();
            let eve_clone = eve_device.clone();
            session
                .share_e2ee_key_with(
                    KeyShareTrigger::MembershipCheck,
                    |_key, pending| async move {
                        if pass == 0 {
                            assert!(pending.contains(&bob_clone));
                            assert!(pending.contains(&eve_clone));
                        }
                        Ok(KeyDeliveryOutcome {
                            submitted: HashSet::from([bob_clone]),
                            blocked: vec![(
                                eve_clone,
                                DeviceTrustViolation::VerifiedUserHasUnsignedDevice,
                            )],
                        })
                    },
                )
                .await
                .expect("mixed batch succeeds for legitimate peer");
        }

        let expected_msg =
            DeviceTrustViolation::VerifiedUserHasUnsignedDevice.user_message(eve_user.as_str());
        assert_eq!(
            session.e2ee_status().error_message.as_deref(),
            Some(expected_msg.as_str()),
            "trust violation must surface in VoipE2eeStatus.error_message"
        );

        // Two passes with the same (user_id, device_id, message) must emit VoipE2eeError only once.
        let mut error_events = Vec::new();
        while let Ok(ev) = bus_rx.try_recv() {
            if let AppEvent::VoipE2eeError { message, .. } = ev {
                error_events.push(message);
            }
        }
        assert_eq!(error_events, vec![expected_msg.clone()]);

        // Bob was checkpointed (2 submissions -> no longer pending), while blocked Eve remains pending
        // so recovering verification later automatically delivers the key.
        {
            let shares = session.key_shares.lock().await;
            let pending = shares.as_ref().expect("key shares").pending();
            assert!(!pending.contains(&bob_device));
            assert!(pending.contains(&eve_device));
        }

        // An independent remote key install error for Bob must NOT be clobbered by clearing
        // trust blocks, and vice versa.
        session.record_remote_e2ee_error(
            bob_user.as_str(),
            "BOB_VERIFIED",
            "bob inbound install failed".to_owned(),
        );
        assert_eq!(
            session.e2ee_status().error_message.as_deref(),
            Some(expected_msg.as_str()),
            "remote trust block remains active alongside unrelated inbound key error"
        );

        // When Eve departs (only Bob remains in call memberships), Eve's trust block clears
        // while Bob's remaining inbound error surfaces cleanly.
        let only_bob = vec![RoomVoiceMembership {
            user_id: bob_user.to_string(),
            device_id: "BOB_VERIFIED".to_owned(),
            member_id: "mem-BOB_VERIFIED".to_owned(),
            participant_identity_hints: vec![format!("{bob_user}:BOB_VERIFIED")],
            created_ts: now,
        }];
        session.retain_remote_e2ee_errors(&only_bob);
        assert_eq!(
            session.e2ee_status().error_message.as_deref(),
            Some("bob inbound install failed")
        );

        // Clearing Bob's inbound error clears VoipE2eeStatus.error_message completely.
        session.clear_remote_e2ee_error(bob_user.as_str(), "BOB_VERIFIED");
        assert_eq!(session.e2ee_status().error_message, None);

        for task in tasks {
            task.abort();
        }
        media_handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn stop_soundboard_stops_local_compat_audio_even_when_can_publish_data_is_revoked() {
        use std::sync::Arc;

        use super::SoundboardErrorCode;
        use crate::error::CoreError;
        use crate::event_bus::EventBus;
        use crate::voip::media_session::{MediaSessionHandle, TestCompatAudioEvent};
        use matrix_sdk::ruma::{RoomVersionId, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("user id").to_owned();
        let events_factory = EventFactory::new().sender(&user_id);
        let voice_room_id = room_id!("!compat-revoke:example.org");
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events_factory.create(&user_id, RoomVersionId::V11)),
            )
            .await;

        let (media_handle, _room_event_tx, _, compat_audio_log) =
            MediaSessionHandle::spawn_connected_soundboard_test_with_publish_data(
                "compat-revoke-test",
                false,
            );
        let (session, tasks) = super::RoomVoiceSession::connected_for_test(
            client,
            voice_room_id.as_str(),
            Arc::new(EventBus::new()),
            media_handle.clone(),
        );

        // Simulate an already-running local compat audio stream when data publish was revoked.
        media_handle
            .play_soundboard_compat_audio("play-active".to_owned(), vec![100i16; 960])
            .await
            .expect("seed active compat playback");

        let err = session
            .stop_soundboard(None, true)
            .await
            .expect_err("stop_soundboard still reports PublishDataDenied for remote stop");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::PublishDataDenied,
                ..
            }
        ));
        assert_eq!(
            *compat_audio_log.lock().expect("lock"),
            vec![
                TestCompatAudioEvent::Played {
                    play_id: "play-active".to_owned(),
                    sample_count: 960,
                    preempted: false,
                },
                TestCompatAudioEvent::Stopped { play_id: None },
            ],
            "local compat audio must still be stopped even if can_publish_data is revoked"
        );

        for task in tasks {
            task.abort();
        }
        media_handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn remote_soundboard_stop_halts_local_compat_audio_for_moderator_and_own_second_device() {
        use std::sync::Arc;

        use matrix_sdk::ruma::{RoomVersionId, room_id, user_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use serde_json::json;

        use crate::event_bus::{AppEvent, EventBus};
        use crate::soundboard::SOUNDBOARD_STOP_TOPIC;
        use crate::voip::media_session::{
            IncomingSoundboardPacket, MediaSessionHandle, TestCompatAudioEvent,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user = client.user_id().expect("own user id").to_owned();
        let mod_user = user_id!("@mod:example.org").to_owned();
        let bob_user = user_id!("@bob:example.org").to_owned();
        let voice_room_id = room_id!("!remote-stop-compat:example.org");
        let events_factory = EventFactory::new().room(voice_room_id).sender(&mod_user);

        let power_levels_ev = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "m.room.power_levels",
            "state_key": "",
            "sender": mod_user,
            "event_id": "$pl",
            "origin_server_ts": 10,
            "content": {
                "users_default": 0,
                "redact": 50,
                "users": {
                    mod_user.as_str(): 50,
                    own_user.as_str(): 0,
                    bob_user.as_str(): 0
                }
            }
        }))
        .expect("power levels state event");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events_factory.create(&mod_user, RoomVersionId::V11))
                    .add_state_event(events_factory.member(&own_user))
                    .add_state_event(events_factory.member(&mod_user))
                    .add_state_event(events_factory.member(&bob_user))
                    .add_state_event(power_levels_ev),
            )
            .await;

        let event_bus = Arc::new(EventBus::new());
        let mut bus_rx = event_bus.subscribe();
        let (media_handle, _room_event_tx, _, compat_audio_log) =
            MediaSessionHandle::spawn_connected_soundboard_test("remote-stop-compat-test");
        let (session, tasks) = super::RoomVoiceSession::connected_for_test(
            client,
            voice_room_id.as_str(),
            event_bus,
            media_handle.clone(),
        );

        // Register a locally playing clip and seed compat playback.
        session.soundboard_engine.lock().register_local_play(
            "play-own-1".to_owned(),
            own_user.to_string(),
            std::time::Instant::now(),
        );
        media_handle
            .play_soundboard_compat_audio("play-own-1".to_owned(), vec![100i16; 960])
            .await
            .expect("seed play-own-1");

        // 1. Non-moderator @bob trying to stop our play_id must be rejected and NOT halt compat audio.
        session
            .handle_incoming_soundboard_packet(IncomingSoundboardPacket {
                topic: SOUNDBOARD_STOP_TOPIC.to_owned(),
                payload: Arc::new(br#"{"play_id":"play-own-1"}"#.to_vec()),
                sender_identity: "@bob:example.org:BOB1".to_owned(),
                resolved_user_id: bob_user.to_string(),
                encryption_type: livekit::e2ee::EncryptionType::Gcm,
                is_encrypted_session: true,
                received_at_ms: 100,
            })
            .await;
        assert_eq!(compat_audio_log.lock().expect("lock").len(), 1);

        // 2. @bob sending `{ all: true }` (stopping their own clips) must NOT halt our compat audio.
        session
            .handle_incoming_soundboard_packet(IncomingSoundboardPacket {
                topic: SOUNDBOARD_STOP_TOPIC.to_owned(),
                payload: Arc::new(br#"{"all":true}"#.to_vec()),
                sender_identity: "@bob:example.org:BOB1".to_owned(),
                resolved_user_id: bob_user.to_string(),
                encryption_type: livekit::e2ee::EncryptionType::Gcm,
                is_encrypted_session: true,
                received_at_ms: 101,
            })
            .await;
        assert_eq!(compat_audio_log.lock().expect("lock").len(), 1);

        // 3. Moderator @mod stopping our `play-own-1` MUST halt our local compat audio stream!
        session
            .handle_incoming_soundboard_packet(IncomingSoundboardPacket {
                topic: SOUNDBOARD_STOP_TOPIC.to_owned(),
                payload: Arc::new(br#"{"play_id":"play-own-1"}"#.to_vec()),
                sender_identity: "@mod:example.org:MOD1".to_owned(),
                resolved_user_id: mod_user.to_string(),
                encryption_type: livekit::e2ee::EncryptionType::Gcm,
                is_encrypted_session: true,
                received_at_ms: 102,
            })
            .await;
        assert_eq!(
            *compat_audio_log.lock().expect("lock"),
            vec![
                TestCompatAudioEvent::Played {
                    play_id: "play-own-1".to_owned(),
                    sample_count: 960,
                    preempted: false,
                },
                TestCompatAudioEvent::Stopped {
                    play_id: Some("play-own-1".to_owned()),
                },
            ]
        );

        // 4. Our own second device sending `{ all: true }` MUST halt our active local compat audio!
        session.soundboard_engine.lock().register_local_play(
            "play-own-2".to_owned(),
            own_user.to_string(),
            std::time::Instant::now(),
        );
        media_handle
            .play_soundboard_compat_audio("play-own-2".to_owned(), vec![200i16; 960])
            .await
            .expect("seed play-own-2");
        session
            .handle_incoming_soundboard_packet(IncomingSoundboardPacket {
                topic: SOUNDBOARD_STOP_TOPIC.to_owned(),
                payload: Arc::new(br#"{"all":true}"#.to_vec()),
                sender_identity: format!("{own_user}:SECOND_DEVICE"),
                resolved_user_id: own_user.to_string(),
                encryption_type: livekit::e2ee::EncryptionType::Gcm,
                is_encrypted_session: true,
                received_at_ms: 103,
            })
            .await;
        assert_eq!(
            compat_audio_log.lock().expect("lock").last(),
            Some(&TestCompatAudioEvent::Stopped { play_id: None })
        );

        // 5. Remote play from another user must NOT halt local compat audio, whereas a play
        //    from our own second device MUST halt our active local compat audio stream.
        session.soundboard_engine.lock().register_local_play(
            "play-own-3".to_owned(),
            own_user.to_string(),
            std::time::Instant::now(),
        );
        media_handle
            .play_soundboard_compat_audio("play-own-3".to_owned(), vec![300i16; 960])
            .await
            .expect("seed play-own-3");
        let count_after_seed = compat_audio_log.lock().expect("lock").len();
        session
            .handle_incoming_soundboard_packet(IncomingSoundboardPacket {
                topic: crate::soundboard::ACTIVE_SOUNDBOARD_WRITE_PROTOCOL
                    .play_write_topic()
                    .to_owned(),
                payload: Arc::new(
                    br#"{"url":"mxc://example.org/bob","shortcode":"horn","com.tungstn.soundboard.play_id":"bob-play-1"}"#
                        .to_vec(),
                ),
                sender_identity: "@bob:example.org:BOB1".to_owned(),
                resolved_user_id: bob_user.to_string(),
                encryption_type: livekit::e2ee::EncryptionType::Gcm,
                is_encrypted_session: true,
                received_at_ms: 104,
            })
            .await;
        assert_eq!(
            compat_audio_log.lock().expect("lock").len(),
            count_after_seed,
            "another participant playing must not stop local compat audio"
        );
        session
            .handle_incoming_soundboard_packet(IncomingSoundboardPacket {
                topic: crate::soundboard::ACTIVE_SOUNDBOARD_WRITE_PROTOCOL
                    .play_write_topic()
                    .to_owned(),
                payload: Arc::new(
                    br#"{"url":"mxc://example.org/second","shortcode":"horn","com.tungstn.soundboard.play_id":"own-second-play"}"#
                        .to_vec(),
                ),
                sender_identity: format!("{own_user}:SECOND_DEVICE"),
                resolved_user_id: own_user.to_string(),
                encryption_type: livekit::e2ee::EncryptionType::Gcm,
                is_encrypted_session: true,
                received_at_ms: 105,
            })
            .await;
        assert_eq!(
            compat_audio_log.lock().expect("lock").last(),
            Some(&TestCompatAudioEvent::Stopped { play_id: None }),
            "own second device playing must stop local compat audio"
        );

        let mut saw_mod_stop_event = false;
        let mut saw_own_all_event = false;
        while let Ok(ev) = bus_rx.try_recv() {
            if let AppEvent::VoipSoundboardStopped {
                sender_user_id,
                play_id,
                all_for_sender,
                ..
            } = ev
            {
                if sender_user_id == mod_user.as_str() && play_id.as_deref() == Some("play-own-1") {
                    saw_mod_stop_event = true;
                }
                if sender_user_id == own_user.as_str() && all_for_sender {
                    saw_own_all_event = true;
                }
            }
        }
        assert!(saw_mod_stop_event);
        assert!(saw_own_all_event);

        for task in tasks {
            task.abort();
        }
        media_handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn trigger_soundboard_resolves_builtin_clip_after_policy_and_falls_back_on_upload_error()
    {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        use matrix_sdk::ruma::{RoomVersionId, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use tungstn_ipc_types::{RoomSoundboardPolicy, SoundboardTriggerRequest};

        use crate::error::{CoreError, SoundboardErrorCode};
        use crate::event_bus::EventBus;
        use crate::soundboard_defaults::find_builtin_clip_by_mxc;
        use crate::voip::media_session::MediaSessionHandle;
        use crate::voip::soundboard_transport::decode_play_signal;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("user id").to_owned();
        let events_factory = EventFactory::new().sender(&user_id);
        let voice_room_id = room_id!("!builtin-trigger:example.org");
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events_factory.create(&user_id, RoomVersionId::V11)),
            )
            .await;

        let (media_handle, _room_event_tx, published_data, _compat_audio_log) =
            MediaSessionHandle::spawn_connected_soundboard_test("builtin-trigger-test");
        let (session, tasks) = super::RoomVoiceSession::connected_for_test(
            client,
            voice_room_id.as_str(),
            Arc::new(EventBus::new()),
            media_handle.clone(),
        );

        let airhorn = find_builtin_clip_by_mxc("mxc://builtin.tungstn.invalid/airhorn")
            .expect("built-in airhorn clip");

        // 1. When allow_external_sounds is false, built-in clips are rejected BEFORE resolver runs.
        let restricted = RoomSoundboardPolicy {
            version: 1,
            enabled: true,
            allow_external_sounds: false,
            play_power_level: 0,
        };
        *session.soundboard_policy.write() = restricted;
        session.soundboard_engine.lock().set_policy(restricted);

        let resolver_calls = Arc::new(AtomicUsize::new(0));
        let calls_hook = Arc::clone(&resolver_calls);
        let blocked = session
            .trigger_soundboard_with_builtin_resolver(
                SoundboardTriggerRequest {
                    mxc: airhorn.mxc.clone(),
                    shortcode: airhorn.shortcode.to_owned(),
                    body: Some(airhorn.body.to_owned()),
                    emoji: Some(airhorn.emoji.to_owned()),
                    sha256: Some(airhorn.sha256.clone()),
                    volume: Some(1.0),
                    compat_pcm_base64: None,
                },
                move |_| {
                    calls_hook.fetch_add(1, Ordering::SeqCst);
                    async {
                        Ok(Some((
                            "mxc://example.org/should-not-run".to_owned(),
                            String::new(),
                        )))
                    }
                },
            )
            .await
            .expect_err("external-disallowed policy must block built-in clip");
        assert!(matches!(
            blocked,
            CoreError::Soundboard {
                code: SoundboardErrorCode::ExternalSoundsDisallowed,
                ..
            }
        ));
        assert_eq!(resolver_calls.load(Ordering::SeqCst), 0);

        // 2. When external sounds are allowed, resolver's real MXC and canonical sha256 are sent on the wire.
        let allowed = RoomSoundboardPolicy {
            allow_external_sounds: true,
            ..restricted
        };
        *session.soundboard_policy.write() = allowed;
        session.soundboard_engine.lock().set_policy(allowed);

        let expected_sha = airhorn.sha256.clone();
        session
            .trigger_soundboard_with_builtin_resolver(
                SoundboardTriggerRequest {
                    mxc: airhorn.mxc.clone(),
                    shortcode: airhorn.shortcode.to_owned(),
                    body: Some(airhorn.body.to_owned()),
                    emoji: Some(airhorn.emoji.to_owned()),
                    sha256: None,
                    volume: Some(1.0),
                    compat_pcm_base64: None,
                },
                move |_| async move {
                    Ok(Some((
                        "mxc://alice.example.org/uploaded-airhorn".to_owned(),
                        expected_sha,
                    )))
                },
            )
            .await
            .expect("built-in trigger succeeds with uploaded MXC");

        let first_signal = {
            let guard = published_data.lock().expect("lock");
            assert_eq!(guard.len(), 1);
            decode_play_signal(&guard[0].1).expect("decode first play signal")
        };
        assert_eq!(first_signal.mxc, "mxc://alice.example.org/uploaded-airhorn");
        assert_eq!(
            first_signal.sha256.as_deref(),
            Some(airhorn.sha256.as_str())
        );

        // 3. On transient upload failure, trigger falls back to built-in MXC + canonical sha256.
        session
            .trigger_soundboard_with_builtin_resolver(
                SoundboardTriggerRequest {
                    mxc: airhorn.mxc.clone(),
                    shortcode: airhorn.shortcode.to_owned(),
                    body: Some(airhorn.body.to_owned()),
                    emoji: Some(airhorn.emoji.to_owned()),
                    sha256: None,
                    volume: Some(1.0),
                    compat_pcm_base64: None,
                },
                |_| async { Err(CoreError::msg("temporary upload failure")) },
            )
            .await
            .expect("built-in trigger falls back cleanly on upload error");

        let second_signal = {
            let guard = published_data.lock().expect("lock");
            assert_eq!(guard.len(), 2);
            decode_play_signal(&guard[1].1).expect("decode second play signal")
        };
        assert_eq!(second_signal.mxc, airhorn.mxc);
        assert_eq!(
            second_signal.sha256.as_deref(),
            Some(airhorn.sha256.as_str())
        );

        for task in tasks {
            task.abort();
        }
        media_handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn superseded_local_soundboard_trigger_does_not_publish_over_newer_trigger_or_stop_all() {
        use std::sync::Arc;
        use std::sync::atomic::Ordering;

        use base64::Engine as _;
        use matrix_sdk::ruma::{RoomVersionId, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use tungstn_ipc_types::SoundboardTriggerRequest;

        use crate::event_bus::EventBus;
        use crate::soundboard_defaults::find_builtin_clip_by_mxc;
        use crate::voip::media_session::{MediaSessionHandle, TestCompatAudioEvent};
        use crate::voip::soundboard_transport::{SoundboardStopSignal, decode_play_signal};

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user = client.user_id().expect("logged in user").to_owned();
        let events_factory = EventFactory::new();
        let voice_room_id = room_id!("!soundboard-race:example.org");
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events_factory.create(&own_user, RoomVersionId::V11)),
            )
            .await;

        let (media_handle, _room_event_tx, published_data, compat_audio_log) =
            MediaSessionHandle::spawn_connected_soundboard_test("soundboard-race-test");
        let (session, tasks) = super::RoomVoiceSession::connected_for_test(
            client,
            voice_room_id.as_str(),
            Arc::new(EventBus::new()),
            media_handle.clone(),
        );
        session.has_non_msc4577_peers.store(true, Ordering::SeqCst);

        let airhorn = find_builtin_clip_by_mxc("mxc://builtin.tungstn.invalid/airhorn")
            .expect("built-in airhorn clip");
        let pcm_bytes: Vec<u8> = vec![900i16; 960]
            .into_iter()
            .flat_map(i16::to_le_bytes)
            .collect();
        let pcm_b64 = base64::engine::general_purpose::STANDARD.encode(&pcm_bytes);

        // 1. Slow built-in upload (trigger 1) is overtaken by fast room clip (trigger 2).
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let slow_session = Arc::clone(&session);
        let slow_mxc = airhorn.mxc.clone();
        let slow_sha = airhorn.sha256.clone();
        let slow_pcm = pcm_b64.clone();
        let slow_handle = tokio::spawn(async move {
            slow_session
                .trigger_soundboard_with_builtin_resolver(
                    SoundboardTriggerRequest {
                        mxc: slow_mxc,
                        shortcode: "airhorn".to_owned(),
                        body: Some("Airhorn".to_owned()),
                        emoji: None,
                        sha256: None,
                        volume: Some(1.0),
                        compat_pcm_base64: Some(slow_pcm),
                    },
                    move |_| async move {
                        let _ = entered_tx.send(());
                        let _ = release_rx.await;
                        Ok(Some((
                            "mxc://example.org/slow-uploaded-airhorn".to_owned(),
                            slow_sha,
                        )))
                    },
                )
                .await
        });

        entered_rx.await.expect("slow trigger entered resolver");

        let fast_result = session
            .trigger_soundboard(SoundboardTriggerRequest {
                mxc: "mxc://example.org/fast-clip".to_owned(),
                shortcode: "fast".to_owned(),
                body: Some("Fast".to_owned()),
                emoji: None,
                sha256: None,
                volume: Some(1.0),
                compat_pcm_base64: Some(pcm_b64.clone()),
            })
            .await
            .expect("fast trigger succeeds");
        assert!(!fast_result.play_id.is_empty());

        let _ = release_tx.send(());
        let slow_result = slow_handle
            .await
            .expect("slow task join")
            .expect("superseded trigger resolves cleanly");
        assert!(
            slow_result.play_id.is_empty(),
            "superseded trigger must return empty play_id"
        );

        // Only the fast trigger was published on the wire, streams compat audio, and owns active_plays.
        {
            let published = published_data.lock().expect("lock");
            assert_eq!(published.len(), 1);
            let signal = decode_play_signal(&published[0].1).expect("decode play signal");
            assert_eq!(signal.play_id, fast_result.play_id);
            assert_eq!(signal.mxc, "mxc://example.org/fast-clip");
        }
        assert_eq!(
            *compat_audio_log.lock().expect("lock"),
            vec![TestCompatAudioEvent::Played {
                play_id: fast_result.play_id.clone(),
                sample_count: 960,
                preempted: false,
            }]
        );
        assert!(
            session
                .soundboard_engine
                .lock()
                .validate_local_stop(
                    own_user.as_str(),
                    false,
                    &SoundboardStopSignal::PlayId(fast_result.play_id),
                    std::time::Instant::now(),
                )
                .is_ok(),
            "fast trigger must remain the sole owned active play"
        );

        // 2. stop_soundboard(all = true) arriving mid-upload prevents the pending trigger from publishing.
        let (entered2_tx, entered2_rx) = tokio::sync::oneshot::channel();
        let (release2_tx, release2_rx) = tokio::sync::oneshot::channel();
        let slow_session2 = Arc::clone(&session);
        let slow_mxc2 = airhorn.mxc.clone();
        let slow_sha2 = airhorn.sha256.clone();
        let slow_handle2 = tokio::spawn(async move {
            slow_session2
                .trigger_soundboard_with_builtin_resolver(
                    SoundboardTriggerRequest {
                        mxc: slow_mxc2,
                        shortcode: "airhorn".to_owned(),
                        body: None,
                        emoji: None,
                        sha256: None,
                        volume: Some(1.0),
                        compat_pcm_base64: Some(pcm_b64),
                    },
                    move |_| async move {
                        let _ = entered2_tx.send(());
                        let _ = release2_rx.await;
                        Ok(Some((
                            "mxc://example.org/stopped-before-publish".to_owned(),
                            slow_sha2,
                        )))
                    },
                )
                .await
        });

        entered2_rx
            .await
            .expect("second slow trigger entered resolver");
        session
            .stop_soundboard(None, true)
            .await
            .expect("stop all succeeds");
        let published_after_stop = published_data.lock().expect("lock").len();
        let compat_after_stop = compat_audio_log.lock().expect("lock").len();

        let _ = release2_tx.send(());
        let stopped_result = slow_handle2
            .await
            .expect("second slow task join")
            .expect("stopped trigger resolves cleanly");
        assert!(stopped_result.play_id.is_empty());
        assert_eq!(
            published_data.lock().expect("lock").len(),
            published_after_stop,
            "trigger superseded by stop_soundboard(all=true) must not publish"
        );
        assert_eq!(
            compat_audio_log.lock().expect("lock").len(),
            compat_after_stop,
            "trigger superseded by stop_soundboard(all=true) must not play compat audio"
        );

        for task in tasks {
            task.abort();
        }
        media_handle.shutdown().await.expect("clean shutdown");
    }
}

#[cfg(test)]
mod media_snapshot_projection_tests {
    use super::{active_speakers, media_session_structure_changed};
    use tungstn_media::{
        MediaConnectionQuality, MediaParticipantId, MediaParticipantSnapshot,
        MediaParticipantState, MediaSessionId, MediaSessionLifecycle, MediaSessionSnapshot,
        ScreenShareCaptureBackend, ScreenShareMemoryPath, ScreenShareRuntimeSnapshot,
        SessionGeneration, VideoAccelerationKind, VideoCodec, VideoCodecImplementationId,
        VideoResolution,
    };

    fn snapshot(revision: u64, lifecycle: MediaSessionLifecycle) -> MediaSessionSnapshot {
        MediaSessionSnapshot::new(
            MediaSessionId::new("session-1").expect("valid session ID"),
            SessionGeneration::INITIAL,
            revision,
            lifecycle,
        )
    }

    fn screen_share(encoded_frames: u64) -> ScreenShareRuntimeSnapshot {
        ScreenShareRuntimeSnapshot::new(
            ScreenShareCaptureBackend::LinuxPortalPipeWire,
            ScreenShareMemoryPath::HardwareZeroCopy,
            VideoCodecImplementationId::new("vaapi").expect("valid implementation ID"),
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
            VideoResolution::new(1920, 1080).expect("valid resolution"),
            60,
        )
        .expect("valid screen-share runtime")
        .with_statistics(60_000, encoded_frames, 0)
    }

    fn participant(speaking: bool) -> MediaParticipantSnapshot {
        MediaParticipantSnapshot::new(
            MediaParticipantId::new("PA_alice").expect("valid participant ID"),
            "@alice:example.org:ALICE",
            "Alice",
            false,
            MediaParticipantState::Active,
            MediaConnectionQuality::Excellent,
            speaking,
            false,
            Vec::new(),
        )
    }

    #[test]
    fn revision_and_runtime_only_updates_are_not_structural() {
        let previous =
            snapshot(10, MediaSessionLifecycle::Joined).with_screen_share(Some(screen_share(100)));
        let current =
            snapshot(11, MediaSessionLifecycle::Joined).with_screen_share(Some(screen_share(160)));

        assert!(!media_session_structure_changed(&previous, &current));
        assert_ne!(previous.screen_share(), current.screen_share());
    }

    #[test]
    fn lifecycle_updates_remain_structural() {
        let previous = snapshot(10, MediaSessionLifecycle::Joined);
        let current = snapshot(11, MediaSessionLifecycle::Reconnecting);

        assert!(media_session_structure_changed(&previous, &current));
    }

    #[test]
    fn active_speaker_updates_are_not_structural() {
        let previous =
            snapshot(10, MediaSessionLifecycle::Joined).with_participants(vec![participant(false)]);
        let current =
            snapshot(11, MediaSessionLifecycle::Joined).with_participants(vec![participant(true)]);

        assert!(!media_session_structure_changed(&previous, &current));
        assert!(active_speakers(&previous).is_empty());
        assert_eq!(
            active_speakers(&current),
            vec!["@alice:example.org:ALICE".to_owned()],
        );
    }
}

async fn is_encrypted_sound_owned_by_other_room(
    matrix_client: &matrix_sdk::Client,
    client_runtime: Option<&ClientRuntime>,
    current_room: &matrix_sdk::Room,
    mxc: &str,
) -> bool {
    // If this clip belongs to the current room itself, allow it.
    if find_local_encrypted_soundboard_file(current_room, mxc)
        .await
        .ok()
        .flatten()
        .is_some()
    {
        return false;
    }
    if let Ok(packs) =
        read_local_room_soundboard_packs(current_room, SoundboardPackScope::Room, false).await
        && packs
            .iter()
            .any(|pack| pack.sounds.iter().any(|item| item.url == mxc))
    {
        return false;
    }

    // Check every other joined room (including parent Spaces and unsubscribed E2EE rooms)
    // plus any subscribed rooms in the local state store for a matching encrypted clip.
    let mut checked_rooms = HashSet::new();
    checked_rooms.insert(current_room.room_id().to_owned());

    for other_room in matrix_client.joined_rooms() {
        if checked_rooms.insert(other_room.room_id().to_owned())
            && find_local_encrypted_soundboard_file(&other_room, mxc)
                .await
                .ok()
                .flatten()
                .is_some()
        {
            return true;
        }
    }

    if let Some(runtime) = client_runtime
        && let Ok(parent_spaces) = runtime
            .joined_parent_spaces_for_room(current_room.room_id().as_str())
            .await
    {
        for space in parent_spaces {
            if checked_rooms.insert(space.room_id().to_owned())
                && find_local_encrypted_soundboard_file(&space, mxc)
                    .await
                    .ok()
                    .flatten()
                    .is_some()
            {
                return true;
            }
        }
    }

    for event_type in SOUNDBOARD_ROOMS_READ_EVENT_TYPES {
        let kind =
            matrix_sdk::ruma::events::GlobalAccountDataEventType::from((*event_type).to_owned());
        let Ok(Some(raw)) = matrix_client.account().account_data_raw(kind).await else {
            continue;
        };
        let Ok(value) = raw.deserialize_as::<serde_json::Value>() else {
            continue;
        };
        let Some(map) = value.as_object() else {
            continue;
        };
        for pack_ref in parse_soundboard_room_refs(map) {
            let Ok(room_id) = matrix_sdk::ruma::OwnedRoomId::try_from(pack_ref.room_id.as_str())
            else {
                continue;
            };
            if !checked_rooms.insert(room_id.clone()) {
                continue;
            }
            if let Some(other_room) = matrix_client.get_room(&room_id)
                && find_local_encrypted_soundboard_file(&other_room, mxc)
                    .await
                    .ok()
                    .flatten()
                    .is_some()
            {
                return true;
            }
        }
    }

    false
}

fn media_session_error(error: impl std::fmt::Display) -> crate::error::CoreError {
    crate::error::CoreError::msg(format!("native media session command failed: {error}"))
}

fn native_screen_share_error(error: impl std::fmt::Display) -> crate::error::CoreError {
    crate::error::CoreError::msg(format!("native screen-share operation failed: {error}"))
}

fn screen_share_source(
    source: Option<tungstn_ipc_types::VoipScreenShareSource>,
) -> Result<tungstn_media::ScreenShareSource> {
    use std::num::{NonZeroU32, NonZeroU64};
    use tungstn_ipc_types::VoipScreenShareSource;
    use tungstn_media::ScreenShareSource;
    let invalid =
        || crate::error::CoreError::msg("Select an available screen or window before sharing");
    match source {
        None if cfg!(any(target_os = "linux", target_os = "macos")) => {
            Ok(ScreenShareSource::SystemPicker)
        }
        Some(VoipScreenShareSource::Display { display_id }) => Ok(ScreenShareSource::Display {
            display_id: NonZeroU32::new(display_id).ok_or_else(invalid)?,
        }),
        Some(VoipScreenShareSource::Window {
            window_id,
            owner_pid,
        }) if owner_pid <= i32::MAX as u32 => Ok(ScreenShareSource::Window {
            window_id: NonZeroU32::new(window_id).ok_or_else(invalid)?,
            owner_pid: NonZeroU32::new(owner_pid).ok_or_else(invalid)?,
        }),
        Some(VoipScreenShareSource::WindowsDisplay {
            monitor,
            device_name_hash,
        }) if cfg!(target_os = "windows") => {
            let monitor = monitor
                .parse::<u64>()
                .ok()
                .filter(|id| *id <= isize::MAX as u64)
                .and_then(NonZeroU64::new)
                .ok_or_else(invalid)?;
            let device_name_hash = device_name_hash.parse::<u64>().map_err(|_| invalid())?;
            Ok(ScreenShareSource::WindowsDisplay {
                monitor,
                device_name_hash,
            })
        }
        Some(VoipScreenShareSource::WindowsWindow {
            window,
            owner_pid,
            process_started,
        }) if cfg!(target_os = "windows") => {
            let window = window
                .parse::<u64>()
                .ok()
                .filter(|id| *id <= isize::MAX as u64)
                .and_then(NonZeroU64::new)
                .ok_or_else(invalid)?;
            let owner_pid = NonZeroU32::new(owner_pid).ok_or_else(invalid)?;
            let process_started = process_started
                .parse::<u64>()
                .ok()
                .and_then(NonZeroU64::new)
                .ok_or_else(invalid)?;
            Ok(ScreenShareSource::WindowsWindow {
                window,
                owner_pid,
                process_started,
            })
        }
        _ => Err(invalid()),
    }
}

#[cfg(test)]
mod tests {
    use super::screen_share_source;
    use tungstn_ipc_types::VoipScreenShareSource;
    use tungstn_media::ScreenShareSource;

    #[test]
    fn screen_share_source_maps_none_to_system_picker_on_macos_and_linux() {
        let resolved = screen_share_source(None);
        if cfg!(any(target_os = "linux", target_os = "macos")) {
            assert_eq!(
                resolved.expect("system picker source"),
                ScreenShareSource::SystemPicker
            );
        } else {
            assert!(resolved.is_err());
        }

        let display = screen_share_source(Some(VoipScreenShareSource::Display { display_id: 7 }))
            .expect("explicit display source");
        assert!(
            matches!(display, ScreenShareSource::Display { display_id } if display_id.get() == 7)
        );
        assert!(
            screen_share_source(Some(VoipScreenShareSource::Display { display_id: 0 })).is_err()
        );
    }
}
