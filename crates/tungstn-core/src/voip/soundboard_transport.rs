//! Soundboard real-time transport seam, strict wire codec, and policy/rate-limit enforcement.
//!
//! Delivers MSC4577 play triggers (`moe.crafty.soundboard`) and Tungstn stop signals
//! (`com.tungstn.soundboard.stop`) over reliable E2EE LiveKit data packets via
//! [`LiveKitSoundboardTransport`], with an optional compatibility audio track behind
//! [`SoundboardTransport`] that stays isolated from pack storage and UI code.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose};
use livekit::e2ee::EncryptionType;
use matrix_sdk::ruma::events::room::power_levels::UserPowerLevel;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::error::{CoreError, Result, SoundboardErrorCode};
use crate::media::validated_mxc;
use crate::soundboard::{
    ACTIVE_SOUNDBOARD_WRITE_PROTOCOL, SOUNDBOARD_EXT_BODY, SOUNDBOARD_EXT_EMOJI,
    SOUNDBOARD_EXT_PLAY_ID, SOUNDBOARD_EXT_SHA256, SOUNDBOARD_EXT_VOLUME, SOUNDBOARD_STOP_TOPIC,
    clamp_soundboard_volume, clamp_soundboard_volume_f64, is_valid_read_shortcode,
    normalize_room_soundboard_policy, parse_sha256_digest, sanitize_optional_body,
    sanitize_read_body, strip_control_chars, validate_emoji,
};
use crate::voip::media_session::{MediaSessionError, MediaSessionHandle};
use tungstn_ipc_types::RoomSoundboardPolicy;

/// Hard maximum wire size for incoming/outgoing `moe.crafty.soundboard` packets.
pub(crate) const MAX_PLAY_PACKET_BYTES: usize = 4_096;
/// Hard maximum wire size for incoming/outgoing `com.tungstn.soundboard.stop` packets.
pub(crate) const MAX_STOP_PACKET_BYTES: usize = 1_024;
/// Maximum UTF-8 byte length for a wire `play_id`.
pub(crate) const MAX_PLAY_ID_BYTES: usize = 128;

/// LiveKit audio track name for optional legacy (non-MSC4577) Element Call soundboard fallback.
/// MSC4577-capable Tungstn peers refuse to subscribe to this track to guarantee zero double playback.
pub(crate) const SOUNDBOARD_COMPAT_TRACK_NAME: &str = "com.tungstn.soundboard.compat";
/// Fixed stereo 48 kHz PCM contract for legacy compatibility audio streaming.
pub(crate) const SOUNDBOARD_COMPAT_SAMPLE_RATE: u32 = 48_000;
pub(crate) const SOUNDBOARD_COMPAT_CHANNELS: u32 = 2;
pub(crate) const SOUNDBOARD_COMPAT_SAMPLES_PER_CHANNEL_10MS: u32 = 480;
pub(crate) const SOUNDBOARD_COMPAT_MAX_DURATION_SECS: usize = 15;
pub(crate) const SOUNDBOARD_COMPAT_MAX_PCM_SAMPLES: usize = SOUNDBOARD_COMPAT_SAMPLE_RATE as usize
    * SOUNDBOARD_COMPAT_CHANNELS as usize
    * SOUNDBOARD_COMPAT_MAX_DURATION_SECS;
pub(crate) const SOUNDBOARD_COMPAT_MAX_PCM_BYTES: usize = SOUNDBOARD_COMPAT_MAX_PCM_SAMPLES * 2;
const SOUNDBOARD_COMPAT_MAX_BASE64_BYTES: usize = SOUNDBOARD_COMPAT_MAX_PCM_BYTES.div_ceil(3) * 4;

/// Decode and strictly validate a base64-encoded little-endian 48 kHz stereo `i16` PCM clip
/// for optional legacy Element Call compatibility playback.
pub(crate) fn decode_compat_pcm_i16_base64(raw_b64: &str) -> Result<Vec<i16>> {
    let trimmed = raw_b64.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput(
            "Soundboard compatibility PCM payload must not be empty".to_owned(),
        ));
    }
    if trimmed.len() > SOUNDBOARD_COMPAT_MAX_BASE64_BYTES {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            "Soundboard compatibility PCM payload exceeds maximum duration",
        ));
    }
    let bytes = general_purpose::STANDARD.decode(trimmed).map_err(|_| {
        CoreError::InvalidInput("Invalid base64 soundboard compatibility PCM".to_owned())
    })?;
    if bytes.is_empty() {
        return Err(CoreError::InvalidInput(
            "Soundboard compatibility PCM payload must not be empty".to_owned(),
        ));
    }
    if bytes.len() > SOUNDBOARD_COMPAT_MAX_PCM_BYTES {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            "Soundboard compatibility PCM payload exceeds maximum duration",
        ));
    }
    // Stereo 16-bit PCM requires 4 bytes per stereo frame (2 bytes * 2 channels).
    if bytes.len() % 4 != 0 {
        return Err(CoreError::InvalidInput(
            "Soundboard compatibility PCM payload must align to stereo 16-bit frames".to_owned(),
        ));
    }
    let mut samples = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        samples.push(i16::from_le_bytes([pair[0], pair[1]]));
    }
    Ok(samples)
}

/// TTL for tracking active play ownership (covers 15 s max clip + jitter headroom).
pub(crate) const ACTIVE_PLAY_TTL: Duration = Duration::from_secs(20);
/// Maximum concurrent active plays tracked per call session.
pub(crate) const MAX_ACTIVE_PLAYS: usize = 512;
/// Maximum per-sender rate-limiter states retained per call session.
pub(crate) const MAX_TRACKED_SENDERS: usize = 512;
/// Idle expiry window for pruning stale per-sender rate-limiter entries.
const STALE_SENDER_TTL: Duration = Duration::from_secs(600);

/// Burst capacity for per-sender stop token bucket.
pub(crate) const STOP_BURST_TOKENS: u32 = 6;
/// Refill interval for per-sender stop token bucket.
pub(crate) const STOP_REFILL_INTERVAL: Duration = Duration::from_millis(200);

/// Boxed future returned by [`SoundboardTransport`] implementations.
pub(crate) type SoundboardTransportFuture<'a> =
    Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;

/// Transport seam for publishing soundboard play and stop signals, plus optional
/// legacy (non-MSC4577) compatibility audio playback.
pub(crate) trait SoundboardTransport: Send + Sync {
    /// Publish an MSC4577 soundboard play trigger.
    fn publish_play<'a>(
        &'a self,
        signal: &'a SoundboardPlaySignal,
    ) -> SoundboardTransportFuture<'a>;

    /// Publish a Tungstn soundboard stop signal.
    fn publish_stop<'a>(
        &'a self,
        signal: &'a SoundboardStopSignal,
    ) -> SoundboardTransportFuture<'a>;

    /// Stream bounded 48 kHz stereo `i16` PCM over the isolated compatibility audio track.
    fn play_compat_audio<'a>(
        &'a self,
        _play_id: &'a str,
        _pcm_i16: Vec<i16>,
    ) -> SoundboardTransportFuture<'a> {
        Box::pin(async { Ok(()) })
    }

    /// Stop active compatibility audio playback (for one `play_id`, or all when `None`).
    fn stop_compat_audio<'a>(&'a self, _play_id: Option<&'a str>) -> SoundboardTransportFuture<'a> {
        Box::pin(async { Ok(()) })
    }
}

/// [`SoundboardTransport`] backed by reliable E2EE LiveKit data packets and an
/// optional isolated `com.tungstn.soundboard.compat` fallback audio track for legacy peers.
#[derive(Clone)]
pub(crate) struct LiveKitSoundboardTransport {
    media: MediaSessionHandle,
}

impl LiveKitSoundboardTransport {
    /// Wrap a connected [`MediaSessionHandle`].
    pub(crate) fn new(media: MediaSessionHandle) -> Self {
        Self { media }
    }
}

