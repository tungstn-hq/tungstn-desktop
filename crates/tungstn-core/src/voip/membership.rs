use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use anyhow::Context;
use futures_util::stream::{self, StreamExt};
use matrix_sdk::Client as MatrixClient;
use matrix_sdk::config::RequestConfig;
use matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState;
use matrix_sdk::ruma::api::client::delayed_events::{
    DelayParameters, delayed_state_event,
    update_delayed_event::{self, UpdateAction},
};
use matrix_sdk::ruma::api::error::{ErrorKind, FromHttpResponseError, RetryAfter};
use matrix_sdk::ruma::api::{FeatureFlag, SupportedVersions};
use matrix_sdk::ruma::events::StateEventType;
use matrix_sdk::ruma::events::call::member::CallMemberEventContent;
use matrix_sdk::ruma::serde::Raw;
use matrix_sdk::ruma::{OwnedEventId, RoomId};
use parking_lot::RwLock;
use reqwest::StatusCode;
use serde_json::json;
use tokio::sync::Notify;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tungstn_media::{MediaSessionLifecycle, MediaSessionSnapshot};

use crate::error::Result;

/// MatrixRTC call membership event type (MSC3401).
pub(super) const CALL_MEMBER_EVENT_TYPE: &str = "org.matrix.msc3401.call.member";

/// Maximum safe JSON integer accepted by Ruma's `js_int::UInt` (`2^53 - 1`).
const MAX_SAFE_JS_UINT: u64 = 9_007_199_254_740_991;

// ── MSC4140-capable homeserver timings ────────────────────────────────────────

/// Membership lease duration in milliseconds (4 hours) when MSC4140 delayed
/// events are supported, matching MatrixRTC / Element Call and
/// [`super::member_state`]'s `MAX_MEMBERSHIP_AGE_MS`.
pub(super) const MEMBERSHIP_EXPIRES_MS: u64 = 4 * 60 * 60 * 1_000;

/// Renewal cadence for the `org.matrix.msc3401.call.member` state event (1 hour)
/// when MSC4140 delayed events are supported.
///
/// Decoupled from the MSC4140 crash watchdog so steady-state calls emit at most
/// one state event per hour (zero renewals for calls under an hour) while keeping
/// a 3-hour retry buffer before the 4-hour lease expires.
const MEMBERSHIP_RENEWAL_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// Retry delay after a failed hourly membership lease renewal.
const MEMBERSHIP_RENEWAL_RETRY_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Server-side MSC4140 delayed-leave watchdog timeout (30 seconds).
///
/// While connected, restarting the watchdog updates server-side timer state only
/// and writes zero room events. If the client crashes or loses connectivity
/// permanently, the homeserver publishes the empty-state leave event after this
/// delay.
pub(super) const DELAYED_LEAVE_DELAY_MS: u64 = 30_000;

/// Restart cadence for the MSC4140 delayed-leave watchdog (10 seconds).
///
/// Gives three restart attempts inside the 30-second watchdog window while
/// staying well below Synapse's default `rc_delayed_event_mgmt` rate limit.
const WATCHDOG_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);

/// Faster retry delay after a transient watchdog restart failure (5 seconds).
const WATCHDOG_RETRY_INTERVAL: Duration = Duration::from_secs(5);

/// Per-request HTTP timeout for MSC4140 watchdog & leave cleanup requests (5 seconds).
pub(super) const WATCHDOG_HTTP_TIMEOUT: Duration = Duration::from_secs(5);

/// Capped exponential backoff schedule for rescheduling a delayed leave after
/// a transient join-time or recovery-time scheduling failure.
const WATCHDOG_RESCHEDULE_BACKOFFS: [Duration; 4] = [
    Duration::from_secs(10),
    Duration::from_secs(20),
    Duration::from_secs(60),
    Duration::from_secs(5 * 60),
];

// ── Non-MSC4140 fallback timings ──────────────────────────────────────────────

/// Membership lease duration in milliseconds (15 minutes) when the homeserver
/// does not advertise MSC4140 delayed events.
pub(super) const FALLBACK_MEMBERSHIP_EXPIRES_MS: u64 = 15 * 60 * 1_000;

/// Renewal cadence (5 minutes) when running without MSC4140 delayed events.
const FALLBACK_MEMBERSHIP_RENEWAL_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Retry delay (2 minutes) after a failed renewal without MSC4140.
const FALLBACK_MEMBERSHIP_RENEWAL_RETRY_INTERVAL: Duration = Duration::from_secs(2 * 60);

// ── Rate-limit, circuit-breaker, sleep/wake & self-heal bounds ────────────────

const RATE_LIMIT_MIN_DELAY: Duration = Duration::from_secs(5);
const RATE_LIMIT_MAX_DELAY: Duration = Duration::from_secs(60);
const RATE_LIMIT_MAX_JITTER_MS: u64 = 500;

/// Maximum consecutive `MissingDelay` recoveries without an intervening clean
/// `restart` before tripping the circuit breaker to [`WatchdogState::Unsupported`].
const MAX_CONSECUTIVE_MISSING_DELAYS: u8 = 2;

/// Cooldown between sync-triggered local state-key self-heal writes.
const SELF_HEAL_COOLDOWN: Duration = Duration::from_secs(30);

/// Maximum consecutive sync-triggered self-heals without an intervening clean
/// renewal or watchdog tick.
const MAX_CONSECUTIVE_SELF_HEALS: u8 = 3;

/// Maximum interval between wall-clock checks to detect OS suspend/resume on
/// platforms where monotonic `Instant` pauses during sleep.
const MAX_WALL_CHECK_INTERVAL: Duration = Duration::from_secs(60);

/// Suppress duplicate wall-clock renewals if a membership write completed less
/// than 5 seconds ago.
const DUPLICATE_WRITE_GUARD: Duration = Duration::from_secs(5);

/// Retention TTL for uncancelled delayed leaves in [`PendingDelayedLeaveMap`].
pub(super) const PENDING_DELAYED_LEAVE_TTL: Duration =
    Duration::from_millis(2 * DELAYED_LEAVE_DELAY_MS);
const MAX_PENDING_DELAYED_LEAVES_PER_KEY: usize = 8;
const MAX_PENDING_DELAYED_LEAVE_KEYS: usize = 64;

/// Wire protocol version negotiated with the homeserver for MSC4140 delayed events.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DelayedEventProtocol {
    /// Latest MSC4140 endpoints (`send_delayed_event` + `POST .../delayed_events/{id}/{action}`).
    V2,
    /// Earlier MSC4140 endpoints implemented by Synapse (`delayed_state_event` +
    /// `POST .../delayed_events/{id}` with `{"action": ...}`).
    V1,
}

/// An armed server-side delayed leave event and the wire protocol used to manage it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ScheduledDelayedLeave {
    pub(super) delay_id: String,
    pub(super) protocol: DelayedEventProtocol,
}

/// An uncancelled delayed leave retained in memory after an offline or failed
/// leave so a rapid rejoin cancels it before publishing fresh membership.
#[derive(Debug, Clone)]
pub(super) struct PendingDelayedLeave {
    pub(super) scheduled: ScheduledDelayedLeave,
    pub(super) recorded_at: std::time::Instant,
}

/// Shared ledger of uncancelled delayed leaves keyed by `(client_id, room_id, state_key)`.
pub(super) type PendingDelayedLeaveMap =
    Arc<RwLock<HashMap<(String, String, String), Vec<PendingDelayedLeave>>>>;

pub(super) fn new_pending_delayed_leave_map() -> PendingDelayedLeaveMap {
    Arc::new(RwLock::new(HashMap::new()))
}

fn prune_pending_delayed_leaves(
    map: &mut HashMap<(String, String, String), Vec<PendingDelayedLeave>>,
    now: std::time::Instant,
) {
    map.retain(|_, entries| {
        entries.retain(|entry| {
            now.saturating_duration_since(entry.recorded_at) <= PENDING_DELAYED_LEAVE_TTL
        });
        !entries.is_empty()
    });
}

pub(super) fn record_pending_delayed_leave(
    ledger: &PendingDelayedLeaveMap,
    client_id: &str,
    room_id: &str,
    state_key: &str,
    scheduled: ScheduledDelayedLeave,
) {
    let now = std::time::Instant::now();
    let mut map = ledger.write();
    prune_pending_delayed_leaves(&mut map, now);

    let key = (
        client_id.to_owned(),
        room_id.to_owned(),
        state_key.to_owned(),
    );
    if !map.contains_key(&key)
        && map.len() >= MAX_PENDING_DELAYED_LEAVE_KEYS
        && let Some(oldest_key) = map
            .iter()
            .filter_map(|(k, entries)| {
                entries
                    .iter()
                    .map(|e| e.recorded_at)
                    .min()
                    .map(|ts| (k.clone(), ts))
            })
            .min_by_key(|(_, ts)| *ts)
            .map(|(k, _)| k)
    {
        map.remove(&oldest_key);
    }

    let entries = map.entry(key).or_default();
    if let Some(existing) = entries
        .iter_mut()
        .find(|entry| entry.scheduled == scheduled)
    {
        existing.recorded_at = now;
        return;
    }
    if entries.len() >= MAX_PENDING_DELAYED_LEAVES_PER_KEY {
        entries.remove(0);
    }
    entries.push(PendingDelayedLeave {
        scheduled,
        recorded_at: now,
    });
}

pub(super) fn take_pending_delayed_leaves(
    ledger: &PendingDelayedLeaveMap,
    client_id: &str,
    room_id: &str,
    state_key: &str,
) -> Vec<ScheduledDelayedLeave> {
    let now = std::time::Instant::now();
    let mut map = ledger.write();
    prune_pending_delayed_leaves(&mut map, now);
    map.remove(&(
        client_id.to_owned(),
        room_id.to_owned(),
        state_key.to_owned(),
    ))
    .unwrap_or_default()
    .into_iter()
    .map(|entry| entry.scheduled)
    .collect()
}

pub(super) fn clear_client_pending_delayed_leaves(
    ledger: &PendingDelayedLeaveMap,
    client_id: &str,
) {
    ledger.write().retain(|(cid, _, _), _| cid != client_id);
}

/// Best-effort cancellation of any previously uncancelled delayed leaves for
/// `(client_id, room_id, state_key)` prior to writing new membership on rejoin.
pub(super) async fn cancel_pending_delayed_leaves(
    ledger: &PendingDelayedLeaveMap,
    client: &MatrixClient,
    client_id: &str,
    room_id: &str,
    state_key: &str,
) {
    let pending = take_pending_delayed_leaves(ledger, client_id, room_id, state_key);
    if pending.is_empty() {
        return;
    }
    tracing::info!(
        client_id,
        room_id,
        count = pending.len(),
        "cancelling orphaned delayed leaves before joining voice"
    );
    for scheduled in pending {
        match update_delayed_event(client, &scheduled, UpdateAction::Cancel).await {
            Ok(()) | Err(DelayedEventError::MissingDelay { .. }) => {}
            Err(error) => {
                tracing::warn!(
                    client_id,
                    room_id,
                    delay_id = %scheduled.delay_id,
                    %error,
                    "best-effort cancellation of orphaned delayed leave failed before rejoin"
                );
            }
        }
    }
}

/// Immutable MatrixRTC membership attributes for one joined voice session.
///
/// Deliberately omits local `created_ts`: initial join events leave `created_ts`
/// unset so the homeserver's `origin_server_ts` defines session creation time,
/// and renewals preserve only the server-assigned timestamp observed via sync /
/// room state.
#[derive(Debug, Clone)]
pub(super) struct MembershipParams {
    pub(super) room_id: String,
    pub(super) state_key: String,
    pub(super) focus_url: String,
    pub(super) livekit_alias: String,
    pub(super) focus_selection: String,
    pub(super) device_id: String,
    pub(super) membership_id: String,
    pub(super) call_intent: tungstn_ipc_types::RtcCallIntent,
}

/// Server-assigned timestamps observed for this session's `call.member` state.
#[derive(Debug, Default, Clone)]
pub(super) struct MembershipServerTimestamps {
    /// Server `origin_server_ts` of our initial `call.member` event (`t0`).
    pub(super) initial_origin_server_ts: Option<u64>,
    /// Most recent server `origin_server_ts` observed for our active membership
    /// in this session.
    pub(super) latest_origin_server_ts: Option<u64>,
}

impl MembershipServerTimestamps {
    pub(super) fn record_observed(&mut self, origin_server_ts: u64) {
        self.initial_origin_server_ts
            .get_or_insert(origin_server_ts);
        self.latest_origin_server_ts = Some(
            self.latest_origin_server_ts
                .map_or(origin_server_ts, |previous| previous.max(origin_server_ts)),
        );
    }
}