fn map_media_publish_error(error: MediaSessionError) -> CoreError {
    match error {
        MediaSessionError::PublishDataDenied => CoreError::soundboard(
            SoundboardErrorCode::PublishDataDenied,
            "This voice server does not allow publishing soundboard triggers",
        ),
        other => CoreError::msg(format!("Failed to publish soundboard signal: {other}")),
    }
}

impl SoundboardTransport for LiveKitSoundboardTransport {
    fn publish_play<'a>(
        &'a self,
        signal: &'a SoundboardPlaySignal,
    ) -> SoundboardTransportFuture<'a> {
        Box::pin(async move {
            let payload = encode_play_signal(signal)?;
            self.media
                .publish_soundboard_signal(
                    ACTIVE_SOUNDBOARD_WRITE_PROTOCOL
                        .play_write_topic()
                        .to_owned(),
                    payload,
                )
                .await
                .map_err(map_media_publish_error)
        })
    }

    fn publish_stop<'a>(
        &'a self,
        signal: &'a SoundboardStopSignal,
    ) -> SoundboardTransportFuture<'a> {
        Box::pin(async move {
            let payload = encode_stop_signal(signal)?;
            let compat_target = match signal {
                SoundboardStopSignal::PlayId(play_id) => Some(play_id.as_str()),
                SoundboardStopSignal::All => None,
            };
            let _ = self.stop_compat_audio(compat_target).await;
            self.media
                .publish_soundboard_signal(SOUNDBOARD_STOP_TOPIC.to_owned(), payload)
                .await
                .map_err(map_media_publish_error)
        })
    }

    fn play_compat_audio<'a>(
        &'a self,
        play_id: &'a str,
        pcm_i16: Vec<i16>,
    ) -> SoundboardTransportFuture<'a> {
        let play_id = play_id.to_owned();
        Box::pin(async move {
            self.media
                .play_soundboard_compat_audio(play_id, pcm_i16)
                .await
                .map_err(map_media_publish_error)
        })
    }

    fn stop_compat_audio<'a>(&'a self, play_id: Option<&'a str>) -> SoundboardTransportFuture<'a> {
        let play_id = play_id.map(str::to_owned);
        Box::pin(async move {
            self.media
                .stop_soundboard_compat_audio(play_id)
                .await
                .map_err(map_media_publish_error)
        })
    }
}

// ── Strict Wire Codec ────────────────────────────────────────────────────────

/// Outbound soundboard play trigger payload (wire-hygienic subset only).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SoundboardPlaySignal {
    pub url: String,
    pub shortcode: String,
    pub play_id: String,
    pub body: Option<String>,
    pub emoji: Option<String>,
    pub sha256: Option<String>,
    pub volume: f32,
}

/// Validated & sanitized inbound soundboard play trigger payload.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ParsedPlaySignal {
    pub mxc: String,
    pub shortcode: String,
    pub play_id: String,
    pub body: String,
    pub emoji: Option<String>,
    pub sha256: Option<String>,
    pub volume: f32,
}

/// Soundboard stop signal payload (`com.tungstn.soundboard.stop`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SoundboardStopSignal {
    /// Cancel a single active playback by `play_id`.
    PlayId(String),
    /// Cancel all active playbacks owned by the authenticated sender.
    All,
}

/// Sanitize a `play_id` string by stripping control characters and enforcing `1..=128` UTF-8 bytes.
pub(crate) fn sanitize_play_id(raw: &str) -> Option<String> {
    let cleaned = strip_control_chars(raw);
    if cleaned.is_empty() || cleaned.len() > MAX_PLAY_ID_BYTES {
        return None;
    }
    Some(cleaned)
}

/// Encode an outbound play trigger for topic `moe.crafty.soundboard`.
///
/// Strictly emits only `url`, `shortcode`, `com.tungstn.soundboard.play_id`, and optional
/// `body`, `emoji`, `sha256`, and `volume` (omitted when `== 1.0`). Never emits `sender`,
/// `source_room_id`, `pack_key`, `duration_ms`, or `emoji_url`.
pub(crate) fn encode_play_signal(signal: &SoundboardPlaySignal) -> Result<Vec<u8>> {
    let url =
        validated_mxc(&signal.url).ok_or_else(|| CoreError::msg("Invalid soundboard media URL"))?;
    let shortcode = signal.shortcode.trim();
    if !is_valid_read_shortcode(shortcode) {
        return Err(CoreError::msg("Invalid soundboard shortcode"));
    }
    let play_id = sanitize_play_id(&signal.play_id)
        .ok_or_else(|| CoreError::msg("Invalid soundboard play_id"))?;

    let mut map = Map::new();
    map.insert("url".to_owned(), Value::String(url.to_owned()));
    map.insert("shortcode".to_owned(), Value::String(shortcode.to_owned()));
    map.insert(SOUNDBOARD_EXT_PLAY_ID.to_owned(), Value::String(play_id));

    if let Some(body) = sanitize_optional_body(signal.body.as_deref()) {
        map.insert(SOUNDBOARD_EXT_BODY.to_owned(), Value::String(body));
    }
    if let Some(emoji) = signal.emoji.as_deref().and_then(validate_emoji) {
        map.insert(SOUNDBOARD_EXT_EMOJI.to_owned(), Value::String(emoji));
    }
    if let Some(sha256) = signal
        .sha256
        .as_deref()
        .filter(|value| parse_sha256_digest(value).is_some())
    {
        map.insert(
            SOUNDBOARD_EXT_SHA256.to_owned(),
            Value::String(sha256.to_owned()),
        );
    }

    let volume = clamp_soundboard_volume(signal.volume);
    if (volume - 1.0).abs() > f32::EPSILON {
        map.insert(SOUNDBOARD_EXT_VOLUME.to_owned(), json!(volume));
    }

    let bytes = serde_json::to_vec(&Value::Object(map))?;
    if bytes.len() > MAX_PLAY_PACKET_BYTES {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            "Soundboard trigger packet exceeds wire size limit",
        ));
    }
    Ok(bytes)
}

/// Decode and strictly validate an inbound `moe.crafty.soundboard` trigger packet.
///
/// Rejects payloads larger than [`MAX_PLAY_PACKET_BYTES`] before JSON parsing. Accepts bare
/// vanilla MSC4577 `{ "url", "shortcode" }` packets cleanly.
pub(crate) fn decode_play_signal(payload: &[u8]) -> Option<ParsedPlaySignal> {
    if payload.is_empty() || payload.len() > MAX_PLAY_PACKET_BYTES {
        return None;
    }
    let Value::Object(map) = serde_json::from_slice::<Value>(payload).ok()? else {
        return None;
    };

    let url_raw = map.get("url")?.as_str()?;
    let mxc = validated_mxc(url_raw)?.to_owned();

    let shortcode = map.get("shortcode")?.as_str()?;
    if !is_valid_read_shortcode(shortcode) {
        return None;
    }

    let play_id = map
        .get(SOUNDBOARD_EXT_PLAY_ID)
        .and_then(Value::as_str)
        .and_then(sanitize_play_id)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let body = sanitize_read_body(
        map.get(SOUNDBOARD_EXT_BODY).and_then(Value::as_str),
        shortcode,
    );

    let emoji = map
        .get(SOUNDBOARD_EXT_EMOJI)
        .and_then(Value::as_str)
        .and_then(validate_emoji);

    let sha256 = map
        .get(SOUNDBOARD_EXT_SHA256)
        .and_then(Value::as_str)
        .filter(|value| parse_sha256_digest(value).is_some())
        .map(str::to_owned);

    let volume = map
        .get(SOUNDBOARD_EXT_VOLUME)
        .and_then(Value::as_f64)
        .map(clamp_soundboard_volume_f64)
        .unwrap_or(1.0);

    Some(ParsedPlaySignal {
        mxc,
        shortcode: shortcode.to_owned(),
        play_id,
        body,
        emoji,
        sha256,
        volume,
    })
}

/// Encode an outbound stop signal for topic `com.tungstn.soundboard.stop`.
pub(crate) fn encode_stop_signal(signal: &SoundboardStopSignal) -> Result<Vec<u8>> {
    let value = match signal {
        SoundboardStopSignal::PlayId(raw_id) => {
            let play_id = sanitize_play_id(raw_id)
                .ok_or_else(|| CoreError::msg("Invalid soundboard play_id"))?;
            json!({ "play_id": play_id })
        }
        SoundboardStopSignal::All => json!({ "all": true }),
    };

    let bytes = serde_json::to_vec(&value)?;
    if bytes.len() > MAX_STOP_PACKET_BYTES {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            "Soundboard stop packet exceeds wire size limit",
        ));
    }
    Ok(bytes)
}

/// Decode and strictly validate an inbound `com.tungstn.soundboard.stop` packet.
///
/// Rejects payloads larger than [`MAX_STOP_PACKET_BYTES`] before JSON parsing, and rejects empty,
/// malformed, or ambiguous (`play_id` + `all`) payloads.
pub(crate) fn decode_stop_signal(payload: &[u8]) -> Option<SoundboardStopSignal> {
    if payload.is_empty() || payload.len() > MAX_STOP_PACKET_BYTES {
        return None;
    }
    let Value::Object(map) = serde_json::from_slice::<Value>(payload).ok()? else {
        return None;
    };

    let has_play_id = map.get("play_id").is_some_and(|v| !v.is_null());
    let has_all = map.get("all").is_some_and(|v| !v.is_null());

    match (has_play_id, has_all) {
        (true, false) => map
            .get("play_id")
            .and_then(Value::as_str)
            .and_then(sanitize_play_id)
            .map(SoundboardStopSignal::PlayId),
        (false, true) => (map.get("all").and_then(Value::as_bool) == Some(true))
            .then_some(SoundboardStopSignal::All),
        _ => None,
    }
}

// ── Enforcement Engine ───────────────────────────────────────────────────────

/// Local pack metadata used to override untrusted wire hints when an MXC is known locally.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LocalSoundMetadata {
    pub body: Option<String>,
    pub emoji: Option<String>,
    pub volume: f32,
    pub sha256: Option<String>,
}

/// Authenticated context for evaluating an inbound play trigger.
#[derive(Debug, Clone, Copy)]
pub(crate) struct IncomingPlayContext<'a> {
    pub session_is_encrypted: bool,
    pub encryption_type: EncryptionType,
    pub sender_user_id: Option<&'a str>,
    pub sender_is_joined_member: bool,
    pub sender_power_level: UserPowerLevel,
}

/// Authenticated context for evaluating an inbound stop signal.
#[derive(Debug, Clone, Copy)]
pub(crate) struct IncomingStopContext<'a> {
    pub session_is_encrypted: bool,
    pub encryption_type: EncryptionType,
    pub sender_user_id: Option<&'a str>,
    pub sender_is_joined_member: bool,
    pub sender_can_redact_other: bool,
}

/// Verified play trigger accepted by [`SoundboardEnforcementEngine`].
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct AcceptedSoundboardPlay {
    pub sender_user_id: String,
    pub play_id: String,
    pub mxc: String,
    pub shortcode: String,
    pub body: String,
    pub emoji: Option<String>,
    pub sha256: Option<String>,
    pub volume: f32,
}

/// Verified stop signal accepted by [`SoundboardEnforcementEngine`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AcceptedSoundboardStop {
    pub sender_user_id: String,
    pub play_id: Option<String>,
    pub all_for_sender: bool,
}

/// Reason an inbound soundboard packet was dropped by [`SoundboardEnforcementEngine`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SoundboardDropReason {
    UnencryptedInEncryptedSession,
    UnauthenticatedSender,
    NonMemberSender,
    PolicyDisabled,
    InsufficientPowerLevel,
    ExternalSoundDisallowed,
    PlayIdCollision,
    StopRateLimited { retry_after_ms: u64 },
    StopUnauthorized,
}

#[derive(Debug, Clone)]
struct ActivePlayRecord {
    owner_user_id: String,
    expires_at: Instant,
}

#[derive(Debug, Clone)]
struct GcraBucket {
    tat: Instant,
    last_seen: Instant,
}

impl GcraBucket {
    fn new(now: Instant) -> Self {
        Self {
            tat: now,
            last_seen: now,
        }
    }

    fn try_consume(
        &mut self,
        now: Instant,
        refill_interval: Duration,
        burst: u32,
    ) -> std::result::Result<(), u64> {
        self.last_seen = now;
        let burst_allowance = refill_interval.saturating_mul(burst.saturating_sub(1));
        let debt = self.tat.saturating_duration_since(now);
        let wait = debt.saturating_sub(burst_allowance);
        if !wait.is_zero() {
            return Err(ceil_duration_ms(wait));
        }

        self.tat = self.tat.max(now) + refill_interval;
        Ok(())
    }
}

fn ceil_duration_ms(duration: Duration) -> u64 {
    let nanos = duration.as_nanos();
    if nanos == 0 {
        return 0;
    }
    let ms = nanos.saturating_add(999_999) / 1_000_000;
    ms.max(1).min(u128::from(u64::MAX)) as u64
}

fn power_level_satisfies(sender: UserPowerLevel, required: i64) -> bool {
    match sender {
        UserPowerLevel::Infinite => true,
        UserPowerLevel::Int(level) => i64::from(level) >= required,
        _ => false,
    }
}

/// Pure, deterministic soundboard policy, E2EE, and stop-authorization engine.
#[derive(Debug)]
pub(crate) struct SoundboardEnforcementEngine {
    policy: RoomSoundboardPolicy,
    allowed_local_mxcs: HashSet<String>,
    local_pack_metadata: HashMap<String, LocalSoundMetadata>,
    stop_buckets: HashMap<String, GcraBucket>,
    active_plays: HashMap<String, ActivePlayRecord>,
}

impl Default for SoundboardEnforcementEngine {
    fn default() -> Self {
        Self::new(RoomSoundboardPolicy::default())
    }
}

impl SoundboardEnforcementEngine {
    /// Create an enforcement engine initialized with `policy`.
    pub(crate) fn new(policy: RoomSoundboardPolicy) -> Self {
        Self {
            policy: normalize_room_soundboard_policy(policy),
            allowed_local_mxcs: HashSet::new(),
            local_pack_metadata: HashMap::new(),
            stop_buckets: HashMap::new(),
            active_plays: HashMap::new(),
        }
    }

    /// Update the active room moderation policy.
    pub(crate) fn set_policy(&mut self, policy: RoomSoundboardPolicy) {
        self.policy = normalize_room_soundboard_policy(policy);
    }

    /// Replace the live room + joined parent Space MXC allowlist and local pack metadata lookup.
    pub(crate) fn set_local_packs(
        &mut self,
        allowed_local_mxcs: HashSet<String>,
        local_pack_metadata: HashMap<String, LocalSoundMetadata>,
    ) {
        self.allowed_local_mxcs = allowed_local_mxcs;
        self.local_pack_metadata = local_pack_metadata;
    }

    /// Check room moderation policy for a local soundboard play, returning typed
    /// [`CoreError::Soundboard`] errors on rejection.
    pub(crate) fn check_local_play_policy(
        &self,
        sender_power_level: UserPowerLevel,
        mxc: &str,
    ) -> Result<()> {
        if !self.policy.enabled {
            return Err(CoreError::soundboard(
                SoundboardErrorCode::PolicyDisabled,
                "Soundboard is disabled in this room",
            ));
        }
        if !power_level_satisfies(sender_power_level, self.policy.play_power_level) {
            return Err(CoreError::soundboard(
                SoundboardErrorCode::PolicyDisabled,
                "You do not have permission to play soundboard clips in this room",
            ));
        }
        if !self.policy.allow_external_sounds && !self.allowed_local_mxcs.contains(mxc) {
            return Err(CoreError::soundboard(
                SoundboardErrorCode::ExternalSoundsDisallowed,
                "External soundboard clips are disabled in this room",
            ));
        }
        Ok(())
    }