/// Typed `RequestConfig` for MSC4140 delayed-event requests.
///
/// Uses `force_auth()` (required by Ruma's delayed-event management endpoints
/// and preserves OIDC/MAS 401 token refresh), disables automatic retries so the
/// watchdog controls backoff, and bounds socket stalls to 5 seconds.
pub(super) fn watchdog_request_config() -> RequestConfig {
    RequestConfig::new()
        .timeout(WATCHDOG_HTTP_TIMEOUT)
        .disable_retry()
        .force_auth()
}

/// Typed `RequestConfig` for bounded leave and heartbeat state writes so
/// offline or hung sockets cannot stall teardown or `join_gate`.
pub(super) fn bounded_leave_request_config() -> RequestConfig {
    RequestConfig::new()
        .timeout(WATCHDOG_HTTP_TIMEOUT)
        .disable_retry()
}

/// Probe whether the homeserver advertises MSC4140 delayed event support.
///
/// Degrades cleanly to `false` on any `/versions` error or timeout without
/// blocking join. Never sends delayed-event requests unless advertised.
pub(super) async fn supports_msc4140(client: &MatrixClient) -> bool {
    let versions =
        match tokio::time::timeout(WATCHDOG_HTTP_TIMEOUT, client.supported_versions()).await {
            Ok(Ok(versions)) => versions,
            Ok(Err(error)) => {
                tracing::debug!(
                    %error,
                    "failed to query homeserver versions for MSC4140; running without watchdog"
                );
                return false;
            }
            Err(_) => {
                tracing::debug!(
                    "timed out querying homeserver versions for MSC4140; running without watchdog"
                );
                return false;
            }
        };
    supports_msc4140_from_versions(&versions)
}

fn supports_msc4140_from_versions(versions: &SupportedVersions) -> bool {
    // Ruma 0.21 defines `MatrixVersion` up through `V1_19`; delayed events are
    // gated on `org.matrix.msc4140` (and accept a future `.stable` flag too).
    versions.features.contains(&FeatureFlag::Msc4140)
        || versions
            .features
            .contains(&FeatureFlag::from("org.matrix.msc4140.stable"))
}

/// Deserialize a `RawAnySyncOrStrippedState` as JSON.
pub(super) fn state_to_json(raw: &RawAnySyncOrStrippedState) -> Option<serde_json::Value> {
    match raw {
        RawAnySyncOrStrippedState::Sync(r) => r.deserialize_as::<serde_json::Value>().ok(),
        RawAnySyncOrStrippedState::Stripped(r) => r.deserialize_as::<serde_json::Value>().ok(),
    }
}

pub(super) fn membership_state_key(user_id: &str, device_id: &str) -> String {
    format!("_{user_id}_{device_id}_m.call")
}

/// Returns `true` if a `call.member` state content JSON value represents a
/// non-empty active membership (not `{}` and not an MSC4143 empty tombstone
/// such as `{"leave_reason": "m.lost_connection"}`).
pub(super) fn is_non_empty_call_member_content(content: &serde_json::Value) -> bool {
    match serde_json::from_value::<CallMemberEventContent>(content.clone()) {
        Ok(parsed) => !parsed.memberships().is_empty(),
        Err(_) => content.as_object().is_some_and(|object| !object.is_empty()),
    }
}