    /// Record a locally published play so subsequent stop requests recognize its owner,
    /// replacing any prior active play tracked for the same participant.
    pub(crate) fn register_local_play(
        &mut self,
        play_id: String,
        owner_user_id: String,
        now: Instant,
    ) {
        let _ = self.record_active_play(play_id, owner_user_id, now);
    }

    /// Validate whether the local sender is authorized to stop the target clip(s) without
    /// mutating active play tracking (so a transient publish failure can be retried cleanly).
    pub(crate) fn validate_local_stop(
        &mut self,
        sender_user_id: &str,
        sender_can_redact_other: bool,
        signal: &SoundboardStopSignal,
        now: Instant,
    ) -> Result<()> {
        self.prune_active_plays(now);
        match signal {
            SoundboardStopSignal::All => Ok(()),
            SoundboardStopSignal::PlayId(play_id) => {
                let authorized = match self.active_plays.get(play_id) {
                    Some(record) => {
                        record.owner_user_id == sender_user_id || sender_can_redact_other
                    }
                    None => sender_can_redact_other,
                };
                if !authorized {
                    return Err(CoreError::msg(
                        "You do not have permission to stop another participant's soundboard clip",
                    ));
                }
                Ok(())
            }
        }
    }

    /// Commit a locally published stop signal by removing stopped active plays ONLY after the
    /// transport publish succeeds.
    pub(crate) fn commit_local_stop(
        &mut self,
        sender_user_id: &str,
        signal: &SoundboardStopSignal,
        now: Instant,
    ) {
        self.prune_active_plays(now);
        match signal {
            SoundboardStopSignal::All => {
                self.active_plays
                    .retain(|_, record| record.owner_user_id != sender_user_id);
            }
            SoundboardStopSignal::PlayId(play_id) => {
                self.active_plays.remove(play_id);
            }
        }
    }

    /// Evaluate an inbound soundboard play trigger before emitting IPC events.
    pub(crate) fn evaluate_incoming_play(
        &mut self,
        ctx: IncomingPlayContext<'_>,
        signal: ParsedPlaySignal,
        now: Instant,
    ) -> std::result::Result<AcceptedSoundboardPlay, SoundboardDropReason> {
        if ctx.session_is_encrypted && ctx.encryption_type == EncryptionType::None {
            return Err(SoundboardDropReason::UnencryptedInEncryptedSession);
        }
        let Some(sender_user_id) = ctx.sender_user_id.filter(|id| !id.is_empty()) else {
            return Err(SoundboardDropReason::UnauthenticatedSender);
        };
        if !ctx.sender_is_joined_member {
            return Err(SoundboardDropReason::NonMemberSender);
        }
        if !self.policy.enabled {
            return Err(SoundboardDropReason::PolicyDisabled);
        }
        if !power_level_satisfies(ctx.sender_power_level, self.policy.play_power_level) {
            return Err(SoundboardDropReason::InsufficientPowerLevel);
        }
        if !self.policy.allow_external_sounds && !self.allowed_local_mxcs.contains(&signal.mxc) {
            return Err(SoundboardDropReason::ExternalSoundDisallowed);
        }

        // Reject cross-user play_id collisions before mutating active_plays so another
        // participant cannot hijack ownership of an active play_id to stop it without mod powers.
        self.prune_active_plays(now);
        if let Some(existing) = self.active_plays.get(&signal.play_id)
            && existing.owner_user_id != sender_user_id
        {
            return Err(SoundboardDropReason::PlayIdCollision);
        }

        let (body, emoji, sha256, volume) =
            if let Some(local) = self.local_pack_metadata.get(&signal.mxc) {
                (
                    local.body.clone().unwrap_or(signal.body),
                    local.emoji.clone().or(signal.emoji),
                    // Never fall back to untrusted wire sha256 for a locally matched room/Space
                    // pack entry: an attacker could pass an external clip's digest to alias cache
                    // lookup or cause integrity failures.
                    local.sha256.clone(),
                    clamp_soundboard_volume(local.volume),
                )
            } else {
                (signal.body, signal.emoji, signal.sha256, signal.volume)
            };

        if !self.record_active_play(signal.play_id.clone(), sender_user_id.to_owned(), now) {
            return Err(SoundboardDropReason::PlayIdCollision);
        }

        Ok(AcceptedSoundboardPlay {
            sender_user_id: sender_user_id.to_owned(),
            play_id: signal.play_id,
            mxc: signal.mxc,
            shortcode: signal.shortcode,
            body,
            emoji,
            sha256,
            volume,
        })
    }

    /// Evaluate an inbound soundboard stop signal before emitting IPC events.
    pub(crate) fn evaluate_incoming_stop(
        &mut self,
        ctx: IncomingStopContext<'_>,
        signal: SoundboardStopSignal,
        now: Instant,
    ) -> std::result::Result<AcceptedSoundboardStop, SoundboardDropReason> {
        if ctx.session_is_encrypted && ctx.encryption_type == EncryptionType::None {
            return Err(SoundboardDropReason::UnencryptedInEncryptedSession);
        }
        let Some(sender_user_id) = ctx.sender_user_id.filter(|id| !id.is_empty()) else {
            return Err(SoundboardDropReason::UnauthenticatedSender);
        };
        if !ctx.sender_is_joined_member {
            return Err(SoundboardDropReason::NonMemberSender);
        }
        if let Err(retry_after_ms) = self.consume_stop_token(sender_user_id, now) {
            return Err(SoundboardDropReason::StopRateLimited { retry_after_ms });
        }

        self.prune_active_plays(now);
        match signal {
            SoundboardStopSignal::All => {
                self.active_plays
                    .retain(|_, record| record.owner_user_id != sender_user_id);
                Ok(AcceptedSoundboardStop {
                    sender_user_id: sender_user_id.to_owned(),
                    play_id: None,
                    all_for_sender: true,
                })
            }
            SoundboardStopSignal::PlayId(play_id) => {
                let authorized = match self.active_plays.get(&play_id) {
                    Some(record) => {
                        record.owner_user_id == sender_user_id || ctx.sender_can_redact_other
                    }
                    None => ctx.sender_can_redact_other,
                };
                if !authorized {
                    return Err(SoundboardDropReason::StopUnauthorized);
                }
                self.active_plays.remove(&play_id);
                Ok(AcceptedSoundboardStop {
                    sender_user_id: sender_user_id.to_owned(),
                    play_id: Some(play_id),
                    all_for_sender: false,
                })
            }
        }
    }

    fn consume_stop_token(
        &mut self,
        sender_user_id: &str,
        now: Instant,
    ) -> std::result::Result<(), u64> {
        prune_sender_buckets(&mut self.stop_buckets, now);
        let bucket = self
            .stop_buckets
            .entry(sender_user_id.to_owned())
            .or_insert_with(|| GcraBucket::new(now));
        bucket.try_consume(now, STOP_REFILL_INTERVAL, STOP_BURST_TOKENS)
    }

    fn prune_active_plays(&mut self, now: Instant) {
        self.active_plays
            .retain(|_, record| record.expires_at > now);
    }