/// Clear this device's non-empty MatrixRTC membership from every joined room.
///
/// Callers must serialize this sweep with joins: unlike the old join-local
/// recovery pass, there is intentionally no target-room exclusion.
pub(super) async fn clear_stale_memberships(client: &MatrixClient, state_key: &str) -> bool {
    const STALE_MEMBERSHIP_CONCURRENCY: usize = 4;
    let rooms = client.joined_rooms();
    let rooms_scanned = rooms.len();
    let results = stream::iter(rooms)
        .map(|room| async move {
            let Ok(states) = room
                .get_state_events(StateEventType::from(CALL_MEMBER_EVENT_TYPE))
                .await
            else {
                return None;
            };

            let has_ours = states.iter().filter_map(state_to_json).any(|v| {
                v.get("state_key")
                    .and_then(|k| k.as_str())
                    .is_some_and(|k| k == state_key)
                    && v.get("content")
                        .is_some_and(is_non_empty_call_member_content)
            });

            if !has_ours {
                return Some(false);
            }

            room.send_state_event_raw(
                CALL_MEMBER_EVENT_TYPE,
                state_key,
                serde_json::Value::Object(Default::default()),
            )
            .await
            .is_ok()
            .then_some(true)
        })
        .buffer_unordered(STALE_MEMBERSHIP_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    let memberships_cleared = results
        .iter()
        .filter(|cleared| matches!(cleared, Some(true)))
        .count();
    let failures = results.iter().filter(|cleared| cleared.is_none()).count();
    tracing::info!(
        rooms_scanned,
        memberships_cleared,
        failures,
        "voice maintenance stale membership sweep summary"
    );
    failures == 0
}

fn call_intent_str(call_intent: tungstn_ipc_types::RtcCallIntent) -> &'static str {
    match call_intent {
        tungstn_ipc_types::RtcCallIntent::Audio => "audio",
        tungstn_ipc_types::RtcCallIntent::Video => "video",
    }
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn membership_content_with_ts(
    params: &MembershipParams,
    created_ts: Option<u64>,
    expires: u64,
) -> serde_json::Value {
    let mut content = json!({
        "application": "m.call",
        "m.call.intent": call_intent_str(params.call_intent),
        "call_id": "",
        "device_id": params.device_id,
        "membershipID": params.membership_id,
        "expires": expires.min(MAX_SAFE_JS_UINT),
        "foci_preferred": [{
            "type": "livekit",
            "livekit_alias": params.livekit_alias,
            "livekit_service_url": params.focus_url
        }],
        "focus_active": {
            "focus_selection": params.focus_selection,
            "type": "livekit"
        },
        "scope": "m.room",
        "com.tungstn.soundboard": {
            "msc4577": true
        }
    });
    if let Some(ts) = created_ts
        && let Some(object) = content.as_object_mut()
    {
        object.insert("created_ts".to_owned(), json!(ts));
    }
    content
}

/// Build the initial join `org.matrix.msc3401.call.member` state content.
///
/// Omits `created_ts` so peers use the server-stamped `origin_server_ts`.
pub(super) fn membership_content_initial(
    params: &MembershipParams,
    lease_ms: u64,
) -> serde_json::Value {
    membership_content_with_ts(params, None, lease_ms)
}

/// Build a renewal or recovery `org.matrix.msc3401.call.member` state content.
///
/// Preserves server-assigned `initial_origin_server_ts` as `created_ts` when
/// known and advances `expires` by `elapsed_ms + lease_ms` so calls lasting
/// beyond 4 hours remain active while remaining immune to client clock skew.
/// When `initial_origin_server_ts` has not yet been observed from the server,
/// omits `created_ts` rather than fabricating one from local wall clock.
pub(super) fn membership_content_for_renewal(
    params: &MembershipParams,
    initial_origin_server_ts: Option<u64>,
    elapsed_ms: u64,
    lease_ms: u64,
) -> serde_json::Value {
    match initial_origin_server_ts {
        Some(t0) => {
            let expires = elapsed_ms.saturating_add(lease_ms);
            membership_content_with_ts(params, Some(t0), expires)
        }
        None => membership_content_with_ts(params, None, lease_ms),
    }
}

fn compute_session_elapsed_ms(
    join_instant: Instant,
    join_wall_ms: u64,
    timestamps: &MembershipServerTimestamps,
    current_wall_ms: u64,
) -> u64 {
    let monotonic_elapsed_ms = join_instant.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
    let server_elapsed_ms = match (
        timestamps.initial_origin_server_ts,
        timestamps.latest_origin_server_ts,
    ) {
        (Some(t0), Some(latest)) => latest.saturating_sub(t0),
        _ => 0,
    };
    // Constant client clock skew cancels out in `current_wall_ms - join_wall_ms`,
    // while advancing across OS suspend on Linux/macOS where monotonic `Instant`
    // pauses during sleep.
    let wall_elapsed_ms = current_wall_ms.saturating_sub(join_wall_ms);
    monotonic_elapsed_ms
        .max(server_elapsed_ms)
        .max(wall_elapsed_ms)
}

/// Write a pre-constructed MatrixRTC membership state event immediately.
pub(super) async fn write_membership(
    client: &MatrixClient,
    params: &MembershipParams,
    content: serde_json::Value,
    request_config: Option<RequestConfig>,
) -> Result<OwnedEventId> {
    let ruma_room_id =
        RoomId::parse(&params.room_id).context("invalid room_id for membership write")?;
    let room = client
        .get_room(&ruma_room_id)
        .context("room not found for membership write")?;
    let mut send = room.send_state_event_raw(CALL_MEMBER_EVENT_TYPE, &params.state_key, content);
    if let Some(config) = request_config {
        send = send.with_request_config(config);
    }
    let response = send.await.context("send membership state event")?;
    Ok(response.event_id)
}

/// Inspect the local room state store for our `state_key` and capture the
/// server-assigned `origin_server_ts` if a non-empty event belonging to this
/// session is present.
async fn refresh_server_timestamps_from_room_state(
    client: &MatrixClient,
    params: &MembershipParams,
    timestamps: &Arc<RwLock<MembershipServerTimestamps>>,
    known_event_ids: &Arc<RwLock<Vec<OwnedEventId>>>,
    pre_join_event_id: Option<&str>,
) {
    let Ok(ruma_room_id) = RoomId::parse(&params.room_id) else {
        return;
    };
    let Some(room) = client.get_room(&ruma_room_id) else {
        return;
    };
    let Ok(Some(raw)) = room
        .get_state_event(StateEventType::CallMember, &params.state_key)
        .await
    else {
        return;
    };
    let Some(value) = state_to_json(&raw) else {
        return;
    };
    record_observed_local_event_value(
        &value,
        &params.membership_id,
        timestamps,
        known_event_ids,
        pre_join_event_id,
    );
}

pub(super) fn record_observed_local_event_value(
    value: &serde_json::Value,
    expected_membership_id: &str,
    timestamps: &Arc<RwLock<MembershipServerTimestamps>>,
    known_event_ids: &Arc<RwLock<Vec<OwnedEventId>>>,
    pre_join_event_id: Option<&str>,
) {
    let Some(content) = value.get("content") else {
        return;
    };
    if !is_non_empty_call_member_content(content) {
        return;
    }
    let event_id = value.get("event_id").and_then(serde_json::Value::as_str);
    if let (Some(pre_id), Some(ev_id)) = (pre_join_event_id, event_id)
        && pre_id == ev_id
    {
        return;
    }
    let matches_known_id = event_id.is_some_and(|ev_id| {
        known_event_ids
            .read()
            .iter()
            .any(|known| known.as_str() == ev_id)
    });
    let matches_membership_id = content
        .get("membershipID")
        .and_then(serde_json::Value::as_str)
        == Some(expected_membership_id);

    if !matches_known_id && !matches_membership_id {
        return;
    }
    if let Some(origin_ts) = value
        .get("origin_server_ts")
        .and_then(serde_json::Value::as_u64)
    {
        let mut guard = timestamps.write();
        if let Some(existing_created_ts) = content
            .get("created_ts")
            .and_then(serde_json::Value::as_u64)
        {
            guard
                .initial_origin_server_ts
                .get_or_insert(existing_created_ts);
        }
        guard.record_observed(origin_ts);
    }
}

// ── Typed MSC4140 Delayed Events & Strict Error Classification ───────────────

#[derive(Debug, thiserror::Error)]
pub(super) enum DelayedEventError {
    /// Server reported the delayed event is gone or already finalized:
    /// strictly typed `M_NOT_FOUND` or HTTP `409 Conflict`.
    #[error("delayed event missing or finalized: {detail}")]
    MissingDelay { detail: String },

    /// Homeserver does not support this delayed-event endpoint or permanently
    /// rejects it (`M_UNRECOGNIZED`, `M_FORBIDDEN`, `M_DELAY_TOO_LARGE`, HTTP 405).
    #[error("delayed events unsupported or forbidden: {detail}")]
    Unsupported { detail: String },

    /// Homeserver rate-limited the request (`M_LIMIT_EXCEEDED` / HTTP 429).
    #[error("delayed event request rate-limited (retry_after={retry_after:?}): {detail}")]
    RateLimited {
        retry_after: Option<Duration>,
        detail: String,
    },

    /// Transient network, timeout, proxy, or 5xx failure.
    #[error("transient delayed event error: {detail}")]
    Transient { detail: String },
}

fn retry_after_to_duration(retry_after: Option<&RetryAfter>) -> Option<Duration> {
    retry_after.and_then(|value| match value {
        RetryAfter::Delay(delay) => Some(*delay),
        RetryAfter::DateTime(ts) => ts.duration_since(SystemTime::now()).ok(),
    })
}

fn classify_http_error(error: &matrix_sdk::HttpError, is_schedule: bool) -> DelayedEventError {
    if let Some(client_err) = error.as_client_api_error() {
        let detail = client_err.to_string();
        return match client_err.error_kind() {
            Some(ErrorKind::NotFound) if !is_schedule => DelayedEventError::MissingDelay { detail },
            Some(ErrorKind::Unrecognized | ErrorKind::Forbidden | ErrorKind::DelayTooLarge) => {
                DelayedEventError::Unsupported { detail }
            }
            Some(ErrorKind::LimitExceeded(data)) => DelayedEventError::RateLimited {
                retry_after: retry_after_to_duration(data.retry_after.as_ref()),
                detail,
            },
            _ => match client_err.status_code {
                StatusCode::CONFLICT if !is_schedule => DelayedEventError::MissingDelay { detail },
                StatusCode::TOO_MANY_REQUESTS => DelayedEventError::RateLimited {
                    retry_after: None,
                    detail,
                },
                StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED => {
                    DelayedEventError::Unsupported { detail }
                }
                // Raw HTTP 404 (without typed `M_NOT_FOUND`, e.g. proxy HTML 404)
                // is NEVER classified as `MissingDelay`.
                _ => DelayedEventError::Transient { detail },
            },
        };
    }

    if is_schedule
        && let matrix_sdk::HttpError::Api(api_error) = error
        && matches!(
            api_error.as_ref(),
            FromHttpResponseError::Deserialization(_)
        )
    {
        // E.g. a server ignored `?org.matrix.msc4140.delay=...` and returned
        // `{"event_id": ...}` without `delay_id`. Treat as unsupported so we
        // never loop wiping membership.
        return DelayedEventError::Unsupported {
            detail: error.to_string(),
        };
    }

    DelayedEventError::Transient {
        detail: error.to_string(),
    }
}

fn classify_sdk_error(error: &matrix_sdk::Error, is_schedule: bool) -> DelayedEventError {
    match error {
        matrix_sdk::Error::Http(http_error) => classify_http_error(http_error, is_schedule),
        matrix_sdk::Error::WrongRoomState(_) => DelayedEventError::Unsupported {
            detail: error.to_string(),
        },
        _ => DelayedEventError::Transient {
            detail: error.to_string(),
        },
    }
}

fn should_fallback_v2_to_v1(error: &matrix_sdk::Error) -> bool {
    let Some(client_err) = error.as_client_api_error() else {
        return false;
    };
    matches!(client_err.error_kind(), Some(ErrorKind::Unrecognized))
        || matches!(
            client_err.status_code,
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
        )
}

async fn schedule_delayed_leave_v2(
    client: &MatrixClient,
    ruma_room_id: &RoomId,
    state_key: &str,
) -> std::result::Result<ScheduledDelayedLeave, matrix_sdk::Error> {
    let room = client
        .get_room(ruma_room_id)
        .ok_or_else(|| matrix_sdk::Error::InsufficientData)?;
    let response = room
        .send_state_event_raw(
            CALL_MEMBER_EVENT_TYPE,
            state_key,
            serde_json::Value::Object(Default::default()),
        )
        .into_delayed(Duration::from_millis(DELAYED_LEAVE_DELAY_MS))
        .with_request_config(watchdog_request_config())
        .await?;
    Ok(ScheduledDelayedLeave {
        delay_id: response.delay_id,
        protocol: DelayedEventProtocol::V2,
    })
}

async fn schedule_delayed_leave_v1(
    client: &MatrixClient,
    ruma_room_id: &RoomId,
    state_key: &str,
) -> std::result::Result<ScheduledDelayedLeave, DelayedEventError> {
    let empty_body = Raw::new(&serde_json::Value::Object(Default::default()))
        .map_err(|error| DelayedEventError::Transient {
            detail: error.to_string(),
        })?
        .cast_unchecked();
    let request = delayed_state_event::msc4140::Request::new_raw(
        ruma_room_id.to_owned(),
        state_key.to_owned(),
        StateEventType::from(CALL_MEMBER_EVENT_TYPE),
        DelayParameters::Timeout {
            timeout: Duration::from_millis(DELAYED_LEAVE_DELAY_MS),
        },
        empty_body,
    );
    let response = client
        .send(request)
        .with_request_config(watchdog_request_config())
        .await
        .map_err(|error| classify_http_error(&error, true))?;
    Ok(ScheduledDelayedLeave {
        delay_id: response.delay_id,
        protocol: DelayedEventProtocol::V1,
    })
}

/// Schedule a delayed empty-state leave event via typed `matrix-sdk` / Ruma
/// requests.
///
/// Prefers MSC4140 v2 (`send_delayed_event`) and falls back once to v1
/// (`delayed_state_event`) on `M_UNRECOGNIZED` / `404` / `405`. Remember the
/// returned [`DelayedEventProtocol`] so subsequent `restart` / `send` / `cancel`
/// calls use the matching endpoint.
pub(super) async fn schedule_delayed_leave(
    client: &MatrixClient,
    room_id: &str,
    state_key: &str,
    preferred_protocol: Option<DelayedEventProtocol>,
) -> std::result::Result<ScheduledDelayedLeave, DelayedEventError> {
    let ruma_room_id = RoomId::parse(room_id).map_err(|error| DelayedEventError::Transient {
        detail: format!("invalid room_id for delayed leave: {error}"),
    })?;

    if preferred_protocol == Some(DelayedEventProtocol::V1) {
        return schedule_delayed_leave_v1(client, &ruma_room_id, state_key).await;
    }

    match schedule_delayed_leave_v2(client, &ruma_room_id, state_key).await {
        Ok(scheduled) => Ok(scheduled),
        Err(error) if should_fallback_v2_to_v1(&error) => {
            tracing::debug!(
                room_id,
                %error,
                "MSC4140 v2 delayed_event unavailable; falling back to v1 delayed_state_event"
            );
            schedule_delayed_leave_v1(client, &ruma_room_id, state_key).await
        }
        Err(error) => Err(classify_sdk_error(&error, true)),
    }
}

/// Send a typed MSC4140 delayed event management action (`Restart`, `Send`, or `Cancel`).
pub(super) async fn update_delayed_event(
    client: &MatrixClient,
    scheduled: &ScheduledDelayedLeave,
    action: UpdateAction,
) -> std::result::Result<(), DelayedEventError> {
    match scheduled.protocol {
        DelayedEventProtocol::V2 => client
            .update_delayed_event(
                scheduled.delay_id.clone(),
                action,
                Some(watchdog_request_config()),
            )
            .await
            .map(|_| ())
            .map_err(|error| classify_sdk_error(&error, false)),
        DelayedEventProtocol::V1 => client
            .send(update_delayed_event::msc4140_v1::Request::new(
                scheduled.delay_id.clone(),
                action,
            ))
            .with_request_config(watchdog_request_config())
            .await
            .map(|_| ())
            .map_err(|error| classify_http_error(&error, false)),
    }
}

// ── Cooperative Watchdog & Membership Heartbeat Loop ──────────────────────────

#[derive(Debug, Clone, Copy)]
struct HeartbeatIntervals {
    watchdog: Duration,
    watchdog_retry: Duration,
    reschedule_backoffs: [Duration; 4],
    renewal: Duration,
    renewal_retry: Duration,
    fallback_renewal: Duration,
    fallback_renewal_retry: Duration,
    rate_limit_min: Duration,
    rate_limit_max: Duration,
    rate_limit_max_jitter_ms: u64,
    self_heal_cooldown: Duration,
    wall_check_interval: Duration,
    duplicate_write_guard: Duration,
}

const DEFAULT_HEARTBEAT_INTERVALS: HeartbeatIntervals = HeartbeatIntervals {
    watchdog: WATCHDOG_HEARTBEAT_INTERVAL,
    watchdog_retry: WATCHDOG_RETRY_INTERVAL,
    reschedule_backoffs: WATCHDOG_RESCHEDULE_BACKOFFS,
    renewal: MEMBERSHIP_RENEWAL_INTERVAL,
    renewal_retry: MEMBERSHIP_RENEWAL_RETRY_INTERVAL,
    fallback_renewal: FALLBACK_MEMBERSHIP_RENEWAL_INTERVAL,
    fallback_renewal_retry: FALLBACK_MEMBERSHIP_RENEWAL_RETRY_INTERVAL,
    rate_limit_min: RATE_LIMIT_MIN_DELAY,
    rate_limit_max: RATE_LIMIT_MAX_DELAY,
    rate_limit_max_jitter_ms: RATE_LIMIT_MAX_JITTER_MS,
    self_heal_cooldown: SELF_HEAL_COOLDOWN,
    wall_check_interval: MAX_WALL_CHECK_INTERVAL,
    duplicate_write_guard: DUPLICATE_WRITE_GUARD,
};

/// Initial watchdog mode determined during join before launching the heartbeat.
#[derive(Debug, Clone)]
pub(super) enum WatchdogInit {
    /// Server does not support MSC4140 (or permanently rejected it at join).
    Unsupported,
    /// Delayed leave was scheduled at `scheduled_at` before writing membership.
    Active {
        scheduled: ScheduledDelayedLeave,
        scheduled_at: Instant,
    },
    /// Server advertises MSC4140, but join-time scheduling failed transiently
    /// (5xx / timeout / 429) and should self-heal with capped backoff.
    NeedsReschedule { retry_after: Option<Duration> },
}

#[derive(Debug, Clone)]
enum WatchdogState {
    /// Watchdog disabled (unsupported at join, permanently rejected mid-call,
    /// or degraded by the `MissingDelay` circuit breaker). Uses fallback lease
    /// timings (`FALLBACK_MEMBERSHIP_EXPIRES_MS` / 5m renewal) on subsequent
    /// renewals so a later crash clears within 15 minutes.
    Unsupported,
    /// Server-side delayed leave is armed and restarted periodically.
    Active {
        scheduled: ScheduledDelayedLeave,
        next_tick: Instant,
    },
    /// MSC4140 is supported, but no delayed leave is currently armed due to a
    /// transient scheduling error; retries with capped backoff.
    NeedsReschedule {
        retry_at: Instant,
        backoff_step: usize,
        preferred_protocol: Option<DelayedEventProtocol>,
    },
}

/// Watches the native LiveKit media lifecycle for heartbeat liveness gating.
pub(super) enum MediaLifecycleWatcher {
    Snapshot(tokio::sync::watch::Receiver<MediaSessionSnapshot>),
    #[cfg(test)]
    Lifecycle(tokio::sync::watch::Receiver<MediaSessionLifecycle>),
}

impl MediaLifecycleWatcher {
    fn current(&self) -> MediaSessionLifecycle {
        match self {
            Self::Snapshot(rx) => rx.borrow().lifecycle(),
            #[cfg(test)]
            Self::Lifecycle(rx) => *rx.borrow(),
        }
    }

    async fn changed(
        &mut self,
    ) -> std::result::Result<MediaSessionLifecycle, tokio::sync::watch::error::RecvError> {
        match self {
            Self::Snapshot(rx) => {
                rx.changed().await?;
                Ok(rx.borrow_and_update().lifecycle())
            }
            #[cfg(test)]
            Self::Lifecycle(rx) => {
                rx.changed().await?;
                Ok(*rx.borrow_and_update())
            }
        }
    }
}

/// All inputs required to run one session's cooperative membership heartbeat.
pub(super) struct MembershipHeartbeatContext {
    pub(super) client: MatrixClient,
    pub(super) params: MembershipParams,
    pub(super) delayed_leave_id: Arc<RwLock<Option<ScheduledDelayedLeave>>>,
    pub(super) initial_watchdog: WatchdogInit,
    pub(super) join_instant: Instant,
    pub(super) join_wall_ms: u64,
    pub(super) timestamps: Arc<RwLock<MembershipServerTimestamps>>,
    pub(super) known_event_ids: Arc<RwLock<Vec<OwnedEventId>>>,
    pub(super) pre_join_event_id: Option<String>,
    pub(super) media_watcher: MediaLifecycleWatcher,
    pub(super) local_membership_cleared: Arc<Notify>,
    pub(super) cancel: CancellationToken,
}

fn compute_rate_limit_delay(
    retry_after: Option<Duration>,
    min_delay: Duration,
    max_delay: Duration,
    max_jitter_ms: u64,
    attempt_counter: u64,
) -> Duration {
    let base = retry_after.unwrap_or(min_delay).clamp(min_delay, max_delay);
    let jitter_ms = if max_jitter_ms == 0 {
        0
    } else {
        attempt_counter.wrapping_mul(197).wrapping_add(53) % max_jitter_ms
    };
    base.saturating_add(Duration::from_millis(jitter_ms))
}

struct HeartbeatState {
    intervals: HeartbeatIntervals,
    watchdog: WatchdogState,
    renewal_deadline: Instant,
    wall_check_deadline: Instant,
    last_membership_write_instant: Instant,
    last_membership_write_wall_ms: u64,
    consecutive_missing_delays: u8,
    consecutive_self_heals: u8,
    last_self_heal_at: Option<Instant>,
    rate_limit_attempts: u64,
    pending_missing_delay_recovery: Option<Option<DelayedEventProtocol>>,
    pending_renewal: bool,
    pending_self_heal: bool,
    watchdog_paused_until_joined: bool,
}

impl HeartbeatState {
    fn new(
        intervals: HeartbeatIntervals,
        init: WatchdogInit,
        join_instant: Instant,
        join_wall_ms: u64,
    ) -> Self {
        let now = Instant::now();
        let watchdog = match init {
            WatchdogInit::Unsupported => WatchdogState::Unsupported,
            WatchdogInit::Active {
                scheduled,
                scheduled_at,
            } => WatchdogState::Active {
                scheduled,
                next_tick: scheduled_at + intervals.watchdog,
            },
            WatchdogInit::NeedsReschedule { retry_after } => {
                let delay = match retry_after {
                    Some(ra) => compute_rate_limit_delay(
                        Some(ra),
                        intervals.rate_limit_min,
                        intervals.rate_limit_max,
                        intervals.rate_limit_max_jitter_ms,
                        1,
                    ),
                    None => intervals.reschedule_backoffs[0],
                };
                WatchdogState::NeedsReschedule {
                    retry_at: now + delay,
                    backoff_step: 1,
                    preferred_protocol: None,
                }
            }
        };

        let is_unsupported = matches!(watchdog, WatchdogState::Unsupported);
        let renewal_interval = if is_unsupported {
            intervals.fallback_renewal
        } else {
            intervals.renewal
        };
        let wall_check = renewal_interval.min(intervals.wall_check_interval);

        Self {
            intervals,
            watchdog,
            renewal_deadline: now + renewal_interval,
            wall_check_deadline: now + wall_check,
            last_membership_write_instant: join_instant,
            last_membership_write_wall_ms: join_wall_ms,
            consecutive_missing_delays: 0,
            consecutive_self_heals: 0,
            last_self_heal_at: None,
            rate_limit_attempts: 0,
            pending_missing_delay_recovery: None,
            pending_renewal: false,
            pending_self_heal: false,
            watchdog_paused_until_joined: false,
        }
    }

    fn current_lease_ms(&self) -> u64 {
        if matches!(self.watchdog, WatchdogState::Unsupported) {
            FALLBACK_MEMBERSHIP_EXPIRES_MS
        } else {
            MEMBERSHIP_EXPIRES_MS
        }
    }

    fn current_renewal_interval(&self) -> Duration {
        if matches!(self.watchdog, WatchdogState::Unsupported) {
            self.intervals.fallback_renewal
        } else {
            self.intervals.renewal
        }
    }

    fn current_renewal_retry_interval(&self) -> Duration {
        if matches!(self.watchdog, WatchdogState::Unsupported) {
            self.intervals.fallback_renewal_retry
        } else {
            self.intervals.renewal_retry
        }
    }

    fn current_wall_check_interval(&self) -> Duration {
        self.current_renewal_interval()
            .min(self.intervals.wall_check_interval)
    }

    fn next_rate_limit_delay(&mut self, retry_after: Option<Duration>) -> Duration {
        self.rate_limit_attempts = self.rate_limit_attempts.saturating_add(1);
        compute_rate_limit_delay(
            retry_after,
            self.intervals.rate_limit_min,
            self.intervals.rate_limit_max,
            self.intervals.rate_limit_max_jitter_ms,
            self.rate_limit_attempts,
        )
    }

    fn transition_to_unsupported(
        &mut self,
        delayed_leave_id: &Arc<RwLock<Option<ScheduledDelayedLeave>>>,
    ) {
        *delayed_leave_id.write() = None;
        self.watchdog = WatchdogState::Unsupported;
        self.pending_missing_delay_recovery = None;
        self.watchdog_paused_until_joined = false;
        let now = Instant::now();
        self.renewal_deadline = self
            .renewal_deadline
            .min(now + self.intervals.fallback_renewal);
        self.wall_check_deadline = now + self.current_wall_check_interval();
    }

    fn record_membership_write_success(&mut self) {
        let now = Instant::now();
        self.last_membership_write_instant = now;
        self.last_membership_write_wall_ms = now_ms();
        self.renewal_deadline = now + self.current_renewal_interval();
        self.wall_check_deadline = now + self.current_wall_check_interval();
        self.pending_renewal = false;
    }

    fn watchdog_deadline(&self, media: MediaSessionLifecycle) -> Option<Instant> {
        if self.watchdog_paused_until_joined {
            return None;
        }
        match (&self.watchdog, media) {
            (
                WatchdogState::Active { next_tick, .. },
                MediaSessionLifecycle::Joined | MediaSessionLifecycle::Reconnecting,
            ) => Some(*next_tick),
            (WatchdogState::NeedsReschedule { retry_at, .. }, MediaSessionLifecycle::Joined) => {
                Some(*retry_at)
            }
            _ => None,
        }
    }
}

async fn write_renewal_or_recovery_membership(
    ctx: &MembershipHeartbeatContext,
    lease_ms: u64,
) -> Result<OwnedEventId> {
    refresh_server_timestamps_from_room_state(
        &ctx.client,
        &ctx.params,
        &ctx.timestamps,
        &ctx.known_event_ids,
        ctx.pre_join_event_id.as_deref(),
    )
    .await;

    let (initial_origin_server_ts, elapsed_ms) = {
        let timestamps = ctx.timestamps.read();
        let elapsed =
            compute_session_elapsed_ms(ctx.join_instant, ctx.join_wall_ms, &timestamps, now_ms());
        (timestamps.initial_origin_server_ts, elapsed)
    };

    let content =
        membership_content_for_renewal(&ctx.params, initial_origin_server_ts, elapsed_ms, lease_ms);
    let event_id = write_membership(
        &ctx.client,
        &ctx.params,
        content,
        Some(bounded_leave_request_config()),
    )
    .await?;
    ctx.known_event_ids.write().push(event_id.clone());
    Ok(event_id)
}

async fn perform_missing_delay_recovery(
    ctx: &MembershipHeartbeatContext,
    state: &mut HeartbeatState,
    preferred_protocol: Option<DelayedEventProtocol>,
) {
    state.pending_missing_delay_recovery = None;

    // Reschedule delayed leave BEFORE writing membership so recovery is
    // crash-safe and cannot leave an unguarded membership behind.
    let scheduled_at = Instant::now();
    match schedule_delayed_leave(
        &ctx.client,
        &ctx.params.room_id,
        &ctx.params.state_key,
        preferred_protocol,
    )
    .await
    {
        Ok(new_scheduled) => {
            *ctx.delayed_leave_id.write() = Some(new_scheduled.clone());
            if ctx.cancel.is_cancelled() {
                return;
            }
            state.watchdog = WatchdogState::Active {
                scheduled: new_scheduled,
                next_tick: scheduled_at + state.intervals.watchdog,
            };
        }
        Err(DelayedEventError::Unsupported { detail }) => {
            tracing::warn!(
                room_id = %ctx.params.room_id,
                %detail,
                "MSC4140 rejected during recovery; disabling watchdog and using fallback lease"
            );
            state.transition_to_unsupported(&ctx.delayed_leave_id);
        }
        Err(DelayedEventError::RateLimited {
            retry_after,
            detail,
        }) => {
            tracing::warn!(
                room_id = %ctx.params.room_id,
                %detail,
                "delayed leave reschedule rate-limited during recovery"
            );
            let delay = state.next_rate_limit_delay(retry_after);
            state.watchdog = WatchdogState::NeedsReschedule {
                retry_at: Instant::now() + delay,
                backoff_step: 0,
                preferred_protocol,
            };
        }
        Err(error) => {
            tracing::warn!(
                room_id = %ctx.params.room_id,
                %error,
                "delayed leave reschedule failed transiently during recovery; backing off"
            );
            state.watchdog = WatchdogState::NeedsReschedule {
                retry_at: Instant::now() + state.intervals.reschedule_backoffs[0],
                backoff_step: 1,
                preferred_protocol,
            };
        }
    }

    if ctx.cancel.is_cancelled() {
        return;
    }

    let lease_ms = state.current_lease_ms();
    match write_renewal_or_recovery_membership(ctx, lease_ms).await {
        Ok(_) => {
            state.record_membership_write_success();
        }
        Err(error) => {
            tracing::warn!(
                room_id = %ctx.params.room_id,
                %error,
                "membership restoration write after missing delayed leave failed"
            );
            state.renewal_deadline = Instant::now() + state.intervals.watchdog_retry;
        }
    }
}

async fn handle_active_watchdog_tick(
    ctx: &MembershipHeartbeatContext,
    state: &mut HeartbeatState,
    scheduled: ScheduledDelayedLeave,
) {
    match update_delayed_event(&ctx.client, &scheduled, UpdateAction::Restart).await {
        Ok(()) => {
            state.consecutive_missing_delays = 0;
            state.consecutive_self_heals = 0;
            state.watchdog = WatchdogState::Active {
                scheduled,
                next_tick: Instant::now() + state.intervals.watchdog,
            };
        }
        Err(DelayedEventError::Unsupported { detail }) => {
            tracing::warn!(
                room_id = %ctx.params.room_id,
                delay_id = %scheduled.delay_id,
                %detail,
                "homeserver reported delayed events unsupported; disabling watchdog"
            );
            state.transition_to_unsupported(&ctx.delayed_leave_id);
        }
        Err(DelayedEventError::RateLimited {
            retry_after,
            detail,
        }) => {
            let delay = state.next_rate_limit_delay(retry_after);
            tracing::warn!(
                room_id = %ctx.params.room_id,
                delay_id = %scheduled.delay_id,
                retry_in_ms = delay.as_millis() as u64,
                %detail,
                "delayed leave restart rate-limited; backing off"
            );
            state.watchdog = WatchdogState::Active {
                scheduled,
                next_tick: Instant::now() + delay,
            };
        }
        Err(DelayedEventError::Transient { detail }) => {
            tracing::warn!(
                room_id = %ctx.params.room_id,
                delay_id = %scheduled.delay_id,
                %detail,
                "delayed leave restart failed transiently; retrying"
            );
            state.watchdog = WatchdogState::Active {
                scheduled,
                next_tick: Instant::now() + state.intervals.watchdog_retry,
            };
        }
        Err(DelayedEventError::MissingDelay { detail }) => {
            *ctx.delayed_leave_id.write() = None;
            if ctx.cancel.is_cancelled() {
                return;
            }
            if state.consecutive_missing_delays >= MAX_CONSECUTIVE_MISSING_DELAYS {
                tracing::warn!(
                    room_id = %ctx.params.room_id,
                    delay_id = %scheduled.delay_id,
                    recoveries = state.consecutive_missing_delays,
                    %detail,
                    "delayed leave MissingDelay circuit breaker tripped; disabling watchdog"
                );
                state.transition_to_unsupported(&ctx.delayed_leave_id);
                return;
            }
            if ctx.media_watcher.current() != MediaSessionLifecycle::Joined {
                tracing::info!(
                    room_id = %ctx.params.room_id,
                    delay_id = %scheduled.delay_id,
                    lifecycle = ?ctx.media_watcher.current(),
                    "delayed leave missing while media is not joined; deferring recovery until rejoined"
                );
                state.pending_missing_delay_recovery = Some(Some(scheduled.protocol));
                state.watchdog = WatchdogState::NeedsReschedule {
                    retry_at: Instant::now() + state.intervals.reschedule_backoffs[0],
                    backoff_step: 0,
                    preferred_protocol: Some(scheduled.protocol),
                };
                state.watchdog_paused_until_joined = true;
                return;
            }

            state.consecutive_missing_delays = state.consecutive_missing_delays.saturating_add(1);
            tracing::info!(
                room_id = %ctx.params.room_id,
                delay_id = %scheduled.delay_id,
                recovery_attempt = state.consecutive_missing_delays,
                %detail,
                "delayed leave missing or finalized; rescheduling watchdog and restoring membership"
            );
            perform_missing_delay_recovery(ctx, state, Some(scheduled.protocol)).await;
        }
    }
}

async fn handle_reschedule_tick(
    ctx: &MembershipHeartbeatContext,
    state: &mut HeartbeatState,
    backoff_step: usize,
    preferred_protocol: Option<DelayedEventProtocol>,
) {
    if ctx.media_watcher.current() != MediaSessionLifecycle::Joined {
        state.watchdog_paused_until_joined = true;
        return;
    }

    let scheduled_at = Instant::now();
    match schedule_delayed_leave(
        &ctx.client,
        &ctx.params.room_id,
        &ctx.params.state_key,
        preferred_protocol,
    )
    .await
    {
        Ok(scheduled) => {
            tracing::info!(
                room_id = %ctx.params.room_id,
                delay_id = %scheduled.delay_id,
                protocol = ?scheduled.protocol,
                "delayed leave watchdog armed after reschedule"
            );
            *ctx.delayed_leave_id.write() = Some(scheduled.clone());
            state.watchdog = WatchdogState::Active {
                scheduled,
                next_tick: scheduled_at + state.intervals.watchdog,
            };
        }
        Err(DelayedEventError::Unsupported { detail }) => {
            tracing::warn!(
                room_id = %ctx.params.room_id,
                %detail,
                "delayed leave reschedule permanently unsupported; switching to fallback lease"
            );
            state.transition_to_unsupported(&ctx.delayed_leave_id);
        }
        Err(DelayedEventError::RateLimited {
            retry_after,
            detail,
        }) => {
            let delay = state.next_rate_limit_delay(retry_after);
            tracing::warn!(
                room_id = %ctx.params.room_id,
                retry_in_ms = delay.as_millis() as u64,
                %detail,
                "delayed leave reschedule rate-limited"
            );
            let next_step = (backoff_step + 1).min(state.intervals.reschedule_backoffs.len() - 1);
            state.watchdog = WatchdogState::NeedsReschedule {
                retry_at: Instant::now() + delay,
                backoff_step: next_step,
                preferred_protocol,
            };
        }
        Err(error) => {
            let idx = backoff_step.min(state.intervals.reschedule_backoffs.len() - 1);
            let delay = state.intervals.reschedule_backoffs[idx];
            let next_step = (backoff_step + 1).min(state.intervals.reschedule_backoffs.len() - 1);
            tracing::warn!(
                room_id = %ctx.params.room_id,
                retry_in_secs = delay.as_secs(),
                %error,
                "delayed leave reschedule failed transiently; backing off"
            );
            state.watchdog = WatchdogState::NeedsReschedule {
                retry_at: Instant::now() + delay,
                backoff_step: next_step,
                preferred_protocol,
            };
        }
    }
}

async fn handle_watchdog_tick(ctx: &MembershipHeartbeatContext, state: &mut HeartbeatState) {
    match state.watchdog.clone() {
        WatchdogState::Unsupported => {}
        WatchdogState::Active { scheduled, .. } => {
            handle_active_watchdog_tick(ctx, state, scheduled).await;
        }
        WatchdogState::NeedsReschedule {
            backoff_step,
            preferred_protocol,
            ..
        } => {
            handle_reschedule_tick(ctx, state, backoff_step, preferred_protocol).await;
        }
    }
}

async fn handle_renewal_tick(ctx: &MembershipHeartbeatContext, state: &mut HeartbeatState) {
    let media = ctx.media_watcher.current();
    if media != MediaSessionLifecycle::Joined {
        if media == MediaSessionLifecycle::Reconnecting {
            state.pending_renewal = true;
        }
        state.renewal_deadline = Instant::now() + state.current_wall_check_interval();
        return;
    }

    let lease_ms = state.current_lease_ms();
    match write_renewal_or_recovery_membership(ctx, lease_ms).await {
        Ok(_) => {
            state.consecutive_self_heals = 0;
            state.record_membership_write_success();
        }
        Err(error) => {
            tracing::warn!(
                room_id = %ctx.params.room_id,
                %error,
                "membership lease renewal write failed"
            );
            state.renewal_deadline = Instant::now() + state.current_renewal_retry_interval();
        }
    }
}

async fn handle_renewal_or_wall_check(
    ctx: &MembershipHeartbeatContext,
    state: &mut HeartbeatState,
) {
    let now_inst = Instant::now();
    let renewal_interval = state.current_renewal_interval();
    state.wall_check_deadline = now_inst + state.current_wall_check_interval();

    let monotonic_due = now_inst >= state.renewal_deadline;
    let wall_elapsed_ms = now_ms().saturating_sub(state.last_membership_write_wall_ms);
    let renewal_interval_ms = renewal_interval.as_millis().min(u128::from(u64::MAX)) as u64;
    let wall_due = wall_elapsed_ms >= renewal_interval_ms;

    if !monotonic_due && !wall_due {
        return;
    }

    let duplicate_guard_ms = state
        .intervals
        .duplicate_write_guard
        .as_millis()
        .min(u128::from(u64::MAX)) as u64;
    let recently_written = state.last_membership_write_instant.elapsed()
        < state.intervals.duplicate_write_guard
        && wall_elapsed_ms < duplicate_guard_ms;
    if recently_written {
        return;
    }

    handle_renewal_tick(ctx, state).await;
}

async fn handle_self_heal(ctx: &MembershipHeartbeatContext, state: &mut HeartbeatState) {
    let media = ctx.media_watcher.current();
    if media != MediaSessionLifecycle::Joined {
        if media == MediaSessionLifecycle::Reconnecting {
            state.pending_self_heal = true;
        }
        return;
    }
    state.pending_self_heal = false;

    if state.consecutive_self_heals >= MAX_CONSECUTIVE_SELF_HEALS {
        tracing::warn!(
            room_id = %ctx.params.room_id,
            consecutive = state.consecutive_self_heals,
            "local membership self-heal cap reached; suppressing further automatic restoration"
        );
        return;
    }
    if state
        .last_self_heal_at
        .is_some_and(|last| last.elapsed() < state.intervals.self_heal_cooldown)
    {
        tracing::debug!(
            room_id = %ctx.params.room_id,
            "suppressing local membership self-heal during cooldown"
        );
        return;
    }

    state.last_self_heal_at = Some(Instant::now());
    state.consecutive_self_heals = state.consecutive_self_heals.saturating_add(1);
    tracing::info!(
        room_id = %ctx.params.room_id,
        attempt = state.consecutive_self_heals,
        "local call.member state cleared unexpectedly while joined; self-healing membership"
    );

    match state.watchdog.clone() {
        WatchdogState::Active { scheduled, .. } => {
            // Check whether our delayed leave is still armed before minting a
            // new one so we don't leak duplicate delayed events.
            match update_delayed_event(&ctx.client, &scheduled, UpdateAction::Restart).await {
                Ok(()) => {
                    state.consecutive_missing_delays = 0;
                    state.watchdog = WatchdogState::Active {
                        scheduled,
                        next_tick: Instant::now() + state.intervals.watchdog,
                    };
                    if ctx.cancel.is_cancelled() {
                        return;
                    }
                    let lease_ms = state.current_lease_ms();
                    if write_renewal_or_recovery_membership(ctx, lease_ms)
                        .await
                        .is_ok()
                    {
                        state.record_membership_write_success();
                    }
                }
                Err(DelayedEventError::MissingDelay { .. }) => {
                    *ctx.delayed_leave_id.write() = None;
                    if !ctx.cancel.is_cancelled() {
                        perform_missing_delay_recovery(ctx, state, Some(scheduled.protocol)).await;
                    }
                }
                Err(DelayedEventError::Unsupported { .. }) => {
                    state.transition_to_unsupported(&ctx.delayed_leave_id);
                    if !ctx.cancel.is_cancelled()
                        && write_renewal_or_recovery_membership(ctx, FALLBACK_MEMBERSHIP_EXPIRES_MS)
                            .await
                            .is_ok()
                    {
                        state.record_membership_write_success();
                    }
                }
                Err(_) => {
                    if !ctx.cancel.is_cancelled() {
                        let lease_ms = state.current_lease_ms();
                        if write_renewal_or_recovery_membership(ctx, lease_ms)
                            .await
                            .is_ok()
                        {
                            state.record_membership_write_success();
                        }
                    }
                }
            }
        }
        WatchdogState::NeedsReschedule {
            preferred_protocol, ..
        } => {
            perform_missing_delay_recovery(ctx, state, preferred_protocol).await;
        }
        WatchdogState::Unsupported => {
            if write_renewal_or_recovery_membership(ctx, FALLBACK_MEMBERSHIP_EXPIRES_MS)
                .await
                .is_ok()
            {
                state.record_membership_write_success();
            }
        }
    }
}

async fn handle_media_rejoined(ctx: &MembershipHeartbeatContext, state: &mut HeartbeatState) {
    state.watchdog_paused_until_joined = false;
    let wrote_membership_before = state.last_membership_write_instant;

    if let Some(preferred_protocol) = state.pending_missing_delay_recovery.take() {
        if state.consecutive_missing_delays < MAX_CONSECUTIVE_MISSING_DELAYS {
            state.consecutive_missing_delays = state.consecutive_missing_delays.saturating_add(1);
            perform_missing_delay_recovery(ctx, state, preferred_protocol).await;
        } else {
            state.transition_to_unsupported(&ctx.delayed_leave_id);
        }
    } else if state.pending_self_heal {
        handle_self_heal(ctx, state).await;
    } else {
        match &mut state.watchdog {
            WatchdogState::Active { next_tick, .. } => {
                // Immediately verify the watchdog after reconnecting.
                *next_tick = Instant::now();
            }
            WatchdogState::NeedsReschedule { retry_at, .. } => {
                *retry_at = Instant::now();
            }
            WatchdogState::Unsupported => {}
        }
    }

    if ctx.cancel.is_cancelled() {
        return;
    }

    let just_wrote = state.last_membership_write_instant != wrote_membership_before;
    if state.pending_renewal && !just_wrote {
        handle_renewal_tick(ctx, state).await;
    } else if just_wrote {
        state.pending_renewal = false;
    }
}

pub(super) async fn run_membership_heartbeat(ctx: MembershipHeartbeatContext) {
    run_membership_heartbeat_with_intervals(ctx, DEFAULT_HEARTBEAT_INTERVALS).await;
}

async fn run_membership_heartbeat_with_intervals(
    mut ctx: MembershipHeartbeatContext,
    intervals: HeartbeatIntervals,
) {
    let mut state = HeartbeatState::new(
        intervals,
        ctx.initial_watchdog.clone(),
        ctx.join_instant,
        ctx.join_wall_ms,
    );
    let mut prev_lifecycle = ctx.media_watcher.current();

    loop {
        if ctx.cancel.is_cancelled() {
            break;
        }

        let current_lifecycle = ctx.media_watcher.current();
        let watchdog_deadline = state.watchdog_deadline(current_lifecycle);
        let renewal_or_wall_deadline = state.renewal_deadline.min(state.wall_check_deadline);
        let cancel = ctx.cancel.clone();
        let cleared_notify = Arc::clone(&ctx.local_membership_cleared);

        tokio::select! {
            biased;

            () = cancel.cancelled() => {
                break;
            }
            () = async {
                if let Some(deadline) = watchdog_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            }, if watchdog_deadline.is_some() => {
                handle_watchdog_tick(&ctx, &mut state).await;
            }
            () = tokio::time::sleep_until(renewal_or_wall_deadline) => {
                handle_renewal_or_wall_check(&ctx, &mut state).await;
            }
            lifecycle_change = ctx.media_watcher.changed() => {
                match lifecycle_change {
                    Ok(new_lifecycle) => {
                        if new_lifecycle == MediaSessionLifecycle::Joined
                            && prev_lifecycle != MediaSessionLifecycle::Joined
                        {
                            handle_media_rejoined(&ctx, &mut state).await;
                        }
                        prev_lifecycle = new_lifecycle;
                    }
                    Err(_) => {
                        // Media actor snapshot channel closed; stop heartbeat cleanly.
                        break;
                    }
                }
            }
            () = cleared_notify.notified() => {
                handle_self_heal(&ctx, &mut state).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use std::time::Duration;

    use matrix_sdk::{
        ruma::{MilliSecondsSinceUnixEpoch, events::AnySyncStateEvent, room_id, serde::Raw},
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::JoinedRoomBuilder;
    use parking_lot::RwLock;
    use serde_json::json;
    use tokio::sync::{Notify, watch};
    use tokio::time::Instant;
    use tokio_util::sync::CancellationToken;
    use tungstn_media::MediaSessionLifecycle;
    use wiremock::{
        Mock, Request, ResponseTemplate,
        matchers::{body_json, body_partial_json, method, path_regex, query_param},
    };

    use super::{
        CALL_MEMBER_EVENT_TYPE, DELAYED_LEAVE_DELAY_MS, DelayedEventError, DelayedEventProtocol,
        FALLBACK_MEMBERSHIP_EXPIRES_MS, FALLBACK_MEMBERSHIP_RENEWAL_INTERVAL,
        FALLBACK_MEMBERSHIP_RENEWAL_RETRY_INTERVAL, HeartbeatIntervals, MEMBERSHIP_EXPIRES_MS,
        MEMBERSHIP_RENEWAL_INTERVAL, MEMBERSHIP_RENEWAL_RETRY_INTERVAL, MediaLifecycleWatcher,
        MembershipHeartbeatContext, MembershipParams, MembershipServerTimestamps,
        ScheduledDelayedLeave, UpdateAction, WATCHDOG_HEARTBEAT_INTERVAL, WATCHDOG_HTTP_TIMEOUT,
        WATCHDOG_RESCHEDULE_BACKOFFS, WATCHDOG_RETRY_INTERVAL, WatchdogInit,
        clear_stale_memberships, compute_rate_limit_delay, compute_session_elapsed_ms,
        is_non_empty_call_member_content, membership_content_for_renewal,
        membership_content_initial, membership_state_key, run_membership_heartbeat_with_intervals,
        schedule_delayed_leave, supports_msc4140, update_delayed_event,
    };
    use crate::voip::member_state::active_room_call_memberships_from_value;

    fn sample_params(call_intent: tungstn_ipc_types::RtcCallIntent) -> MembershipParams {
        MembershipParams {
            room_id: "!room:example.org".into(),
            state_key: membership_state_key("@alice:example.org", "DEVICE"),
            focus_url: "https://livekit.example.org".into(),
            livekit_alias: "!room:example.org".into(),
            focus_selection: "multi_sfu".into(),
            device_id: "DEVICE".into(),
            membership_id: "membership-1".into(),
            call_intent,
        }
    }

    fn fast_intervals(watchdog_ms: u64, renewal_ms: u64) -> HeartbeatIntervals {
        HeartbeatIntervals {
            watchdog: Duration::from_millis(watchdog_ms),
            watchdog_retry: Duration::from_millis(20),
            reschedule_backoffs: [
                Duration::from_millis(25),
                Duration::from_millis(50),
                Duration::from_millis(100),
                Duration::from_millis(200),
            ],
            renewal: Duration::from_millis(renewal_ms),
            renewal_retry: Duration::from_millis(40),
            fallback_renewal: Duration::from_millis(renewal_ms),
            fallback_renewal_retry: Duration::from_millis(40),
            rate_limit_min: Duration::from_millis(20),
            rate_limit_max: Duration::from_millis(500),
            rate_limit_max_jitter_ms: 0,
            self_heal_cooldown: Duration::from_millis(80),
            wall_check_interval: Duration::from_secs(60),
            duplicate_write_guard: Duration::ZERO,
        }
    }

    #[test]
    fn reconciled_lease_and_watchdog_constants_match_spec() {
        assert_eq!(DELAYED_LEAVE_DELAY_MS, 30_000);
        assert_eq!(WATCHDOG_HEARTBEAT_INTERVAL, Duration::from_secs(10));
        assert_eq!(WATCHDOG_RETRY_INTERVAL, Duration::from_secs(5));
        assert_eq!(WATCHDOG_HTTP_TIMEOUT, Duration::from_secs(5));
        assert_eq!(
            WATCHDOG_RESCHEDULE_BACKOFFS,
            [
                Duration::from_secs(10),
                Duration::from_secs(20),
                Duration::from_secs(60),
                Duration::from_secs(5 * 60),
            ]
        );
        assert_eq!(MEMBERSHIP_EXPIRES_MS, 4 * 60 * 60 * 1_000);
        assert_eq!(MEMBERSHIP_RENEWAL_INTERVAL, Duration::from_secs(60 * 60));
        assert_eq!(
            MEMBERSHIP_RENEWAL_RETRY_INTERVAL,
            Duration::from_secs(5 * 60)
        );
        assert_eq!(FALLBACK_MEMBERSHIP_EXPIRES_MS, 15 * 60 * 1_000);
        assert_eq!(
            FALLBACK_MEMBERSHIP_RENEWAL_INTERVAL,
            Duration::from_secs(5 * 60)
        );
        assert_eq!(
            FALLBACK_MEMBERSHIP_RENEWAL_RETRY_INTERVAL,
            Duration::from_secs(2 * 60)
        );
    }

    #[test]
    fn initial_join_omits_created_ts_and_declares_intent_and_lease() {
        let audio = membership_content_initial(
            &sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            MEMBERSHIP_EXPIRES_MS,
        );
        assert!(
            audio.get("created_ts").is_none(),
            "initial join MUST omit created_ts"
        );
        assert_eq!(audio["m.call.intent"], "audio");
        assert_eq!(audio["focus_active"]["focus_selection"], "multi_sfu");
        assert_eq!(
            audio["foci_preferred"][0]["livekit_alias"],
            "!room:example.org"
        );
        assert_eq!(audio["com.tungstn.soundboard"]["msc4577"], true);
        assert_eq!(audio["expires"], MEMBERSHIP_EXPIRES_MS);

        let fallback = membership_content_initial(
            &sample_params(tungstn_ipc_types::RtcCallIntent::Video),
            FALLBACK_MEMBERSHIP_EXPIRES_MS,
        );
        assert!(fallback.get("created_ts").is_none());
        assert_eq!(fallback["m.call.intent"], "video");
        assert_eq!(fallback["expires"], FALLBACK_MEMBERSHIP_EXPIRES_MS);
    }

    #[test]
    fn renewal_preserves_server_origin_ts_past_four_hours_and_resists_clock_skew() {
        let now: u64 = MilliSecondsSinceUnixEpoch::now().0.into();
        let five_hours_ms = 5 * 60 * 60 * 1_000_u64;
        // Server-assigned join timestamp 5 hours ago.
        let server_t0 = now.saturating_sub(five_hours_ms);
        let params = sample_params(tungstn_ipc_types::RtcCallIntent::Audio);

        // Even if the local clock were skewed +3 hours, elapsed time computed
        // from monotonic/server delta is 5 hours and `created_ts` stays `server_t0`.
        let mut timestamps = MembershipServerTimestamps::default();
        timestamps.record_observed(server_t0);
        timestamps.record_observed(now);
        let elapsed_ms = compute_session_elapsed_ms(
            Instant::now(),
            now.saturating_add(3 * 60 * 60 * 1_000),
            &timestamps,
            now.saturating_add(3 * 60 * 60 * 1_000),
        );
        assert_eq!(elapsed_ms, five_hours_ms);

        let renewed = membership_content_for_renewal(
            &params,
            timestamps.initial_origin_server_ts,
            elapsed_ms,
            MEMBERSHIP_EXPIRES_MS,
        );
        assert_eq!(renewed["created_ts"], server_t0);
        assert_eq!(renewed["expires"], five_hours_ms + MEMBERSHIP_EXPIRES_MS);

        let event = json!({
            "sender": "@alice:example.org",
            "state_key": params.state_key,
            "origin_server_ts": now,
            "content": renewed,
        });
        let memberships = active_room_call_memberships_from_value(event);
        assert_eq!(memberships.len(), 1);
        assert_eq!(memberships[0].created_ts, Some(server_t0));
        assert_eq!(memberships[0].origin_server_ts, now);

        // When server `t0` is still unknown, renewal omits `created_ts` rather
        // than fabricating one from local wall clock.
        let without_t0 =
            membership_content_for_renewal(&params, None, five_hours_ms, MEMBERSHIP_EXPIRES_MS);
        assert!(without_t0.get("created_ts").is_none());
        assert_eq!(without_t0["expires"], MEMBERSHIP_EXPIRES_MS);
    }

    #[test]
    fn rate_limit_delay_clamps_and_applies_small_jitter() {
        let min = Duration::from_secs(5);
        let max = Duration::from_secs(60);
        let too_short = compute_rate_limit_delay(Some(Duration::from_secs(1)), min, max, 500, 1);
        assert!(too_short >= min && too_short < min + Duration::from_millis(500));

        let too_long = compute_rate_limit_delay(Some(Duration::from_secs(300)), min, max, 500, 2);
        assert!(too_long >= max && too_long < max + Duration::from_millis(500));

        let in_range = compute_rate_limit_delay(Some(Duration::from_secs(12)), min, max, 0, 3);
        assert_eq!(in_range, Duration::from_secs(12));
    }

    #[test]
    fn membership_state_key_matches_matrix_rtc_device_scope() {
        assert_eq!(
            membership_state_key("@alice:example.org", "DEVICE"),
            "_@alice:example.org_DEVICE_m.call"
        );
    }

    #[test]
    fn empty_and_msc4143_lost_connection_tombstones_are_classified_as_empty() {
        assert!(!is_non_empty_call_member_content(&json!({})));
        assert!(!is_non_empty_call_member_content(&json!({
            "leave_reason": "m.lost_connection"
        })));
        assert!(!is_non_empty_call_member_content(&json!({
            "memberships": []
        })));
        let active = membership_content_initial(
            &sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            MEMBERSHIP_EXPIRES_MS,
        );
        assert!(is_non_empty_call_member_content(&active));
    }

    #[tokio::test]
    async fn clear_stale_memberships_ignores_msc4143_lost_connection_tombstones() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let state_key = membership_state_key("@alice:example.org", "DEVICE");

        let tombstone_room_id = room_id!("!tombstone:example.org");
        let tombstone_event: Raw<AnySyncStateEvent> = Raw::new(&json!({
            "type": CALL_MEMBER_EVENT_TYPE,
            "state_key": state_key,
            "event_id": "$tombstone:example.org",
            "origin_server_ts": super::now_ms(),
            "sender": "@alice:example.org",
            "content": { "leave_reason": "m.lost_connection" }
        }))
        .expect("serialize tombstone")
        .cast_unchecked();
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(tombstone_room_id).add_state_event(tombstone_event),
            )
            .await;

        let active_room_id = room_id!("!active:example.org");
        let active_content = membership_content_initial(
            &sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            MEMBERSHIP_EXPIRES_MS,
        );
        let active_event: Raw<AnySyncStateEvent> = Raw::new(&json!({
            "type": CALL_MEMBER_EVENT_TYPE,
            "state_key": state_key,
            "event_id": "$active:example.org",
            "origin_server_ts": super::now_ms(),
            "sender": "@alice:example.org",
            "content": active_content,
        }))
        .expect("serialize active call.member")
        .cast_unchecked();
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(active_room_id).add_state_event(active_event),
            )
            .await;

        // Only `!active:example.org` should receive a clearing PUT `{}`; the
        // tombstone room must receive 0 requests.
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/!active(?::|%3A)example\.org/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .and(body_json(json!({})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "event_id": "$cleared:example.org"
            })))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/!tombstone(?::|%3A)example\.org/state/.*",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "event_id": "$unexpected:example.org"
            })))
            .expect(0)
            .mount(&server)
            .await;

        assert!(clear_stale_memberships(&client, &state_key).await);
        server.verify().await;
    }

    #[tokio::test]
    async fn non_msc4140_server_gates_delayed_leave_and_uses_fallback_lease() {
        let server = MatrixMockServer::new().await;
        server.mock_versions().ok().expect(1).mount().await;
        let client = server.client_builder().no_server_versions().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;

        assert!(
            !supports_msc4140(&client).await,
            "server without org.matrix.msc4140 must not enable delayed events"
        );

        // Zero delayed-event requests (neither v2 nor v1) may be emitted.
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/.*",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "delay_id": "should-not-run"
            })))
            .expect(0)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/.*",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(0)
            .mount(&server)
            .await;

        let renewal_bodies = Arc::new(RwLock::new(Vec::<serde_json::Value>::new()));
        let renewal_bodies_clone = Arc::clone(&renewal_bodies);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .respond_with(move |req: &Request| {
                assert!(
                    !req.url
                        .query_pairs()
                        .any(|(k, _)| k == "org.matrix.msc4140.delay"),
                    "non-MSC4140 server must never receive org.matrix.msc4140.delay query param"
                );
                if let Ok(body) = serde_json::from_slice::<serde_json::Value>(&req.body) {
                    renewal_bodies_clone.write().push(body);
                }
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "event_id": "$renew:example.org" }))
            })
            .expect(1)
            .mount(&server)
            .await;

        let (_tx, rx) = watch::channel(MediaSessionLifecycle::Joined);
        let cancel = CancellationToken::new();
        let ctx = MembershipHeartbeatContext {
            client,
            params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            delayed_leave_id: Arc::new(RwLock::new(None)),
            initial_watchdog: WatchdogInit::Unsupported,
            join_instant: Instant::now(),
            join_wall_ms: super::now_ms(),
            timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: None,
            media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
            local_membership_cleared: Arc::new(Notify::new()),
            cancel: cancel.clone(),
        };

        let task = tokio::spawn(run_membership_heartbeat_with_intervals(
            ctx,
            fast_intervals(25, 80),
        ));
        tokio::time::sleep(Duration::from_millis(130)).await;
        cancel.cancel();
        task.await.expect("heartbeat exits cleanly");

        {
            let writes = renewal_bodies.read();
            assert_eq!(writes.len(), 1);
            assert_eq!(writes[0]["expires"], FALLBACK_MEMBERSHIP_EXPIRES_MS);
            assert!(writes[0].get("created_ts").is_none());
        }
        server.verify().await;
    }

    #[tokio::test]
    async fn msc4140_capability_v2_and_v1_fallback_with_30s_delay() {
        // 1. V2 primary path when org.matrix.msc4140 is advertised.
        let server_v2 = MatrixMockServer::new().await;
        server_v2
            .mock_versions()
            .with_feature("org.matrix.msc4140", true)
            .ok()
            .expect(1)
            .mount()
            .await;
        let client_v2 = server_v2
            .client_builder()
            .no_server_versions()
            .build()
            .await;
        server_v2
            .sync_room(
                &client_v2,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;
        assert!(supports_msc4140(&client_v2).await);

        let state_key = membership_state_key("@alice:example.org", "DEVICE WITH SPACE");
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/rooms/!room(?::|%3A)example\.org/delayed_event/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .and(body_partial_json(json!({
                "delay_ms": DELAYED_LEAVE_DELAY_MS,
                "state_key": state_key,
                "content": {}
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "delay_id": "delay-v2-1"
            })))
            .expect(1)
            .mount(&server_v2)
            .await;

        let scheduled_v2 =
            schedule_delayed_leave(&client_v2, "!room:example.org", &state_key, None)
                .await
                .expect("v2 delayed leave scheduled");
        assert_eq!(scheduled_v2.delay_id, "delay-v2-1");
        assert_eq!(scheduled_v2.protocol, DelayedEventProtocol::V2);
        server_v2.verify().await;

        // 2. V2 returns 404 M_UNRECOGNIZED -> falls back once to V1 with RFC 3986 path encoding (`%20`).
        let server_v1 = MatrixMockServer::new().await;
        server_v1
            .mock_versions()
            .with_feature("org.matrix.msc4140", true)
            .ok()
            .expect(1)
            .mount()
            .await;
        let client_v1 = server_v1
            .client_builder()
            .no_server_versions()
            .build()
            .await;
        server_v1
            .sync_room(
                &client_v1,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;
        assert!(supports_msc4140(&client_v1).await);

        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/rooms/.*/delayed_event/.*",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_UNRECOGNIZED",
                "error": "Unrecognized request"
            })))
            .expect(1)
            .mount(&server_v1)
            .await;

        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/!room(?::|%3A)example\.org/state/org\.matrix\.msc3401\.call\.member/_@alice(?::|%3A)example\.org_DEVICE%20WITH%20SPACE_m\.call$",
            ))
            .and(query_param(
                "org.matrix.msc4140.delay",
                DELAYED_LEAVE_DELAY_MS.to_string(),
            ))
            .and(body_json(json!({})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "delay_id": "delay-v1-1"
            })))
            .expect(1)
            .mount(&server_v1)
            .await;

        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-v1-1$",
            ))
            .and(body_json(json!({ "action": "restart" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(1)
            .mount(&server_v1)
            .await;

        let scheduled_v1 =
            schedule_delayed_leave(&client_v1, "!room:example.org", &state_key, None)
                .await
                .expect("v1 fallback delayed leave scheduled");
        assert_eq!(scheduled_v1.delay_id, "delay-v1-1");
        assert_eq!(scheduled_v1.protocol, DelayedEventProtocol::V1);
        update_delayed_event(&client_v1, &scheduled_v1, UpdateAction::Restart)
            .await
            .expect("v1 restart uses v1 protocol");
        server_v1.verify().await;
    }

    #[tokio::test]
    async fn heartbeat_restarts_watchdog_with_zero_call_member_writes_before_renewal() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;

        let restarts = Arc::new(AtomicUsize::new(0));
        let restarts_clone = Arc::clone(&restarts);
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-1/restart$",
            ))
            .respond_with(move |_req: &Request| {
                restarts_clone.fetch_add(1, Ordering::SeqCst);
                ResponseTemplate::new(200).set_body_json(json!({}))
            })
            .mount(&server)
            .await;

        let renewal_bodies = Arc::new(RwLock::new(Vec::<serde_json::Value>::new()));
        let renewal_bodies_clone = Arc::clone(&renewal_bodies);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .respond_with(move |req: &Request| {
                if let Ok(body) = serde_json::from_slice::<serde_json::Value>(&req.body) {
                    renewal_bodies_clone.write().push(body);
                }
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "event_id": "$renew:example.org" }))
            })
            .mount(&server)
            .await;

        let server_t0 = super::now_ms().saturating_sub(30_000);
        let mut ts = MembershipServerTimestamps::default();
        ts.record_observed(server_t0);
        let scheduled = ScheduledDelayedLeave {
            delay_id: "delay-1".to_owned(),
            protocol: DelayedEventProtocol::V2,
        };
        let (_tx, rx) = watch::channel(MediaSessionLifecycle::Joined);
        let cancel = CancellationToken::new();
        let ctx = MembershipHeartbeatContext {
            client,
            params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            delayed_leave_id: Arc::new(RwLock::new(Some(scheduled.clone()))),
            initial_watchdog: WatchdogInit::Active {
                scheduled,
                scheduled_at: Instant::now(),
            },
            join_instant: Instant::now(),
            join_wall_ms: server_t0,
            timestamps: Arc::new(RwLock::new(ts)),
            known_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: None,
            media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
            local_membership_cleared: Arc::new(Notify::new()),
            cancel: cancel.clone(),
        };

        let task = tokio::spawn(run_membership_heartbeat_with_intervals(
            ctx,
            fast_intervals(35, 260),
        ));

        tokio::time::sleep(Duration::from_millis(140)).await;
        assert!(
            restarts.load(Ordering::SeqCst) >= 2,
            "expected multiple watchdog restarts, got {}",
            restarts.load(Ordering::SeqCst)
        );
        assert_eq!(
            renewal_bodies.read().len(),
            0,
            "watchdog ticks must not write {CALL_MEMBER_EVENT_TYPE} state events"
        );

        tokio::time::sleep(Duration::from_millis(180)).await;
        cancel.cancel();
        task.await.expect("heartbeat exits cleanly");

        let writes = renewal_bodies.read();
        assert_eq!(writes.len(), 1, "expected exactly one lease renewal write");
        assert_eq!(writes[0]["created_ts"], server_t0);
        let expires = writes[0]["expires"]
            .as_u64()
            .expect("renewal includes numeric expires");
        assert!(
            expires >= MEMBERSHIP_EXPIRES_MS + 30_000,
            "expected extended expires >= {}, got {expires}",
            MEMBERSHIP_EXPIRES_MS + 30_000
        );
    }

    #[tokio::test]
    async fn missing_delay_404_not_found_and_409_conflict_recover_reschedule_before_write() {
        for (status, body) in [
            (
                404_u16,
                json!({ "errcode": "M_NOT_FOUND", "error": "Delayed event not found" }),
            ),
            (
                409_u16,
                json!({ "errcode": "M_UNKNOWN", "error": "Delayed event already finalized" }),
            ),
        ] {
            let server = MatrixMockServer::new().await;
            let client = server.client_builder().build().await;
            server
                .sync_room(
                    &client,
                    JoinedRoomBuilder::new(room_id!("!room:example.org")),
                )
                .await;

            let order = Arc::new(RwLock::new(Vec::<&'static str>::new()));

            Mock::given(method("POST"))
                .and(path_regex(
                    r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/expired-delay/restart$",
                ))
                .respond_with(ResponseTemplate::new(status).set_body_json(body))
                .expect(1)
                .mount(&server)
                .await;

            let order_sched = Arc::clone(&order);
            Mock::given(method("PUT"))
                .and(path_regex(
                    r"/_matrix/client/unstable/org\.matrix\.msc4140/rooms/.*/delayed_event/.*",
                ))
                .respond_with(move |_req: &Request| {
                    order_sched.write().push("reschedule");
                    ResponseTemplate::new(200).set_body_json(json!({ "delay_id": "fresh-delay" }))
                })
                .expect(1)
                .mount(&server)
                .await;

            let order_write = Arc::clone(&order);
            Mock::given(method("PUT"))
                .and(path_regex(
                    r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
                ))
                .respond_with(move |_req: &Request| {
                    order_write.write().push("write_membership");
                    ResponseTemplate::new(200)
                        .set_body_json(json!({ "event_id": "$restore:example.org" }))
                })
                .expect(1)
                .mount(&server)
                .await;

            let fresh_restarts = Arc::new(AtomicUsize::new(0));
            let fresh_restarts_clone = Arc::clone(&fresh_restarts);
            Mock::given(method("POST"))
                .and(path_regex(
                    r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/fresh-delay/restart$",
                ))
                .respond_with(move |_req: &Request| {
                    fresh_restarts_clone.fetch_add(1, Ordering::SeqCst);
                    ResponseTemplate::new(200).set_body_json(json!({}))
                })
                .mount(&server)
                .await;

            let scheduled = ScheduledDelayedLeave {
                delay_id: "expired-delay".to_owned(),
                protocol: DelayedEventProtocol::V2,
            };
            let delayed_leave_id = Arc::new(RwLock::new(Some(scheduled.clone())));
            let (_tx, rx) = watch::channel(MediaSessionLifecycle::Joined);
            let cancel = CancellationToken::new();
            let ctx = MembershipHeartbeatContext {
                client,
                params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
                delayed_leave_id: Arc::clone(&delayed_leave_id),
                initial_watchdog: WatchdogInit::Active {
                    scheduled,
                    scheduled_at: Instant::now(),
                },
                join_instant: Instant::now(),
                join_wall_ms: super::now_ms(),
                timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
                known_event_ids: Arc::new(RwLock::new(Vec::new())),
                pre_join_event_id: None,
                media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
                local_membership_cleared: Arc::new(Notify::new()),
                cancel: cancel.clone(),
            };

            let task = tokio::spawn(run_membership_heartbeat_with_intervals(
                ctx,
                fast_intervals(35, 60_000),
            ));
            tokio::time::sleep(Duration::from_millis(160)).await;
            cancel.cancel();
            task.await.expect("heartbeat exits cleanly");

            assert_eq!(
                *order.read(),
                vec!["reschedule", "write_membership"],
                "recovery for status {status} must reschedule delayed leave BEFORE writing membership"
            );
            assert_eq!(
                delayed_leave_id
                    .read()
                    .as_ref()
                    .map(|s| s.delay_id.as_str()),
                Some("fresh-delay")
            );
            assert!(fresh_restarts.load(Ordering::SeqCst) >= 1);
            server.verify().await;
        }
    }

    #[tokio::test]
    async fn unrecognized_404_disables_watchdog_immediately_with_zero_call_member_spam() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;

        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-unrec/restart$",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_UNRECOGNIZED",
                "error": "Unrecognized request"
            })))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "event_id": "$unexpected:example.org"
            })))
            .expect(0)
            .mount(&server)
            .await;

        let scheduled = ScheduledDelayedLeave {
            delay_id: "delay-unrec".to_owned(),
            protocol: DelayedEventProtocol::V2,
        };
        let delayed_leave_id = Arc::new(RwLock::new(Some(scheduled.clone())));
        let (_tx, rx) = watch::channel(MediaSessionLifecycle::Joined);
        let cancel = CancellationToken::new();
        let ctx = MembershipHeartbeatContext {
            client,
            params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            delayed_leave_id: Arc::clone(&delayed_leave_id),
            initial_watchdog: WatchdogInit::Active {
                scheduled,
                scheduled_at: Instant::now(),
            },
            join_instant: Instant::now(),
            join_wall_ms: super::now_ms(),
            timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: None,
            media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
            local_membership_cleared: Arc::new(Notify::new()),
            cancel: cancel.clone(),
        };

        let task = tokio::spawn(run_membership_heartbeat_with_intervals(
            ctx,
            fast_intervals(25, 60_000),
        ));
        tokio::time::sleep(Duration::from_millis(120)).await;
        cancel.cancel();
        task.await.expect("heartbeat exits cleanly");

        assert!(delayed_leave_id.read().is_none());
        server.verify().await;
    }

    #[tokio::test]
    async fn raw_html_404_is_not_classified_as_missing_delay() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-raw404/restart$",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_string("<html>404 Not Found</html>"))
            .expect(1)
            .mount(&server)
            .await;

        let err = update_delayed_event(
            &client,
            &ScheduledDelayedLeave {
                delay_id: "delay-raw404".to_owned(),
                protocol: DelayedEventProtocol::V2,
            },
            UpdateAction::Restart,
        )
        .await
        .expect_err("raw HTML 404 returns error");
        assert!(
            matches!(err, DelayedEventError::Transient { .. }),
            "raw HTML 404 must be Transient, never MissingDelay, got {err:?}"
        );
        server.verify().await;
    }

    #[tokio::test]
    async fn circuit_breaker_stops_after_two_consecutive_missing_delay_recoveries() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;

        // Every restart returns M_NOT_FOUND (broken server dropping delayed events).
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/.*/restart$",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "Delayed event not found"
            })))
            .expect(3)
            .mount(&server)
            .await;

        let seq = Arc::new(AtomicUsize::new(0));
        let seq_clone = Arc::clone(&seq);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/rooms/.*/delayed_event/.*",
            ))
            .respond_with(move |_req: &Request| {
                let n = seq_clone.fetch_add(1, Ordering::SeqCst) + 1;
                ResponseTemplate::new(200).set_body_json(json!({
                    "delay_id": format!("broken-delay-{n}")
                }))
            })
            .expect(2)
            .mount(&server)
            .await;

        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "event_id": "$restore:example.org"
            })))
            .expect(2)
            .mount(&server)
            .await;

        let scheduled = ScheduledDelayedLeave {
            delay_id: "broken-delay-0".to_owned(),
            protocol: DelayedEventProtocol::V2,
        };
        let delayed_leave_id = Arc::new(RwLock::new(Some(scheduled.clone())));
        let (_tx, rx) = watch::channel(MediaSessionLifecycle::Joined);
        let cancel = CancellationToken::new();
        let ctx = MembershipHeartbeatContext {
            client,
            params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            delayed_leave_id: Arc::clone(&delayed_leave_id),
            initial_watchdog: WatchdogInit::Active {
                scheduled,
                scheduled_at: Instant::now(),
            },
            join_instant: Instant::now(),
            join_wall_ms: super::now_ms(),
            timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: None,
            media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
            local_membership_cleared: Arc::new(Notify::new()),
            cancel: cancel.clone(),
        };

        let task = tokio::spawn(run_membership_heartbeat_with_intervals(
            ctx,
            fast_intervals(25, 60_000),
        ));
        tokio::time::sleep(Duration::from_millis(220)).await;
        cancel.cancel();
        task.await.expect("heartbeat exits cleanly");

        assert!(
            delayed_leave_id.read().is_none(),
            "watchdog must transition to Unsupported after 2 consecutive recoveries"
        );
        server.verify().await;
    }

    #[tokio::test]
    async fn rate_limited_429_respects_retry_after_ms() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;

        let timestamps = Arc::new(RwLock::new(Vec::<Instant>::new()));
        let timestamps_clone = Arc::clone(&timestamps);
        let count = Arc::new(AtomicUsize::new(0));
        let count_clone = Arc::clone(&count);
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-rl/restart$",
            ))
            .respond_with(move |_req: &Request| {
                timestamps_clone.write().push(Instant::now());
                if count_clone.fetch_add(1, Ordering::SeqCst) == 0 {
                    ResponseTemplate::new(429).set_body_json(json!({
                        "errcode": "M_LIMIT_EXCEEDED",
                        "error": "Too Many Requests",
                        "retry_after_ms": 150
                    }))
                } else {
                    ResponseTemplate::new(200).set_body_json(json!({}))
                }
            })
            .mount(&server)
            .await;

        let scheduled = ScheduledDelayedLeave {
            delay_id: "delay-rl".to_owned(),
            protocol: DelayedEventProtocol::V2,
        };
        let (_tx, rx) = watch::channel(MediaSessionLifecycle::Joined);
        let cancel = CancellationToken::new();
        let ctx = MembershipHeartbeatContext {
            client,
            params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            delayed_leave_id: Arc::new(RwLock::new(Some(scheduled.clone()))),
            initial_watchdog: WatchdogInit::Active {
                scheduled,
                scheduled_at: Instant::now(),
            },
            join_instant: Instant::now(),
            join_wall_ms: super::now_ms(),
            timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: None,
            media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
            local_membership_cleared: Arc::new(Notify::new()),
            cancel: cancel.clone(),
        };

        let task = tokio::spawn(run_membership_heartbeat_with_intervals(
            ctx,
            fast_intervals(25, 60_000),
        ));
        tokio::time::sleep(Duration::from_millis(240)).await;
        cancel.cancel();
        task.await.expect("heartbeat exits cleanly");

        let hits = timestamps.read();
        assert!(
            hits.len() >= 2,
            "expected at least 2 calls (initial 429 + delayed retry), got {}",
            hits.len()
        );
        let gap = hits[1].duration_since(hits[0]);
        assert!(
            gap >= Duration::from_millis(120),
            "expected retry to wait ~150ms for retry_after_ms, got {gap:?}"
        );
    }

    #[tokio::test]
    async fn media_reconnecting_defers_writes_until_rejoined() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;

        let writes = Arc::new(AtomicUsize::new(0));
        let writes_clone = Arc::clone(&writes);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .respond_with(move |_req: &Request| {
                writes_clone.fetch_add(1, Ordering::SeqCst);
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "event_id": "$renew:example.org" }))
            })
            .mount(&server)
            .await;

        let (tx, rx) = watch::channel(MediaSessionLifecycle::Reconnecting);
        let cleared = Arc::new(Notify::new());
        let cancel = CancellationToken::new();
        let ctx = MembershipHeartbeatContext {
            client,
            params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            delayed_leave_id: Arc::new(RwLock::new(None)),
            initial_watchdog: WatchdogInit::Unsupported,
            join_instant: Instant::now(),
            join_wall_ms: super::now_ms(),
            timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: None,
            media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
            local_membership_cleared: Arc::clone(&cleared),
            cancel: cancel.clone(),
        };

        let task = tokio::spawn(run_membership_heartbeat_with_intervals(
            ctx,
            fast_intervals(30, 40),
        ));

        cleared.notify_one();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            writes.load(Ordering::SeqCst),
            0,
            "renewals and self-heal must be deferred while media is Reconnecting"
        );

        // Transitioning back to Joined flushes deferred recovery immediately.
        tx.send(MediaSessionLifecycle::Joined)
            .expect("send Joined transition");
        tokio::time::sleep(Duration::from_millis(45)).await;
        cancel.cancel();
        task.await.expect("heartbeat exits cleanly");

        assert!(
            writes.load(Ordering::SeqCst) >= 1,
            "expected deferred membership write once media transitioned to Joined"
        );
    }

    #[tokio::test]
    async fn supports_msc4140_degrades_cleanly_on_versions_error() {
        let server = MatrixMockServer::new().await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/versions$"))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_UNRECOGNIZED",
                "error": "Not found"
            })))
            .expect(1)
            .mount(&server)
            .await;
        let client = server.client_builder().no_server_versions().build().await;
        assert!(!supports_msc4140(&client).await);
        server.verify().await;
    }

    #[tokio::test]
    async fn needs_reschedule_self_heals_transient_join_failure_and_arms_watchdog() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;

        let schedule_attempts = Arc::new(AtomicUsize::new(0));
        let schedule_attempts_clone = Arc::clone(&schedule_attempts);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/rooms/.*/delayed_event/.*",
            ))
            .respond_with(move |_req: &Request| {
                if schedule_attempts_clone.fetch_add(1, Ordering::SeqCst) == 0 {
                    ResponseTemplate::new(502).set_body_string("Bad Gateway")
                } else {
                    ResponseTemplate::new(200)
                        .set_body_json(json!({ "delay_id": "self-healed-delay" }))
                }
            })
            .mount(&server)
            .await;

        let restarts = Arc::new(AtomicUsize::new(0));
        let restarts_clone = Arc::clone(&restarts);
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/self-healed-delay/restart$",
            ))
            .respond_with(move |_req: &Request| {
                restarts_clone.fetch_add(1, Ordering::SeqCst);
                ResponseTemplate::new(200).set_body_json(json!({}))
            })
            .mount(&server)
            .await;

        let delayed_leave_id = Arc::new(RwLock::new(None));
        let (_tx, rx) = watch::channel(MediaSessionLifecycle::Joined);
        let cancel = CancellationToken::new();
        let ctx = MembershipHeartbeatContext {
            client,
            params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            delayed_leave_id: Arc::clone(&delayed_leave_id),
            initial_watchdog: WatchdogInit::NeedsReschedule { retry_after: None },
            join_instant: Instant::now(),
            join_wall_ms: super::now_ms(),
            timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: None,
            media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
            local_membership_cleared: Arc::new(Notify::new()),
            cancel: cancel.clone(),
        };

        let task = tokio::spawn(run_membership_heartbeat_with_intervals(
            ctx,
            fast_intervals(30, 60_000),
        ));
        tokio::time::sleep(Duration::from_millis(190)).await;
        cancel.cancel();
        task.await.expect("heartbeat exits cleanly");

        assert!(schedule_attempts.load(Ordering::SeqCst) >= 2);
        assert_eq!(
            delayed_leave_id
                .read()
                .as_ref()
                .map(|s| s.delay_id.as_str()),
            Some("self-healed-delay")
        );
        assert!(restarts.load(Ordering::SeqCst) >= 1);
    }

    #[tokio::test]
    async fn local_membership_cleared_self_heal_is_rate_limited_and_capped() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!room:example.org")),
            )
            .await;

        let writes = Arc::new(AtomicUsize::new(0));
        let writes_clone = Arc::clone(&writes);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .respond_with(move |_req: &Request| {
                writes_clone.fetch_add(1, Ordering::SeqCst);
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$heal:example.org" }))
            })
            .mount(&server)
            .await;

        let (_tx, rx) = watch::channel(MediaSessionLifecycle::Joined);
        let cleared = Arc::new(Notify::new());
        let cancel = CancellationToken::new();
        let mut intervals = fast_intervals(60_000, 60_000);
        intervals.self_heal_cooldown = Duration::from_millis(45);
        let ctx = MembershipHeartbeatContext {
            client,
            params: sample_params(tungstn_ipc_types::RtcCallIntent::Audio),
            delayed_leave_id: Arc::new(RwLock::new(None)),
            initial_watchdog: WatchdogInit::Unsupported,
            join_instant: Instant::now(),
            join_wall_ms: super::now_ms(),
            timestamps: Arc::new(RwLock::new(MembershipServerTimestamps::default())),
            known_event_ids: Arc::new(RwLock::new(Vec::new())),
            pre_join_event_id: None,
            media_watcher: MediaLifecycleWatcher::Lifecycle(rx),
            local_membership_cleared: Arc::clone(&cleared),
            cancel: cancel.clone(),
        };

        let task = tokio::spawn(run_membership_heartbeat_with_intervals(ctx, intervals));

        // Burst within cooldown should trigger only 1 write.
        cleared.notify_one();
        tokio::time::sleep(Duration::from_millis(15)).await;
        cleared.notify_one();
        tokio::time::sleep(Duration::from_millis(15)).await;
        assert_eq!(writes.load(Ordering::SeqCst), 1);

        // Trigger 4 more notifications separated past cooldown -> capped at 3 total.
        for _ in 0..4 {
            tokio::time::sleep(Duration::from_millis(55)).await;
            cleared.notify_one();
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        cancel.cancel();
        task.await.expect("heartbeat exits cleanly");

        assert_eq!(
            writes.load(Ordering::SeqCst),
            3,
            "consecutive self-heals must be capped at 3 without an intervening clean renewal/watchdog tick"
        );
    }
}