    fn record_active_play(&mut self, play_id: String, owner_user_id: String, now: Instant) -> bool {
        self.prune_active_plays(now);
        if let Some(existing) = self.active_plays.get(&play_id)
            && existing.owner_user_id != owner_user_id
        {
            return false;
        }
        // Every participant only has one active soundboard playback at a time, so replace any
        // previous active play for this owner without touching other participants' plays.
        self.active_plays.retain(|existing_id, record| {
            existing_id == &play_id || record.owner_user_id != owner_user_id
        });
        if !self.active_plays.contains_key(&play_id)
            && self.active_plays.len() >= MAX_ACTIVE_PLAYS
            && let Some(oldest_key) = self
                .active_plays
                .iter()
                .min_by_key(|(_, record)| record.expires_at)
                .map(|(key, _)| key.clone())
        {
            self.active_plays.remove(&oldest_key);
        }
        self.active_plays.insert(
            play_id,
            ActivePlayRecord {
                owner_user_id,
                expires_at: now + ACTIVE_PLAY_TTL,
            },
        );
        true
    }
}

fn prune_sender_buckets(buckets: &mut HashMap<String, GcraBucket>, now: Instant) {
    if buckets.len() < MAX_TRACKED_SENDERS {
        return;
    }
    buckets.retain(|_, bucket| now.saturating_duration_since(bucket.last_seen) < STALE_SENDER_TTL);
    while buckets.len() >= MAX_TRACKED_SENDERS {
        let Some(oldest) = buckets
            .iter()
            .min_by_key(|(_, bucket)| bucket.last_seen)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        buckets.remove(&oldest);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::soundboard::format_sha256_digest;

    fn sample_sha256() -> String {
        format_sha256_digest(b"OggS-soundboard-test-bytes")
    }

    fn member_ctx<'a>(user_id: &'a str, power_level: UserPowerLevel) -> IncomingPlayContext<'a> {
        IncomingPlayContext {
            session_is_encrypted: true,
            encryption_type: EncryptionType::Gcm,
            sender_user_id: Some(user_id),
            sender_is_joined_member: true,
            sender_power_level: power_level,
        }
    }

    fn stop_ctx<'a>(user_id: &'a str, can_redact_other: bool) -> IncomingStopContext<'a> {
        IncomingStopContext {
            session_is_encrypted: true,
            encryption_type: EncryptionType::Gcm,
            sender_user_id: Some(user_id),
            sender_is_joined_member: true,
            sender_can_redact_other: can_redact_other,
        }
    }

    #[test]
    fn bare_vanilla_msc4577_play_packet_parses_cleanly() {
        let raw = br#"{"url":"mxc://example.org/AbCdEf123","shortcode":"airhorn"}"#;
        let parsed = decode_play_signal(raw).expect("bare MSC4577 payload should parse");
        assert_eq!(parsed.mxc, "mxc://example.org/AbCdEf123");
        assert_eq!(parsed.shortcode, "airhorn");
        assert_eq!(parsed.body, "airhorn");
        assert_eq!(parsed.emoji, None);
        assert_eq!(parsed.sha256, None);
        assert_eq!(parsed.volume, 1.0);
        assert!(Uuid::parse_str(&parsed.play_id).is_ok());
    }

    #[test]
    fn outbound_play_signal_enforces_strict_wire_hygiene_and_omits_unit_volume() {
        let digest = sample_sha256();
        let unit_bytes = encode_play_signal(&SoundboardPlaySignal {
            url: "mxc://example.org/clip1".to_owned(),
            shortcode: "airhorn".to_owned(),
            play_id: "play-123".to_owned(),
            body: Some("Air\nHorn\x07".to_owned()),
            emoji: Some("📣".to_owned()),
            sha256: Some(digest.clone()),
            volume: 1.0,
        })
        .expect("encode unit-volume trigger");
        let unit_json: Value = serde_json::from_slice(&unit_bytes).expect("valid JSON");
        let obj = unit_json.as_object().expect("JSON object");

        assert_eq!(obj["url"], json!("mxc://example.org/clip1"));
        assert_eq!(obj["shortcode"], json!("airhorn"));
        assert_eq!(obj[SOUNDBOARD_EXT_PLAY_ID], json!("play-123"));
        assert_eq!(obj[SOUNDBOARD_EXT_BODY], json!("AirHorn"));
        assert_eq!(obj[SOUNDBOARD_EXT_EMOJI], json!("📣"));
        assert_eq!(obj[SOUNDBOARD_EXT_SHA256], json!(digest));
        // Volume == 1.0 must be omitted.
        assert!(!obj.contains_key(SOUNDBOARD_EXT_VOLUME));
        // Forbidden metadata fields must never be emitted.
        for forbidden in [
            "sender",
            "source_room_id",
            "pack_key",
            "duration_ms",
            "emoji_url",
            "com.tungstn.soundboard.emoji_url",
        ] {
            assert!(!obj.contains_key(forbidden), "must omit {forbidden}");
        }

        // Attenuated volume IS emitted and clamped.
        let attenuated_bytes = encode_play_signal(&SoundboardPlaySignal {
            url: "mxc://example.org/clip1".to_owned(),
            shortcode: "airhorn".to_owned(),
            play_id: "play-124".to_owned(),
            body: None,
            emoji: None,
            sha256: None,
            volume: 0.75,
        })
        .expect("encode attenuated trigger");
        let attenuated_json: Value = serde_json::from_slice(&attenuated_bytes).expect("valid JSON");
        assert!(
            (attenuated_json[SOUNDBOARD_EXT_VOLUME]
                .as_f64()
                .expect("volume number")
                - 0.75)
                .abs()
                < 1e-6
        );

        // Boosting volume (> 1.0) clamps to 1.0 and is therefore omitted.
        let boosted_bytes = encode_play_signal(&SoundboardPlaySignal {
            url: "mxc://example.org/clip1".to_owned(),
            shortcode: "airhorn".to_owned(),
            play_id: "play-125".to_owned(),
            body: None,
            emoji: None,
            sha256: None,
            volume: 2.5,
        })
        .expect("encode boosted trigger");
        let boosted_json: Value = serde_json::from_slice(&boosted_bytes).expect("valid JSON");
        assert!(boosted_json.get(SOUNDBOARD_EXT_VOLUME).is_none());
    }

    #[test]
    fn decode_play_signal_rejects_oversized_and_sanitizes_hints() {
        let oversized = vec![b' '; MAX_PLAY_PACKET_BYTES + 1];
        assert!(decode_play_signal(&oversized).is_none());

        let invalid_url = br#"{"url":"https://evil.example/a.ogg","shortcode":"bad"}"#;
        assert!(decode_play_signal(invalid_url).is_none());

        let invalid_shortcode = br#"{"url":"mxc://example.org/a","shortcode":"bad space"}"#;
        assert!(decode_play_signal(invalid_shortcode).is_none());

        let dirty = json!({
            "url": "mxc://example.org/clean",
            "shortcode": "horn",
            "com.tungstn.soundboard.play_id": "  \x00\x1b  ",
            "com.tungstn.soundboard.body": format!("\x00{}", "A".repeat(50)),
            "com.tungstn.soundboard.emoji": "📣📣",
            "com.tungstn.soundboard.sha256": "base64:not-valid",
            "com.tungstn.soundboard.volume": 999.0,
        });
        let parsed = decode_play_signal(&serde_json::to_vec(&dirty).expect("serialize dirty"))
            .expect("dirty optional hints should sanitize instead of rejecting");
        assert!(Uuid::parse_str(&parsed.play_id).is_ok());
        assert_eq!(parsed.body.chars().count(), 32);
        assert_eq!(parsed.emoji, None);
        assert_eq!(parsed.sha256, None);
        assert_eq!(parsed.volume, 1.0);

        let huge_neg_vol = json!({
            "url": "mxc://example.org/clean",
            "shortcode": "horn",
            "com.tungstn.soundboard.volume": -1e300,
        });
        let parsed_neg = decode_play_signal(
            &serde_json::to_vec(&huge_neg_vol).expect("serialize huge negative volume"),
        )
        .expect("parses");
        assert_eq!(parsed_neg.volume, 0.0);
    }

    #[test]
    fn stop_signal_codec_handles_play_id_all_and_rejects_ambiguous_or_oversized() {
        let encoded_id = encode_stop_signal(&SoundboardStopSignal::PlayId("play-1".to_owned()))
            .expect("encode play_id stop");
        assert_eq!(
            decode_stop_signal(&encoded_id),
            Some(SoundboardStopSignal::PlayId("play-1".to_owned()))
        );

        let encoded_all =
            encode_stop_signal(&SoundboardStopSignal::All).expect("encode stop-all signal");
        assert_eq!(
            decode_stop_signal(&encoded_all),
            Some(SoundboardStopSignal::All)
        );

        // Reject empty, ambiguous, all:false, or oversized packets.
        assert!(decode_stop_signal(b"{}").is_none());
        assert!(decode_stop_signal(br#"{"all":false}"#).is_none());
        assert!(decode_stop_signal(br#"{"play_id":"p1","all":true}"#).is_none());
        assert!(decode_stop_signal(br#"{"play_id":"p1","all":false}"#).is_none());
        assert!(decode_stop_signal(br#"{"play_id":"   "}"#).is_none());
        let oversized = vec![b' '; MAX_STOP_PACKET_BYTES + 1];
        assert!(decode_stop_signal(&oversized).is_none());
    }

    #[test]
    fn enforcement_engine_enforces_fail_closed_e2ee_and_authenticated_membership() {
        let mut engine = SoundboardEnforcementEngine::default();
        let now = Instant::now();
        let signal = decode_play_signal(br#"{"url":"mxc://example.org/a","shortcode":"horn"}"#)
            .expect("valid signal");

        // Plaintext in encrypted session MUST drop.
        assert_eq!(
            engine.evaluate_incoming_play(
                IncomingPlayContext {
                    session_is_encrypted: true,
                    encryption_type: EncryptionType::None,
                    sender_user_id: Some("@alice:example.org"),
                    sender_is_joined_member: true,
                    sender_power_level: UserPowerLevel::Int(0.into()),
                },
                signal.clone(),
                now,
            ),
            Err(SoundboardDropReason::UnencryptedInEncryptedSession)
        );

        // Unauthenticated / unrecognized sender MUST drop.
        assert_eq!(
            engine.evaluate_incoming_play(
                IncomingPlayContext {
                    session_is_encrypted: true,
                    encryption_type: EncryptionType::Gcm,
                    sender_user_id: None,
                    sender_is_joined_member: true,
                    sender_power_level: UserPowerLevel::Int(0.into()),
                },
                signal.clone(),
                now,
            ),
            Err(SoundboardDropReason::UnauthenticatedSender)
        );

        // Non-member sender MUST drop.
        assert_eq!(
            engine.evaluate_incoming_play(
                IncomingPlayContext {
                    session_is_encrypted: true,
                    encryption_type: EncryptionType::Gcm,
                    sender_user_id: Some("@intruder:evil.org"),
                    sender_is_joined_member: false,
                    sender_power_level: UserPowerLevel::Int(0.into()),
                },
                signal.clone(),
                now,
            ),
            Err(SoundboardDropReason::NonMemberSender)
        );

        // Valid encrypted joined member passes.
        let accepted = engine
            .evaluate_incoming_play(
                member_ctx("@alice:example.org", UserPowerLevel::Int(0.into())),
                signal,
                now,
            )
            .expect("valid encrypted member should pass");
        assert_eq!(accepted.sender_user_id, "@alice:example.org");

        // Unencrypted session allows EncryptionType::None (with its own play_id).
        let bob_signal = decode_play_signal(br#"{"url":"mxc://example.org/a","shortcode":"horn"}"#)
            .expect("valid signal");
        let unencrypted_ok = engine.evaluate_incoming_play(
            IncomingPlayContext {
                session_is_encrypted: false,
                encryption_type: EncryptionType::None,
                sender_user_id: Some("@bob:example.org"),
                sender_is_joined_member: true,
                sender_power_level: UserPowerLevel::Int(0.into()),
            },
            bob_signal,
            now,
        );
        assert!(unencrypted_ok.is_ok());
    }

    #[test]
    fn enforcement_engine_enforces_room_policy_and_parent_space_allowlist() {
        let now = Instant::now();
        let mut engine = SoundboardEnforcementEngine::new(RoomSoundboardPolicy {
            version: 1,
            enabled: false,
            allow_external_sounds: true,
            play_power_level: 0,
        });
        let signal = decode_play_signal(br#"{"url":"mxc://example.org/room","shortcode":"horn"}"#)
            .expect("valid");

        assert_eq!(
            engine.evaluate_incoming_play(
                member_ctx("@alice:example.org", UserPowerLevel::Int(100.into())),
                signal.clone(),
                now,
            ),
            Err(SoundboardDropReason::PolicyDisabled)
        );

        // Enable with play_power_level = 50 and external sounds disabled.
        engine.set_policy(RoomSoundboardPolicy {
            version: 1,
            enabled: true,
            allow_external_sounds: false,
            play_power_level: 50,
        });
        engine.set_local_packs(
            HashSet::from([
                "mxc://example.org/room".to_owned(),
                "mxc://example.org/space".to_owned(),
            ]),
            HashMap::from([(
                "mxc://example.org/room".to_owned(),
                LocalSoundMetadata {
                    body: Some("Room Airhorn".to_owned()),
                    emoji: Some("📯".to_owned()),
                    volume: 0.6,
                    sha256: Some(sample_sha256()),
                },
            )]),
        );

        // Low-PL user blocked.
        assert_eq!(
            engine.evaluate_incoming_play(
                member_ctx("@low:example.org", UserPowerLevel::Int(25.into())),
                signal.clone(),
                now,
            ),
            Err(SoundboardDropReason::InsufficientPowerLevel)
        );

        // Room MXC allowed for sufficient PL and prefers local metadata over wire hints.
        let room_ok = engine
            .evaluate_incoming_play(
                member_ctx("@mod:example.org", UserPowerLevel::Int(50.into())),
                signal,
                now,
            )
            .expect("mod should pass for room MXC");
        assert_eq!(room_ok.body, "Room Airhorn");
        assert_eq!(room_ok.emoji.as_deref(), Some("📯"));
        assert!((room_ok.volume - 0.6).abs() < 1e-6);
        assert_eq!(room_ok.sha256, Some(sample_sha256()));

        // Parent Space MXC allowed for UserPowerLevel::Infinite (room v12 creator).
        let space_signal =
            decode_play_signal(br#"{"url":"mxc://example.org/space","shortcode":"gong"}"#)
                .expect("valid");
        assert!(
            engine
                .evaluate_incoming_play(
                    member_ctx("@creator:example.org", UserPowerLevel::Infinite),
                    space_signal,
                    now,
                )
                .is_ok()
        );

        // External MXC blocked even for Infinite creator when allow_external_sounds == false.
        let ext_signal =
            decode_play_signal(br#"{"url":"mxc://example.org/external","shortcode":"ext"}"#)
                .expect("valid");
        assert_eq!(
            engine.evaluate_incoming_play(
                member_ctx("@creator:example.org", UserPowerLevel::Infinite),
                ext_signal,
                now + Duration::from_secs(2),
            ),
            Err(SoundboardDropReason::ExternalSoundDisallowed)
        );
    }

    #[test]
    fn plays_have_no_cooldown_and_replace_only_same_participant_active_play() {
        let base = Instant::now();
        let mut engine = SoundboardEnforcementEngine::new(RoomSoundboardPolicy::default());
        let alice_ctx = member_ctx("@alice:example.org", UserPowerLevel::Int(0.into()));
        let bob_ctx = member_ctx("@bob:example.org", UserPowerLevel::Int(0.into()));

        let make_signal = |play_id: &str| {
            let raw = json!({
                "url": "mxc://example.org/a",
                "shortcode": "horn",
                "com.tungstn.soundboard.play_id": play_id,
            });
            decode_play_signal(&serde_json::to_vec(&raw).expect("serialize")).expect("valid")
        };

        // Bob starts a play that must remain tracked while Alice spams back-to-back triggers.
        assert!(
            engine
                .evaluate_incoming_play(bob_ctx, make_signal("bob-1"), base)
                .is_ok()
        );

        // Rapid zero-delay inbound and local plays are never blocked by cooldown, and one
        // spamming participant cannot exceed 1 active play slot or evict Bob's record.
        for index in 0..(MAX_ACTIVE_PLAYS + 16) {
            assert!(
                engine
                    .check_local_play_policy(UserPowerLevel::Int(0.into()), "mxc://example.org/a")
                    .is_ok()
            );
            let play_id = format!("alice-{index}");
            assert!(
                engine
                    .evaluate_incoming_play(alice_ctx, make_signal(&play_id), base)
                    .is_ok(),
                "back-to-back play {index} must not be rate-limited"
            );
        }

        // Only Alice's latest play and Bob's active play remain tracked (1 per participant).
        assert_eq!(engine.active_plays.len(), 2);
        let latest_alice = format!("alice-{}", MAX_ACTIVE_PLAYS + 15);
        assert!(engine.active_plays.contains_key(&latest_alice));
        assert!(engine.active_plays.contains_key("bob-1"));
        assert!(!engine.active_plays.contains_key("alice-0"));

        // Alice can stop her latest play, cannot stop Bob's play, and prior replaced play is gone.
        assert_eq!(
            engine.evaluate_incoming_stop(
                stop_ctx("@alice:example.org", false),
                SoundboardStopSignal::PlayId("alice-0".to_owned()),
                base,
            ),
            Err(SoundboardDropReason::StopUnauthorized)
        );
        assert_eq!(
            engine.evaluate_incoming_stop(
                stop_ctx("@alice:example.org", false),
                SoundboardStopSignal::PlayId("bob-1".to_owned()),
                base,
            ),
            Err(SoundboardDropReason::StopUnauthorized)
        );
        assert!(
            engine
                .evaluate_incoming_stop(
                    stop_ctx("@alice:example.org", false),
                    SoundboardStopSignal::PlayId(latest_alice),
                    base,
                )
                .is_ok()
        );
        // Bob still owns his play.
        assert!(
            engine
                .evaluate_incoming_stop(
                    stop_ctx("@bob:example.org", false),
                    SoundboardStopSignal::PlayId("bob-1".to_owned()),
                    base,
                )
                .is_ok()
        );
    }

    #[test]
    fn stop_bucket_still_rate_limits_excessive_stop_packets() {
        let base = Instant::now();
        let mut engine = SoundboardEnforcementEngine::default();
        let ctx = stop_ctx("@alice:example.org", false);

        for _ in 0..STOP_BURST_TOKENS {
            assert!(
                engine
                    .evaluate_incoming_stop(ctx, SoundboardStopSignal::All, base)
                    .is_ok()
            );
        }

        assert_eq!(
            engine.evaluate_incoming_stop(ctx, SoundboardStopSignal::All, base),
            Err(SoundboardDropReason::StopRateLimited {
                retry_after_ms: STOP_REFILL_INTERVAL.as_millis() as u64,
            })
        );
    }

    #[test]
    fn stop_authorization_enforces_owner_or_moderator_and_scopes_all_to_sender() {
        let now = Instant::now();
        let mut engine = SoundboardEnforcementEngine::default();
        let play_payload = json!({
            "url": "mxc://example.org/clip",
            "shortcode": "horn",
            "com.tungstn.soundboard.play_id": "alice-play-1",
        });
        let signal =
            decode_play_signal(&serde_json::to_vec(&play_payload).expect("serialize play payload"))
                .expect("decode play payload");
        engine
            .evaluate_incoming_play(
                member_ctx("@alice:example.org", UserPowerLevel::Int(0.into())),
                signal,
                now,
            )
            .expect("alice play accepted");

        // Non-moderator @bob CANNOT stop @alice's play_id.
        assert_eq!(
            engine.evaluate_incoming_stop(
                stop_ctx("@bob:example.org", false),
                SoundboardStopSignal::PlayId("alice-play-1".to_owned()),
                now + Duration::from_millis(50),
            ),
            Err(SoundboardDropReason::StopUnauthorized)
        );

        // Non-moderator @bob CANNOT stop an unknown play_id.
        assert_eq!(
            engine.evaluate_incoming_stop(
                stop_ctx("@bob:example.org", false),
                SoundboardStopSignal::PlayId("unknown-play-99".to_owned()),
                now + Duration::from_millis(100),
            ),
            Err(SoundboardDropReason::StopUnauthorized)
        );

        // Owner @alice CAN stop own play_id.
        let own_stop = engine
            .evaluate_incoming_stop(
                stop_ctx("@alice:example.org", false),
                SoundboardStopSignal::PlayId("alice-play-1".to_owned()),
                now + Duration::from_millis(150),
            )
            .expect("owner stop should succeed");
        assert_eq!(own_stop.sender_user_id, "@alice:example.org");
        assert_eq!(own_stop.play_id.as_deref(), Some("alice-play-1"));
        assert!(!own_stop.all_for_sender);

        // Record another play by @alice, then moderator @mod stops it.
        engine.register_local_play(
            "alice-play-2".to_owned(),
            "@alice:example.org".to_owned(),
            now + Duration::from_millis(500),
        );
        let mod_stop = engine
            .evaluate_incoming_stop(
                stop_ctx("@mod:example.org", true),
                SoundboardStopSignal::PlayId("alice-play-2".to_owned()),
                now + Duration::from_millis(550),
            )
            .expect("moderator stop should succeed");
        assert_eq!(mod_stop.sender_user_id, "@mod:example.org");
        assert_eq!(mod_stop.play_id.as_deref(), Some("alice-play-2"));

        // Moderator can also stop an unknown play_id (e.g., race/late arrival).
        assert!(
            engine
                .evaluate_incoming_stop(
                    stop_ctx("@mod:example.org", true),
                    SoundboardStopSignal::PlayId("late-play-3".to_owned()),
                    now + Duration::from_millis(600),
                )
                .is_ok()
        );

        // `{ "all": true }` is strictly scoped to the sender and leaves other users' plays intact.
        engine.register_local_play(
            "alice-play-3".to_owned(),
            "@alice:example.org".to_owned(),
            now + Duration::from_millis(700),
        );
        engine.register_local_play(
            "bob-play-1".to_owned(),
            "@bob:example.org".to_owned(),
            now + Duration::from_millis(700),
        );
        let bob_all = engine
            .evaluate_incoming_stop(
                stop_ctx("@bob:example.org", false),
                SoundboardStopSignal::All,
                now + Duration::from_millis(750),
            )
            .expect("sender stop-all should succeed");
        assert_eq!(bob_all.sender_user_id, "@bob:example.org");
        assert_eq!(bob_all.play_id, None);
        assert!(bob_all.all_for_sender);
        // @alice's play is still tracked (so @bob still cannot stop it by play_id).
        assert_eq!(
            engine.evaluate_incoming_stop(
                stop_ctx("@bob:example.org", false),
                SoundboardStopSignal::PlayId("alice-play-3".to_owned()),
                now + Duration::from_millis(800),
            ),
            Err(SoundboardDropReason::StopUnauthorized)
        );
    }

    #[test]
    fn local_stop_preserves_active_play_until_publish_is_committed() {
        let now = Instant::now();
        let mut engine = SoundboardEnforcementEngine::default();
        let signal = SoundboardStopSignal::PlayId("alice-local-1".to_owned());

        engine.register_local_play(
            "alice-local-1".to_owned(),
            "@alice:example.org".to_owned(),
            now,
        );

        // Non-moderator @bob cannot validate stopping @alice's clip.
        assert!(
            engine
                .validate_local_stop(
                    "@bob:example.org",
                    false,
                    &signal,
                    now + Duration::from_millis(20),
                )
                .is_err()
        );

        // Owner @alice validates stop; simulating a transient publish failure (no commit)
        // keeps the play tracked so a retry still succeeds for a non-moderator owner.
        assert!(
            engine
                .validate_local_stop(
                    "@alice:example.org",
                    false,
                    &signal,
                    now + Duration::from_millis(50),
                )
                .is_ok()
        );
        assert!(
            engine
                .validate_local_stop(
                    "@alice:example.org",
                    false,
                    &signal,
                    now + Duration::from_millis(100),
                )
                .is_ok()
        );

        // After publish succeeds, commit removes it from active plays.
        engine.commit_local_stop(
            "@alice:example.org",
            &signal,
            now + Duration::from_millis(120),
        );
        assert!(
            engine
                .validate_local_stop(
                    "@alice:example.org",
                    false,
                    &signal,
                    now + Duration::from_millis(150),
                )
                .is_err()
        );
    }

    #[test]
    fn cross_user_play_id_collision_is_dropped_and_preserves_original_owner() {
        let now = Instant::now();
        let mut engine = SoundboardEnforcementEngine::default();
        let play_payload = |shortcode: &str| {
            let raw = json!({
                "url": "mxc://example.org/clip",
                "shortcode": shortcode,
                "com.tungstn.soundboard.play_id": "play-1",
            });
            decode_play_signal(&serde_json::to_vec(&raw).expect("serialize play payload"))
                .expect("decode play payload")
        };

        // Alice starts "play-1".
        let accepted = engine
            .evaluate_incoming_play(
                member_ctx("@alice:example.org", UserPowerLevel::Int(0.into())),
                play_payload("airhorn"),
                now,
            )
            .expect("alice play-1 should be accepted");
        assert_eq!(accepted.sender_user_id, "@alice:example.org");
        assert_eq!(accepted.play_id, "play-1");

        // Non-moderator Mallory sends a spoofed play trigger reusing "play-1" -> must drop!
        assert_eq!(
            engine.evaluate_incoming_play(
                member_ctx("@mallory:example.org", UserPowerLevel::Int(0.into())),
                play_payload("hijack"),
                now + Duration::from_millis(50),
            ),
            Err(SoundboardDropReason::PlayIdCollision)
        );

        // Defensive record_active_play check also refuses cross-user overwrite.
        assert!(!engine.record_active_play(
            "play-1".to_owned(),
            "@mallory:example.org".to_owned(),
            now + Duration::from_millis(60),
        ));

        // Mallory's stop for "play-1" is still rejected because Alice remains the owner.
        assert_eq!(
            engine.evaluate_incoming_stop(
                stop_ctx("@mallory:example.org", false),
                SoundboardStopSignal::PlayId("play-1".to_owned()),
                now + Duration::from_millis(100),
            ),
            Err(SoundboardDropReason::StopUnauthorized)
        );

        // Alice's own stop for "play-1" succeeds.
        let alice_stop = engine
            .evaluate_incoming_stop(
                stop_ctx("@alice:example.org", false),
                SoundboardStopSignal::PlayId("play-1".to_owned()),
                now + Duration::from_millis(150),
            )
            .expect("alice owner stop should succeed");
        assert_eq!(alice_stop.sender_user_id, "@alice:example.org");
        assert_eq!(alice_stop.play_id.as_deref(), Some("play-1"));
    }

    #[test]
    fn local_pack_match_ignores_untrusted_wire_sha256_under_no_external_policy() {
        let now = Instant::now();
        let mut engine = SoundboardEnforcementEngine::new(RoomSoundboardPolicy {
            version: 1,
            enabled: true,
            allow_external_sounds: false,
            play_power_level: 0,
        });

        let external_digest = format_sha256_digest(b"OggS-external-attacker-audio");
        let local_digest = format_sha256_digest(b"OggS-trusted-room-audio");
        engine.set_local_packs(
            HashSet::from([
                "mxc://example.org/room-no-hash".to_owned(),
                "mxc://example.org/room-with-hash".to_owned(),
            ]),
            HashMap::from([
                (
                    "mxc://example.org/room-no-hash".to_owned(),
                    LocalSoundMetadata {
                        body: Some("Room Clip".to_owned()),
                        emoji: None,
                        volume: 0.8,
                        sha256: None,
                    },
                ),
                (
                    "mxc://example.org/room-with-hash".to_owned(),
                    LocalSoundMetadata {
                        body: Some("Hashed Room Clip".to_owned()),
                        emoji: None,
                        volume: 1.0,
                        sha256: Some(local_digest.clone()),
                    },
                ),
            ]),
        );

        // Matched local pack entry WITHOUT sha256 must NOT adopt untrusted wire sha256.
        let spoofed_no_hash = decode_play_signal(
            &serde_json::to_vec(&json!({
                "url": "mxc://example.org/room-no-hash",
                "shortcode": "room",
                "com.tungstn.soundboard.play_id": "local-no-hash",
                "com.tungstn.soundboard.sha256": external_digest,
            }))
            .expect("serialize"),
        )
        .expect("decode");
        let accepted_no_hash = engine
            .evaluate_incoming_play(
                member_ctx("@alice:example.org", UserPowerLevel::Int(0.into())),
                spoofed_no_hash,
                now,
            )
            .expect("local room clip allowed");
        assert_eq!(accepted_no_hash.sha256, None);

        // Matched local pack entry WITH sha256 always uses local sha256, never wire sha256.
        let spoofed_with_hash = decode_play_signal(
            &serde_json::to_vec(&json!({
                "url": "mxc://example.org/room-with-hash",
                "shortcode": "hashed",
                "com.tungstn.soundboard.play_id": "local-with-hash",
                "com.tungstn.soundboard.sha256": external_digest,
            }))
            .expect("serialize"),
        )
        .expect("decode");
        let accepted_with_hash = engine
            .evaluate_incoming_play(
                member_ctx("@alice:example.org", UserPowerLevel::Int(0.into())),
                spoofed_with_hash,
                now + Duration::from_secs(1),
            )
            .expect("hashed local room clip allowed");
        assert_eq!(
            accepted_with_hash.sha256.as_deref(),
            Some(local_digest.as_str())
        );
    }

    #[test]
    fn compat_pcm_base64_validates_roundtrip_alignment_and_size_bounds() {
        use base64::Engine as _;

        // Valid stereo 48 kHz i16 PCM round-trips accurately (even with whitespace).
        let samples: Vec<i16> = vec![0, -1, 16_384, -16_384, i16::MAX, i16::MIN];
        let mut bytes = Vec::with_capacity(samples.len() * 2);
        for sample in &samples {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let decoded = decode_compat_pcm_i16_base64(&format!("  {encoded}\n"))
            .expect("valid compat PCM should decode");
        assert_eq!(decoded, samples);

        // Empty or whitespace-only payload is rejected.
        assert!(decode_compat_pcm_i16_base64("").is_err());
        assert!(decode_compat_pcm_i16_base64("   ").is_err());

        // Invalid base64 is rejected.
        assert!(decode_compat_pcm_i16_base64("not!valid@base64").is_err());

        // Misaligned payload (not a multiple of 4 bytes = stereo i16 frame) is rejected.
        let misaligned = base64::engine::general_purpose::STANDARD.encode([1u8, 2u8]);
        assert!(decode_compat_pcm_i16_base64(&misaligned).is_err());

        // Payload exceeding 15s stereo 48 kHz cap is rejected before decoding.
        let oversized_b64 = "A".repeat((SOUNDBOARD_COMPAT_MAX_PCM_BYTES / 3) * 4 + 8);
        let err = decode_compat_pcm_i16_base64(&oversized_b64)
            .expect_err("oversized compat PCM must be rejected");
        assert!(
            matches!(
                err,
                CoreError::Soundboard {
                    code: SoundboardErrorCode::PayloadTooLarge,
                    ..
                }
            ),
            "expected PayloadTooLarge, got {err:?}"
        );
    }
}
