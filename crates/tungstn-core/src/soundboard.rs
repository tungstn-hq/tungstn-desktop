//! MSC4577 & Tungstn soundboard domain constants, validators, and Matrix JSON codecs.
//!
//! Readers support both unstable `moe.crafty.*` and stable `m.*` MSC4577 identifiers
//! (with strict stable-over-unstable precedence). Writers route through
//! [`ACTIVE_SOUNDBOARD_WRITE_PROTOCOL`], which stays on [`SoundboardWriteProtocol::UnstableOnly`]
//! until MSC4577 completes Matrix FCP.

use std::collections::{BTreeMap, HashMap, HashSet};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use matrix_sdk::ruma::{RoomId, events::room::EncryptedFile};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tungstn_ipc_types::{
    PersonalSoundboardVaultStatus, RoomSoundboardPolicy, SoundboardEntranceRef,
    SoundboardFavoriteRef, SoundboardItem, SoundboardPack, SoundboardPackScope,
    SoundboardPreferences, SubscribedSoundboardPackRef,
};
use unicode_segmentation::UnicodeSegmentation;

use crate::error::{CoreError, Result, SoundboardErrorCode};
use crate::media::validated_mxc;

// ── Wire Identifiers & MSC4577 Stabilization Cutover ─────────────────────────

/// Unstable MSC4577 room, Space, and Personal Vault soundboard pack state event type.
pub const ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE: &str = "moe.crafty.room_soundboard";
/// Stable MSC4577 room, Space, and Personal Vault soundboard pack state event type.
pub const ROOM_SOUNDBOARD_EVENT_TYPE_STABLE: &str = "m.room.soundboard";
/// Event types read for soundboard packs, ordered by precedence (stable wins over unstable).
pub const ROOM_SOUNDBOARD_READ_EVENT_TYPES: &[&str] = &[
    ROOM_SOUNDBOARD_EVENT_TYPE_STABLE,
    ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
];

/// Unstable MSC4577 global account data indexing personal vault and subscribed room packs.
pub const SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE: &str = "moe.crafty.soundboard_rooms";
/// Stable MSC4577 global account data indexing personal vault and subscribed room packs.
pub const SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE: &str = "m.soundboard.rooms";
/// Global account data event types read for pack subscriptions (stable and unstable merged).
pub const SOUNDBOARD_ROOMS_READ_EVENT_TYPES: &[&str] = &[
    SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE,
    SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE,
];

/// Unstable MSC4577 reliable E2EE LiveKit data topic for soundboard play triggers.
pub const SOUNDBOARD_PLAY_TOPIC_UNSTABLE: &str = "moe.crafty.soundboard";
/// Stable MSC4577 reliable E2EE LiveKit data topic for soundboard play triggers.
pub const SOUNDBOARD_PLAY_TOPIC_STABLE: &str = "m.soundboard.play";
/// LiveKit data topics accepted for incoming soundboard play triggers.
pub const SOUNDBOARD_PLAY_READ_TOPICS: &[&str] =
    &[SOUNDBOARD_PLAY_TOPIC_STABLE, SOUNDBOARD_PLAY_TOPIC_UNSTABLE];

/// Centralized MSC4577 write-cutover switch.
///
/// Per Matrix's Unstable Prefix Policy, writers MUST continue writing unstable `moe.crafty.*`
/// identifiers ([`Self::UnstableOnly`]) until MSC4577 completes FCP and merges.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SoundboardWriteProtocol {
    UnstableOnly,
    DualWrite,
    StableOnly,
}

/// Active MSC4577 write protocol for the build (pre-FCP default: [`SoundboardWriteProtocol::UnstableOnly`]).
pub const ACTIVE_SOUNDBOARD_WRITE_PROTOCOL: SoundboardWriteProtocol =
    SoundboardWriteProtocol::UnstableOnly;

impl SoundboardWriteProtocol {
    /// State event type(s) written for room, Space, and personal vault soundboard packs.
    pub const fn room_soundboard_write_event_types(self) -> &'static [&'static str] {
        match self {
            Self::UnstableOnly => &[ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE],
            Self::DualWrite => &[
                ROOM_SOUNDBOARD_EVENT_TYPE_STABLE,
                ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
            ],
            Self::StableOnly => &[ROOM_SOUNDBOARD_EVENT_TYPE_STABLE],
        }
    }

    /// Global account data event type(s) written for subscribed and personal pack indices.
    pub const fn soundboard_rooms_write_event_types(self) -> &'static [&'static str] {
        match self {
            Self::UnstableOnly => &[SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE],
            Self::DualWrite => &[
                SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE,
                SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE,
            ],
            Self::StableOnly => &[SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE],
        }
    }

    /// LiveKit data topic used when publishing soundboard play triggers.
    pub const fn play_write_topic(self) -> &'static str {
        match self {
            Self::UnstableOnly | Self::DualWrite => SOUNDBOARD_PLAY_TOPIC_UNSTABLE,
            Self::StableOnly => SOUNDBOARD_PLAY_TOPIC_STABLE,
        }
    }

    /// Primary room soundboard pack state event type for this write mode.
    pub const fn primary_room_soundboard_event_type(self) -> &'static str {
        match self {
            Self::UnstableOnly => ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
            Self::DualWrite | Self::StableOnly => ROOM_SOUNDBOARD_EVENT_TYPE_STABLE,
        }
    }

    /// Primary global account data pack-index event type for this write mode.
    pub const fn primary_soundboard_rooms_event_type(self) -> &'static str {
        match self {
            Self::UnstableOnly => SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE,
            Self::DualWrite | Self::StableOnly => SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE,
        }
    }
}

/// Active room, Space, and Personal Vault soundboard pack state event (`state_key` = pack slug).
pub const ROOM_SOUNDBOARD_EVENT_TYPE: &str =
    ACTIVE_SOUNDBOARD_WRITE_PROTOCOL.primary_room_soundboard_event_type();
/// Active global account data indexing personal vault packs and subscribed room packs.
pub const SOUNDBOARD_ROOMS_EVENT_TYPE: &str =
    ACTIVE_SOUNDBOARD_WRITE_PROTOCOL.primary_soundboard_rooms_event_type();
/// Active reliable E2EE LiveKit data topic for MSC4577 soundboard play triggers.
pub const SOUNDBOARD_PLAY_TOPIC: &str = ACTIVE_SOUNDBOARD_WRITE_PROTOCOL.play_write_topic();
/// Reliable E2EE LiveKit data topic for Tungstn soundboard stop signals.
pub const SOUNDBOARD_STOP_TOPIC: &str = "com.tungstn.soundboard.stop";
/// Global account data pointer identifying the user's hidden personal soundboard vault room(s).
pub const PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE: &str = "com.tungstn.soundboard.personal_rooms";
/// Room moderation policy state event (`state_key` = `""`).
pub const ROOM_SOUNDBOARD_POLICY_EVENT_TYPE: &str = "com.tungstn.soundboard.policy";
/// Global account data storing synced favorites and entrance sounds.
pub const SOUNDBOARD_PREFERENCES_EVENT_TYPE: &str = "com.tungstn.soundboard.preferences";

/// Extension key on sound entries / wire triggers for a single Unicode emoji grapheme.
pub const SOUNDBOARD_EXT_EMOJI: &str = "com.tungstn.soundboard.emoji";
/// Extension key on sound entries for a custom `mxc://` emoji icon.
pub const SOUNDBOARD_EXT_EMOJI_URL: &str = "com.tungstn.soundboard.emoji_url";
/// Extension key on sound entries / wire triggers for attenuation-only gain (`[0.0, 1.0]`).
pub const SOUNDBOARD_EXT_VOLUME: &str = "com.tungstn.soundboard.volume";
/// Extension key on sound entries / wire triggers for `"base64:<digest>"` SHA-256 verification.
pub const SOUNDBOARD_EXT_SHA256: &str = "com.tungstn.soundboard.sha256";
/// Extension key on wire triggers for a unique play identifier.
pub const SOUNDBOARD_EXT_PLAY_ID: &str = "com.tungstn.soundboard.play_id";
/// Extension key on wire triggers for a cold-cache display-name hint.
pub const SOUNDBOARD_EXT_BODY: &str = "com.tungstn.soundboard.body";
/// Extension key on a personal vault pack pointing to its dedicated shareable Matrix room.
pub const SOUNDBOARD_EXT_SHARED_ROOM_ID: &str = "com.tungstn.soundboard.shared_room_id";

/// Returns `true` if `event_type` is either stable `m.room.soundboard` or unstable
/// `moe.crafty.room_soundboard`.
pub fn is_room_soundboard_event_type(event_type: &str) -> bool {
    ROOM_SOUNDBOARD_READ_EVENT_TYPES.contains(&event_type)
}

/// Returns `true` if `topic` is either stable `m.soundboard.play` or unstable
/// `moe.crafty.soundboard`.
pub fn is_soundboard_play_topic(topic: &str) -> bool {
    SOUNDBOARD_PLAY_READ_TOPICS.contains(&topic)
}

/// Merge stable (`m.room.soundboard`) and unstable (`moe.crafty.room_soundboard`) state maps
/// with strict stable-over-unstable precedence.
///
/// An explicit `{}` tombstone under `m.room.soundboard` overwrites any stale entry under
/// `moe.crafty.room_soundboard`, preventing deleted migrated packs from resurrecting.
pub fn merge_soundboard_state_maps(
    stable: HashMap<String, Map<String, Value>>,
    mut unstable: HashMap<String, Map<String, Value>>,
) -> HashMap<String, Map<String, Value>> {
    for (pack_key, content) in stable {
        unstable.insert(pack_key, content);
    }
    unstable
}

/// Resolve `m.soundboard.rooms` (`stable`) and `moe.crafty.soundboard_rooms` (`unstable`)
/// global account data with strict stable-over-unstable precedence.
///
/// Once `m.soundboard.rooms` exists (`Some(...)`), it is treated as authoritative — including
/// when `{"rooms": {}}` — so unsubscribing or deleting entries after migrating to stable never
/// resurrects stale subscriptions from `moe.crafty.soundboard_rooms`. Falls back to `unstable`
/// only when `stable` is absent (`None`).
pub fn merge_soundboard_rooms_account_data(
    stable: Option<Map<String, Value>>,
    unstable: Option<Map<String, Value>>,
) -> Map<String, Value> {
    if let Some(stable_map) = stable {
        return stable_map;
    }
    unstable.unwrap_or_default()
}

// ── Limits & Vault Constants ─────────────────────────────────────────────────

/// Hard client-side serialized `content` ceiling (48 KiB) leaving PDU headroom under 64 KiB.
pub const MAX_SOUNDBOARD_STATE_BYTES: usize = 49_152;
/// Creator upload file size limit (512 KiB).
pub const MAX_SOUNDBOARD_UPLOAD_BYTES: usize = 524_288;
/// Receiver streamed download file size limit (1 MiB, MSC4577).
pub const MAX_SOUNDBOARD_RECEIVE_BYTES: usize = 1_048_576;
/// Hard receiver playback cutoff duration (15 seconds, MSC4577).
pub const MAX_SOUNDBOARD_DURATION_MS: u32 = 15_000;

pub const MAX_CREATE_SHORTCODE_LEN: usize = 64;
pub const MAX_READ_SHORTCODE_BYTES: usize = 100;
pub const MIN_CREATE_BODY_CHARS: usize = 2;
pub const MAX_BODY_CHARS: usize = 32;
pub const MAX_EMOJI_UTF8_BYTES: usize = 16;
pub const MAX_SOUNDBOARD_SHARE_INVITES: usize = 50;

pub const PERSONAL_VAULT_ROOM_NAME: &str = "Personal Soundboard";
pub const PERSONAL_VAULT_ROOM_TOPIC: &str = "Personal Matrix soundboard packs (MSC4577). Leave only if you want to remove your personal soundboards.";
pub const PERSONAL_VAULT_LOW_PRIORITY_ORDER: f64 = 0.99;
pub const SHARED_SOUNDBOARD_ROOM_TOPIC: &str =
    "Shared Matrix soundboard pack (MSC4577). Join to subscribe to these sounds.";
/// Immutable `m.room.create.type` tag marking dedicated Tungstn shared soundboard pack rooms.
pub const SHARED_SOUNDBOARD_ROOM_TYPE: &str = "com.tungstn.soundboard.shared_pack";

// ── Validators & Sanitizers ──────────────────────────────────────────────────

/// Validate a shortcode or pack key on creation (`^[a-zA-Z0-9_-]{1,64}$`).
pub fn is_valid_create_shortcode(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_CREATE_SHORTCODE_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Validate a shortcode on read (`^[a-zA-Z0-9_-]+$` up to 100 UTF-8 bytes, MSC4577).
pub fn is_valid_read_shortcode(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_READ_SHORTCODE_BYTES
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Validate a pack `state_key` slug on creation (`^[a-zA-Z0-9_-]{1,64}$`).
pub fn is_valid_pack_key(value: &str) -> bool {
    is_valid_create_shortcode(value)
}

/// Derive a unique valid pack `state_key` slug from a display name.
pub fn slugify_pack_key(display_name: &str, existing: &HashSet<String>) -> String {
    let mut slug = String::new();
    let mut last_was_dash = false;
    for ch in display_name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            slug.push(ch.to_ascii_lowercase());
            last_was_dash = false;
        } else if !slug.is_empty() && !last_was_dash {
            slug.push('-');
            last_was_dash = true;
        }
        if slug.len() >= MAX_CREATE_SHORTCODE_LEN {
            break;
        }
    }
    let trimmed = slug.trim_matches('-');
    let base = if trimmed.is_empty() {
        "default"
    } else {
        trimmed
    };
    let base = &base[..base.len().min(MAX_CREATE_SHORTCODE_LEN)];

    if !existing.contains(base) {
        return base.to_owned();
    }

    let mut suffix: u32 = 2;
    loop {
        let suffix_str = format!("-{suffix}");
        let max_base_len = MAX_CREATE_SHORTCODE_LEN.saturating_sub(suffix_str.len());
        let prefix = base[..base.len().min(max_base_len)].trim_end_matches('-');
        let prefix = if prefix.is_empty() { "pack" } else { prefix };
        let candidate = format!("{prefix}{suffix_str}");
        if !existing.contains(&candidate) {
            return candidate;
        }
        suffix = suffix.saturating_add(1);
    }
}

/// Strip Unicode control characters and trim surrounding whitespace.
pub fn strip_control_chars(value: &str) -> String {
    value
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .to_owned()
}

/// Validate a display label (`body`) on sound creation (`2..=32` scalar chars).
pub fn validate_create_body(raw: &str) -> Result<String> {
    let cleaned = strip_control_chars(raw);
    let len = cleaned.chars().count();
    if !(MIN_CREATE_BODY_CHARS..=MAX_BODY_CHARS).contains(&len) {
        return Err(CoreError::msg(format!(
            "Soundboard label must be between {MIN_CREATE_BODY_CHARS} and {MAX_BODY_CHARS} characters"
        )));
    }
    Ok(cleaned)
}

/// Sanitize an optional display label (`body`) on read: strip controls and cap to 32 chars.
pub fn sanitize_optional_body(raw: Option<&str>) -> Option<String> {
    let cleaned = strip_control_chars(raw?);
    if cleaned.is_empty() {
        return None;
    }
    Some(cleaned.chars().take(MAX_BODY_CHARS).collect())
}

/// Sanitize an untrusted display label (`body`) with a shortcode fallback.
pub fn sanitize_read_body(raw: Option<&str>, fallback_shortcode: &str) -> String {
    sanitize_optional_body(raw).unwrap_or_else(|| fallback_shortcode.to_owned())
}

/// Validate a single extended grapheme cluster emoji (`<= 16` UTF-8 bytes, control chars stripped).
pub fn validate_emoji(raw: &str) -> Option<String> {
    let cleaned = strip_control_chars(raw);
    if cleaned.is_empty() || cleaned.len() > MAX_EMOJI_UTF8_BYTES {
        return None;
    }
    let mut graphemes = cleaned.graphemes(true);
    let _first = graphemes.next()?;
    if graphemes.next().is_some() {
        return None;
    }
    Some(cleaned)
}

/// Clamp a linear soundboard volume scalar strictly to `[0.0, 1.0]` (`NaN` -> `1.0`,
/// `-inf` -> `0.0`, `+inf` -> `1.0`).
pub fn clamp_soundboard_volume(volume: f32) -> f32 {
    if volume.is_nan() {
        1.0
    } else {
        volume.clamp(0.0, 1.0)
    }
}

/// Clamp a JSON `f64` volume scalar strictly to `[0.0, 1.0]` before narrowing to `f32`
/// (`NaN` -> `1.0`, `-1e300` -> `0.0`, `+1e300` -> `1.0`).
pub fn clamp_soundboard_volume_f64(volume: f64) -> f32 {
    if volume.is_nan() {
        1.0
    } else {
        volume.clamp(0.0, 1.0) as f32
    }
}

/// Format raw bytes as `"base64:<std-base64-sha256>"`.
pub fn format_sha256_digest(bytes: &[u8]) -> String {
    format!("base64:{}", STANDARD.encode(Sha256::digest(bytes)))
}

/// Parse and strictly validate a canonical `"base64:<44-char-std-base64>"` SHA-256 digest.
pub fn parse_sha256_digest(raw: &str) -> Option<[u8; 32]> {
    let encoded = raw.strip_prefix("base64:")?;
    if encoded.len() != 44 {
        return None;
    }
    let mut digest = [0u8; 32];
    if STANDARD.decode_slice(encoded, &mut digest).ok()? != digest.len() {
        return None;
    }
    // Reject non-canonical base64 padding bits.
    (STANDARD.encode(digest) == encoded).then_some(digest)
}

/// Verify that `bytes` matches an expected `"base64:<sha256>"` digest.
pub fn verify_sha256_digest(bytes: &[u8], expected: &str) -> bool {
    let Some(expected_digest) = parse_sha256_digest(expected) else {
        return false;
    };
    Sha256::digest(bytes).as_slice() == expected_digest
}

/// Lowercase 64-character hex encoding of a 32-byte SHA-256 digest.
pub fn sha256_digest_to_hex(digest: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

// ── State Size Guard & Pack JSON Codec (`moe.crafty.room_soundboard`) ────────

/// Verify serialized state event `content` fits inside the 48 KiB client-side PDU guard.
pub fn ensure_state_size_limit(content: &Map<String, Value>) -> Result<usize> {
    let len = serde_json::to_vec(content)?.len();
    if len > MAX_SOUNDBOARD_STATE_BYTES {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::StateLimitExceeded,
            format!(
                "Soundboard pack state exceeds the {MAX_SOUNDBOARD_STATE_BYTES}-byte limit ({len} bytes)"
            ),
        ));
    }
    Ok(len)
}

fn object_field(content: &mut Map<String, Value>, key: &str) -> Map<String, Value> {
    content
        .remove(key)
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn optional_trimmed_field(map: &Map<String, Value>, key: &str) -> Option<String> {
    let raw = map.get(key).and_then(Value::as_str)?;
    let cleaned = strip_control_chars(raw);
    (!cleaned.is_empty()).then_some(cleaned)
}

fn parse_sound_entry(shortcode: &str, value: &Value) -> Option<SoundboardItem> {
    if !is_valid_read_shortcode(shortcode) {
        return None;
    }
    let obj = value.as_object()?;
    let encrypted_file = obj.get("file").and_then(Value::as_object);

    let file_url = encrypted_file
        .and_then(|file| file.get("url"))
        .and_then(Value::as_str)
        .and_then(validated_mxc);
    let plain_url = obj
        .get("url")
        .and_then(Value::as_str)
        .and_then(validated_mxc);

    // When `file` carries a valid `mxc://` URL, readers prefer `file.url` over top-level `url`.
    // Drop malformed entries that have neither a valid `file.url` nor a valid top-level `url`.
    let has_encrypted_file = file_url.is_some();
    let url = file_url.or(plain_url)?.to_owned();

    let info = obj.get("info").and_then(Value::as_object);
    let mimetype = info
        .and_then(|info| info.get("mimetype"))
        .and_then(Value::as_str)
        .map(strip_control_chars)
        .filter(|value| !value.is_empty());
    let size = info
        .and_then(|info| info.get("size"))
        .and_then(Value::as_u64);
    let duration_ms = info
        .and_then(|info| info.get("duration"))
        .and_then(Value::as_u64);

    let emoji = obj
        .get(SOUNDBOARD_EXT_EMOJI)
        .and_then(Value::as_str)
        .and_then(validate_emoji);
    let emoji_url = obj
        .get(SOUNDBOARD_EXT_EMOJI_URL)
        .and_then(Value::as_str)
        .and_then(validated_mxc)
        .map(ToOwned::to_owned);
    let volume = obj
        .get(SOUNDBOARD_EXT_VOLUME)
        .and_then(Value::as_f64)
        .map(clamp_soundboard_volume_f64)
        .unwrap_or(1.0);
    let sha256 = obj
        .get(SOUNDBOARD_EXT_SHA256)
        .and_then(Value::as_str)
        .filter(|digest| parse_sha256_digest(digest).is_some())
        .map(ToOwned::to_owned);

    Some(SoundboardItem {
        shortcode: shortcode.to_owned(),
        url,
        body: sanitize_optional_body(obj.get("body").and_then(Value::as_str)),
        mimetype,
        size,
        duration_ms,
        emoji,
        emoji_url,
        volume,
        sha256,
        has_encrypted_file,
    })
}

/// Extract a typed Matrix [`EncryptedFile`] for `mxc` from a raw soundboard pack state event.
pub fn find_encrypted_file_in_pack_content(
    content: &Map<String, Value>,
    mxc: &str,
) -> Option<EncryptedFile> {
    let sounds = content.get("sounds")?.as_object()?;
    for (shortcode, value) in sounds {
        if !is_valid_read_shortcode(shortcode) {
            continue;
        }
        let Some(file_value) = value.as_object().and_then(|obj| obj.get("file")) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_value::<EncryptedFile>(file_value.clone()) else {
            continue;
        };
        if validated_mxc(parsed.url.as_str()) == Some(mxc) {
            return Some(parsed);
        }
    }
    None
}

/// Returns `true` if `shortcode` in `content` currently carries a valid encrypted `file` entry.
pub fn sound_entry_has_encrypted_file(content: &Map<String, Value>, shortcode: &str) -> bool {
    content
        .get("sounds")
        .and_then(Value::as_object)
        .and_then(|sounds| sounds.get(shortcode))
        .and_then(Value::as_object)
        .and_then(|entry| entry.get("file"))
        .and_then(Value::as_object)
        .and_then(|file| file.get("url"))
        .and_then(Value::as_str)
        .and_then(validated_mxc)
        .is_some()
}

/// Realistic ~450-byte placeholder Matrix `EncryptedFile` JSON used to validate the 48 KiB
/// state-event budget BEFORE uploading encrypted media.
pub fn placeholder_encrypted_file_json() -> Value {
    json!({
        "url": "mxc://placeholder.homeserver.example.invalid/00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        "v": "v2",
        "key": {
            "kty": "oct",
            "key_ops": ["encrypt", "decrypt"],
            "alg": "A256CTR",
            "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "ext": true
        },
        "iv": "AAAAAAAAAAAAAAAAAAAAAA",
        "hashes": {
            "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        }
    })
}

fn validate_encrypted_file_value(value: &Value) -> Result<()> {
    let parsed: EncryptedFile = serde_json::from_value(value.clone()).map_err(|_| {
        CoreError::InvalidInput("Invalid encrypted soundboard file payload".to_owned())
    })?;
    if validated_mxc(parsed.url.as_str()).is_none() {
        return Err(CoreError::InvalidInput(
            "Invalid encrypted soundboard file mxc:// URL".to_owned(),
        ));
    }
    Ok(())
}

/// Parse a `moe.crafty.room_soundboard` or `m.room.soundboard` state event `content` object.
///
/// Empty `{}` content represents a deleted/tombstoned pack and returns `None`.
pub fn parse_soundboard_pack(
    room_id: &str,
    pack_key: &str,
    scope: SoundboardPackScope,
    can_edit: bool,
    content: &Map<String, Value>,
) -> Option<SoundboardPack> {
    if content.is_empty() {
        return None;
    }

    let raw_content_bytes = serde_json::to_vec(content)
        .map(|bytes| u32::try_from(bytes.len()).unwrap_or(u32::MAX))
        .unwrap_or(0);

    let pack = content.get("pack").and_then(Value::as_object);
    let display_name = pack.and_then(|pack| optional_trimmed_field(pack, "display_name"));
    let avatar_url = pack
        .and_then(|pack| pack.get("avatar_url"))
        .and_then(Value::as_str)
        .and_then(validated_mxc)
        .map(ToOwned::to_owned);
    let attribution = pack.and_then(|pack| optional_trimmed_field(pack, "attribution"));
    let shared_room_id = if scope == SoundboardPackScope::Personal {
        content
            .get(SOUNDBOARD_EXT_SHARED_ROOM_ID)
            .and_then(Value::as_str)
            .filter(|id| RoomId::parse(*id).is_ok())
            .map(ToOwned::to_owned)
    } else {
        None
    };

    let sounds = content
        .get("sounds")
        .and_then(Value::as_object)
        .map(|sounds| {
            sounds
                .iter()
                .filter_map(|(shortcode, value)| parse_sound_entry(shortcode, value))
                .collect()
        })
        .unwrap_or_default();

    Some(SoundboardPack {
        room_id: room_id.to_owned(),
        pack_key: pack_key.to_owned(),
        scope,
        display_name,
        avatar_url,
        attribution,
        shared_room_id,
        can_edit,
        sounds,
        raw_content_bytes,
    })
}

/// Prepare a personal vault pack's raw JSON for copying into a dedicated shareable room.
///
/// Strips `com.tungstn.soundboard.shared_room_id` and any encrypted `file` sound entries,
/// enforces at least one valid plaintext sound, and checks the 48 KiB state ceiling.
pub fn prepare_shared_pack_content(source: &Map<String, Value>) -> Result<Map<String, Value>> {
    if source.is_empty() {
        return Err(CoreError::InvalidInput(
            "Cannot share an empty or deleted soundboard pack".to_owned(),
        ));
    }

    let mut copied = source.clone();
    copied.remove(SOUNDBOARD_EXT_SHARED_ROOM_ID);

    let mut sounds = object_field(&mut copied, "sounds");
    sounds.retain(|shortcode, value| {
        if !is_valid_read_shortcode(shortcode) {
            return false;
        }
        let Some(obj) = value.as_object() else {
            return false;
        };
        if obj.contains_key("file") {
            return false;
        }
        obj.get("url")
            .and_then(Value::as_str)
            .and_then(validated_mxc)
            .is_some()
    });
    if sounds.is_empty() {
        return Err(CoreError::InvalidInput(
            "Add at least one sound to this pack before sharing it".to_owned(),
        ));
    }

    copied.insert("sounds".to_owned(), Value::Object(sounds));
    ensure_state_size_limit(&copied)?;
    Ok(copied)
}

/// Record `com.tungstn.soundboard.shared_room_id` on a personal vault pack's JSON content,
/// preserving all unknown fields and enforcing the 48 KiB state ceiling.
pub fn set_pack_shared_room_id(
    mut content: Map<String, Value>,
    room_id: &str,
) -> Result<Map<String, Value>> {
    if RoomId::parse(room_id).is_err() {
        return Err(CoreError::InvalidInput(format!(
            "Invalid shared soundboard room ID: {room_id}"
        )));
    }
    content.insert(
        SOUNDBOARD_EXT_SHARED_ROOM_ID.to_owned(),
        Value::String(room_id.to_owned()),
    );
    ensure_state_size_limit(&content)?;
    Ok(content)
}

/// Mutate pack-level metadata in place while preserving all unknown top-level, `pack.*`,
/// and `sounds.*` fields.
pub fn apply_pack_metadata(
    mut content: Map<String, Value>,
    display_name: Option<&str>,
    avatar_url: Option<Option<String>>,
    attribution: Option<Option<&str>>,
) -> Result<Map<String, Value>> {
    let mut pack = object_field(&mut content, "pack");

    if let Some(display_name) = display_name {
        let cleaned = strip_control_chars(display_name);
        if cleaned.is_empty() {
            return Err(CoreError::msg(
                "Soundboard pack display name cannot be empty",
            ));
        }
        pack.insert("display_name".to_owned(), Value::String(cleaned));
    }

    if let Some(avatar_url) = avatar_url {
        match avatar_url {
            Some(url) => {
                let valid = validated_mxc(&url)
                    .ok_or_else(|| CoreError::msg("Invalid pack avatar mxc:// URL"))?;
                pack.insert("avatar_url".to_owned(), Value::String(valid.to_owned()));
            }
            None => {
                pack.remove("avatar_url");
            }
        }
    }

    if let Some(attribution) = attribution {
        match attribution
            .map(strip_control_chars)
            .filter(|v| !v.is_empty())
        {
            Some(value) => {
                pack.insert("attribution".to_owned(), Value::String(value));
            }
            None => {
                pack.remove("attribution");
            }
        }
    }

    content.insert("pack".to_owned(), Value::Object(pack));
    if !content.contains_key("sounds") {
        content.insert("sounds".to_owned(), Value::Object(Map::new()));
    }

    ensure_state_size_limit(&content)?;
    Ok(content)
}

/// Media reference for a soundboard clip (either plaintext `url` or strict-E2EE `file`).
#[derive(Debug, Clone)]
pub enum SoundEntryMedia {
    PlainUrl(String),
    EncryptedFile(Value),
}

/// Input describing a new sound entry to add to a soundboard pack.
#[derive(Debug, Clone)]
pub struct SoundEntryCreate {
    pub shortcode: String,
    pub media: SoundEntryMedia,
    pub body: String,
    pub mimetype: String,
    pub size: u64,
    pub duration_ms: Option<u64>,
    pub emoji: Option<String>,
    pub emoji_url: Option<String>,
    pub volume: f32,
    pub sha256: String,
}

/// Input describing an in-place update to an existing sound entry.
#[derive(Debug, Clone, Default)]
pub struct SoundEntryUpdate {
    pub new_shortcode: Option<String>,
    pub url: Option<String>,
    pub encrypted_file: Option<Value>,
    pub body: Option<String>,
    pub mimetype: Option<String>,
    pub size: Option<u64>,
    pub duration_ms: Option<Option<u64>>,
    pub emoji: Option<Option<String>>,
    pub emoji_url: Option<Option<String>>,
    pub volume: Option<f32>,
    pub sha256: Option<String>,
}

fn apply_optional_emoji(entry: &mut Map<String, Value>, emoji: Option<&str>) -> Result<()> {
    match emoji {
        Some(raw) if !raw.trim().is_empty() => {
            let valid = validate_emoji(raw).ok_or_else(|| {
                CoreError::msg(
                    "Soundboard emoji must be a single Unicode grapheme up to 16 UTF-8 bytes",
                )
            })?;
            entry.insert(SOUNDBOARD_EXT_EMOJI.to_owned(), Value::String(valid));
        }
        _ => {
            entry.remove(SOUNDBOARD_EXT_EMOJI);
        }
    }
    Ok(())
}

fn apply_optional_emoji_url(entry: &mut Map<String, Value>, emoji_url: Option<&str>) -> Result<()> {
    match emoji_url {
        Some(raw) if !raw.trim().is_empty() => {
            let valid = validated_mxc(raw.trim())
                .ok_or_else(|| CoreError::msg("Invalid soundboard emoji_url mxc:// URI"))?;
            entry.insert(
                SOUNDBOARD_EXT_EMOJI_URL.to_owned(),
                Value::String(valid.to_owned()),
            );
        }
        _ => {
            entry.remove(SOUNDBOARD_EXT_EMOJI_URL);
        }
    }
    Ok(())
}

fn apply_volume_field(entry: &mut Map<String, Value>, volume: f32) {
    let clamped = clamp_soundboard_volume(volume);
    if (clamped - 1.0).abs() <= f32::EPSILON {
        entry.remove(SOUNDBOARD_EXT_VOLUME);
    } else {
        entry.insert(SOUNDBOARD_EXT_VOLUME.to_owned(), json!(clamped));
    }
}

/// Insert a new sound entry into `content`, preserving all unknown fields and enforcing 48 KiB.
pub fn insert_sound_entry(
    mut content: Map<String, Value>,
    input: SoundEntryCreate,
) -> Result<Map<String, Value>> {
    if !is_valid_create_shortcode(&input.shortcode) {
        return Err(CoreError::msg(
            "Soundboard shortcode must match ^[a-zA-Z0-9_-]{1,64}$",
        ));
    }
    let body = validate_create_body(&input.body)?;
    if parse_sha256_digest(&input.sha256).is_none() {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::HashMismatch,
            "Invalid soundboard SHA-256 digest",
        ));
    }

    let mut sounds = object_field(&mut content, "sounds");
    if sounds.contains_key(&input.shortcode) {
        return Err(CoreError::msg(format!(
            "A sound with shortcode '{}' already exists in this pack",
            input.shortcode
        )));
    }

    let mut info = Map::new();
    info.insert("mimetype".to_owned(), Value::String(input.mimetype));
    info.insert("size".to_owned(), json!(input.size));
    if let Some(duration_ms) = input.duration_ms {
        info.insert("duration".to_owned(), json!(duration_ms));
    }

    let mut entry = Map::new();
    match input.media {
        SoundEntryMedia::PlainUrl(url) => {
            let valid_url = validated_mxc(&url)
                .ok_or_else(|| CoreError::msg("Invalid soundboard mxc:// URL"))?;
            entry.insert("url".to_owned(), Value::String(valid_url.to_owned()));
        }
        SoundEntryMedia::EncryptedFile(file_value) => {
            validate_encrypted_file_value(&file_value)?;
            // Omit top-level `url` so plain readers do not attempt to decode raw ciphertext.
            entry.insert("file".to_owned(), file_value);
        }
    }
    entry.insert("body".to_owned(), Value::String(body));
    entry.insert("info".to_owned(), Value::Object(info));
    entry.insert(
        SOUNDBOARD_EXT_SHA256.to_owned(),
        Value::String(input.sha256),
    );
    apply_optional_emoji(&mut entry, input.emoji.as_deref())?;
    apply_optional_emoji_url(&mut entry, input.emoji_url.as_deref())?;
    apply_volume_field(&mut entry, input.volume);

    sounds.insert(input.shortcode, Value::Object(entry));
    content.insert("sounds".to_owned(), Value::Object(sounds));

    ensure_state_size_limit(&content)?;
    Ok(content)
}

/// Update an existing sound entry in place, preserving all unknown fields (including `file`).
pub fn update_sound_entry(
    mut content: Map<String, Value>,
    previous_shortcode: &str,
    update: SoundEntryUpdate,
) -> Result<Map<String, Value>> {
    let mut sounds = object_field(&mut content, "sounds");
    let Some(existing) = sounds.remove(previous_shortcode) else {
        return Err(CoreError::msg(format!(
            "Sound '{previous_shortcode}' not found in pack"
        )));
    };
    let target_shortcode = match update.new_shortcode {
        Some(shortcode) => {
            if !is_valid_create_shortcode(&shortcode) {
                return Err(CoreError::msg(
                    "Soundboard shortcode must match ^[a-zA-Z0-9_-]{1,64}$",
                ));
            }
            if shortcode != previous_shortcode && sounds.contains_key(&shortcode) {
                return Err(CoreError::msg(format!(
                    "A sound with shortcode '{shortcode}' already exists in this pack"
                )));
            }
            shortcode
        }
        None => previous_shortcode.to_owned(),
    };

    let mut entry = existing.as_object().cloned().unwrap_or_default();

    if update.url.is_some() && update.encrypted_file.is_some() {
        return Err(CoreError::InvalidInput(
            "Soundboard update cannot set both plaintext url and encrypted file".to_owned(),
        ));
    }
    if let Some(file_value) = update.encrypted_file {
        validate_encrypted_file_value(&file_value)?;
        entry.insert("file".to_owned(), file_value);
        // Omit top-level `url` so plain readers do not attempt to decode raw ciphertext.
        entry.remove("url");
    } else if let Some(url) = update.url {
        let valid_url =
            validated_mxc(&url).ok_or_else(|| CoreError::msg("Invalid soundboard mxc:// URL"))?;
        entry.insert("url".to_owned(), Value::String(valid_url.to_owned()));
        // Replacing audio with an unencrypted upload clears any stale encrypted `file` object
        // so `file.url` cannot shadow the newly uploaded clip or mismatch its `sha256`.
        entry.remove("file");
    }
    if let Some(body) = update.body {
        let validated = validate_create_body(&body)?;
        entry.insert("body".to_owned(), Value::String(validated));
    }
    if update.mimetype.is_some() || update.size.is_some() || update.duration_ms.is_some() {
        let mut info = object_field(&mut entry, "info");
        if let Some(mimetype) = update.mimetype {
            info.insert("mimetype".to_owned(), Value::String(mimetype));
        }
        if let Some(size) = update.size {
            info.insert("size".to_owned(), json!(size));
        }
        if let Some(duration_ms) = update.duration_ms {
            match duration_ms {
                Some(duration) => {
                    info.insert("duration".to_owned(), json!(duration));
                }
                None => {
                    info.remove("duration");
                }
            }
        }
        entry.insert("info".to_owned(), Value::Object(info));
    }
    if let Some(emoji) = update.emoji {
        apply_optional_emoji(&mut entry, emoji.as_deref())?;
    }
    if let Some(emoji_url) = update.emoji_url {
        apply_optional_emoji_url(&mut entry, emoji_url.as_deref())?;
    }
    if let Some(volume) = update.volume {
        apply_volume_field(&mut entry, volume);
    }
    if let Some(sha256) = update.sha256 {
        if parse_sha256_digest(&sha256).is_none() {
            return Err(CoreError::soundboard(
                SoundboardErrorCode::HashMismatch,
                "Invalid soundboard SHA-256 digest",
            ));
        }
        entry.insert(SOUNDBOARD_EXT_SHA256.to_owned(), Value::String(sha256));
    }

    sounds.insert(target_shortcode, Value::Object(entry));
    content.insert("sounds".to_owned(), Value::Object(sounds));

    ensure_state_size_limit(&content)?;
    Ok(content)
}

/// Remove a sound entry from `content`, preserving all other pack and sound fields.
pub fn remove_sound_entry(
    mut content: Map<String, Value>,
    shortcode: &str,
) -> Result<Map<String, Value>> {
    let mut sounds = object_field(&mut content, "sounds");
    if sounds.remove(shortcode).is_none() {
        return Err(CoreError::msg(format!(
            "Sound '{shortcode}' not found in pack"
        )));
    }
    content.insert("sounds".to_owned(), Value::Object(sounds));
    ensure_state_size_limit(&content)?;
    Ok(content)
}

// ── Room Moderation Policy Codec (`com.tungstn.soundboard.policy`) ───────────

/// Parse a `com.tungstn.soundboard.policy` state event content, defaulting when absent.
pub fn parse_room_soundboard_policy(content: Option<&Map<String, Value>>) -> RoomSoundboardPolicy {
    let defaults = RoomSoundboardPolicy::default();
    let Some(content) = content.filter(|map| !map.is_empty()) else {
        return defaults;
    };

    let version = content
        .get("version")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .unwrap_or(defaults.version);
    let enabled = content
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(defaults.enabled);
    let allow_external_sounds = content
        .get("allow_external_sounds")
        .and_then(Value::as_bool)
        .unwrap_or(defaults.allow_external_sounds);
    let play_power_level = content
        .get("play_power_level")
        .and_then(Value::as_i64)
        .unwrap_or(defaults.play_power_level);

    RoomSoundboardPolicy {
        version,
        enabled,
        allow_external_sounds,
        play_power_level,
    }
}

/// Normalize a `RoomSoundboardPolicy` for writing.
pub fn normalize_room_soundboard_policy(policy: RoomSoundboardPolicy) -> RoomSoundboardPolicy {
    RoomSoundboardPolicy {
        version: policy.version.max(1),
        enabled: policy.enabled,
        allow_external_sounds: policy.allow_external_sounds,
        play_power_level: policy.play_power_level,
    }
}

/// Apply `RoomSoundboardPolicy` to an existing JSON object while preserving unknown fields.
pub fn apply_room_soundboard_policy(
    mut content: Map<String, Value>,
    policy: RoomSoundboardPolicy,
) -> (Map<String, Value>, RoomSoundboardPolicy) {
    let normalized = normalize_room_soundboard_policy(policy);
    content.insert("version".to_owned(), json!(normalized.version));
    content.insert("enabled".to_owned(), json!(normalized.enabled));
    content.insert(
        "allow_external_sounds".to_owned(),
        json!(normalized.allow_external_sounds),
    );
    content.remove("min_cooldown_ms");
    content.insert(
        "play_power_level".to_owned(),
        json!(normalized.play_power_level),
    );
    (content, normalized)
}

// ── Account Data Codecs (Personal Vault, Subscriptions, Preferences) ─────────

/// Parsed `com.tungstn.soundboard.personal_rooms` global account data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersonalSoundboardRoomsData {
    pub version: u32,
    pub default_room_id: Option<String>,
    pub room_ids: Vec<String>,
}

impl Default for PersonalSoundboardRoomsData {
    fn default() -> Self {
        Self {
            version: 1,
            default_room_id: None,
            room_ids: Vec::new(),
        }
    }
}

/// Parse `com.tungstn.soundboard.personal_rooms`, validating and deduplicating room IDs.
pub fn parse_personal_soundboard_rooms(
    content: &Map<String, Value>,
) -> PersonalSoundboardRoomsData {
    let version = content
        .get("version")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .unwrap_or(1);

    let default_room_id = content
        .get("default_room_id")
        .and_then(Value::as_str)
        .filter(|id| RoomId::parse(*id).is_ok())
        .map(ToOwned::to_owned);

    let mut seen = HashSet::new();
    let mut room_ids = Vec::new();
    if let Some(values) = content.get("room_ids").and_then(Value::as_array) {
        for value in values {
            if let Some(room_id) = value.as_str()
                && RoomId::parse(room_id).is_ok()
                && seen.insert(room_id.to_owned())
            {
                room_ids.push(room_id.to_owned());
            }
        }
    }
    if let Some(default_id) = &default_room_id
        && seen.insert(default_id.clone())
    {
        room_ids.insert(0, default_id.clone());
    }

    PersonalSoundboardRoomsData {
        version,
        default_room_id,
        room_ids,
    }
}

/// Write `com.tungstn.soundboard.personal_rooms` preserving unknown fields.
pub fn apply_personal_soundboard_rooms(
    mut content: Map<String, Value>,
    default_room_id: Option<&str>,
    room_ids: &[String],
) -> Map<String, Value> {
    let mut seen = HashSet::new();
    let mut deduped = Vec::new();
    for room_id in room_ids {
        if RoomId::parse(room_id).is_ok() && seen.insert(room_id.clone()) {
            deduped.push(room_id.clone());
        }
    }
    if let Some(default_id) = default_room_id
        && RoomId::parse(default_id).is_ok()
        && seen.insert(default_id.to_owned())
    {
        deduped.push(default_id.to_owned());
    }

    content.insert("version".to_owned(), json!(1));
    content.insert(
        "default_room_id".to_owned(),
        match default_room_id {
            Some(id) => Value::String(id.to_owned()),
            None => Value::Null,
        },
    );
    content.insert("room_ids".to_owned(), json!(deduped));
    content
}

/// Observed local membership state of a personal vault room candidate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultRoomObservedState {
    Joined {
        create_origin_server_ts: Option<u64>,
    },
    LeftOrMissing,
}

/// Result of resolving all personal soundboard vault rooms for an account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultResolution {
    pub vault_status: PersonalSoundboardVaultStatus,
    pub default_vault_room_id: Option<String>,
    pub joined_vault_room_ids: Vec<String>,
    pub missing_vault_room_ids: Vec<String>,
}

/// Deterministically select the canonical default vault room among joined candidates:
/// earliest `m.room.create` `origin_server_ts` wins (`Some` before `None`), with
/// lexicographic `room_id` tie-breaking.
pub fn select_default_vault_room_id(joined_candidates: &[(String, Option<u64>)]) -> Option<String> {
    joined_candidates
        .iter()
        .min_by(|(left_id, left_ts), (right_id, right_ts)| {
            left_ts
                .unwrap_or(u64::MAX)
                .cmp(&right_ts.unwrap_or(u64::MAX))
                .then_with(|| left_id.cmp(right_id))
        })
        .map(|(room_id, _)| room_id.clone())
}

/// Resolve account vault status and default room without mutating persisted refs.
pub fn resolve_vault_state(
    room_observations: &[(String, VaultRoomObservedState)],
) -> VaultResolution {
    if room_observations.is_empty() {
        return VaultResolution {
            vault_status: PersonalSoundboardVaultStatus::NotCreated,
            default_vault_room_id: None,
            joined_vault_room_ids: Vec::new(),
            missing_vault_room_ids: Vec::new(),
        };
    }

    let mut joined = Vec::new();
    let mut joined_vault_room_ids = Vec::new();
    let mut missing_vault_room_ids = Vec::new();

    for (room_id, state) in room_observations {
        match state {
            VaultRoomObservedState::Joined {
                create_origin_server_ts,
            } => {
                joined.push((room_id.clone(), *create_origin_server_ts));
                joined_vault_room_ids.push(room_id.clone());
            }
            VaultRoomObservedState::LeftOrMissing => {
                missing_vault_room_ids.push(room_id.clone());
            }
        }
    }

    let default_vault_room_id = select_default_vault_room_id(&joined);
    let vault_status = if !missing_vault_room_ids.is_empty() {
        PersonalSoundboardVaultStatus::LeftOrMissing
    } else {
        PersonalSoundboardVaultStatus::Ready
    };

    VaultResolution {
        vault_status,
        default_vault_room_id,
        joined_vault_room_ids,
        missing_vault_room_ids,
    }
}

/// Parse `moe.crafty.soundboard_rooms` account data into pack references.
pub fn parse_soundboard_room_refs(
    content: &Map<String, Value>,
) -> Vec<SubscribedSoundboardPackRef> {
    content
        .get("rooms")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|rooms| {
            rooms.iter().flat_map(|(room_id, pack_refs)| {
                pack_refs
                    .as_object()
                    .into_iter()
                    .flat_map(move |pack_refs| {
                        pack_refs
                            .keys()
                            .map(move |pack_key| SubscribedSoundboardPackRef {
                                room_id: room_id.clone(),
                                pack_key: pack_key.clone(),
                            })
                    })
            })
        })
        .collect()
}

/// Add `(room_id, pack_key)` to `moe.crafty.soundboard_rooms`, preserving unknown fields.
pub fn add_soundboard_room_ref(
    mut content: Map<String, Value>,
    room_id: &str,
    pack_key: &str,
) -> Map<String, Value> {
    let mut rooms = object_field(&mut content, "rooms");
    let mut pack_refs = rooms
        .remove(room_id)
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    pack_refs
        .entry(pack_key.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    rooms.insert(room_id.to_owned(), Value::Object(pack_refs));
    content.insert("rooms".to_owned(), Value::Object(rooms));
    content
}

/// Remove `(room_id, pack_key)` from `moe.crafty.soundboard_rooms`, pruning empty room keys
/// while preserving unknown fields.
pub fn remove_soundboard_room_ref(
    mut content: Map<String, Value>,
    room_id: &str,
    pack_key: &str,
) -> Map<String, Value> {
    let mut rooms = object_field(&mut content, "rooms");
    if let Some(mut pack_refs) = rooms
        .remove(room_id)
        .and_then(|value| value.as_object().cloned())
    {
        pack_refs.remove(pack_key);
        if !pack_refs.is_empty() {
            rooms.insert(room_id.to_owned(), Value::Object(pack_refs));
        }
    }
    content.insert("rooms".to_owned(), Value::Object(rooms));
    content
}

/// Remove all entries for a set of room IDs from `moe.crafty.soundboard_rooms`.
pub fn remove_soundboard_room_entries(
    mut content: Map<String, Value>,
    room_ids: &HashSet<String>,
) -> Map<String, Value> {
    let mut rooms = object_field(&mut content, "rooms");
    rooms.retain(|room_id, _| !room_ids.contains(room_id));
    content.insert("rooms".to_owned(), Value::Object(rooms));
    content
}

fn parse_favorite_ref(value: &Value) -> Option<SoundboardFavoriteRef> {
    let obj = value.as_object()?;
    let room_id = obj.get("room_id")?.as_str()?;
    let pack_key = obj.get("pack_key")?.as_str()?;
    let shortcode = obj.get("shortcode")?.as_str()?;
    if room_id.is_empty() || pack_key.is_empty() || !is_valid_read_shortcode(shortcode) {
        return None;
    }
    Some(SoundboardFavoriteRef {
        room_id: room_id.to_owned(),
        pack_key: pack_key.to_owned(),
        shortcode: shortcode.to_owned(),
    })
}

fn parse_entrance_ref(value: &Value) -> Option<SoundboardEntranceRef> {
    let obj = value.as_object()?;
    let room_id = obj.get("room_id")?.as_str()?;
    let pack_key = obj.get("pack_key")?.as_str()?;
    let shortcode = obj.get("shortcode")?.as_str()?;
    if room_id.is_empty() || pack_key.is_empty() || !is_valid_read_shortcode(shortcode) {
        return None;
    }
    Some(SoundboardEntranceRef {
        room_id: room_id.to_owned(),
        pack_key: pack_key.to_owned(),
        shortcode: shortcode.to_owned(),
    })
}

/// Parse `com.tungstn.soundboard.preferences` global account data.
pub fn parse_soundboard_preferences(content: &Map<String, Value>) -> SoundboardPreferences {
    if content.is_empty() {
        return SoundboardPreferences::default();
    }

    let version = content
        .get("version")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .unwrap_or(1);

    let favorites = content
        .get("favorites")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(parse_favorite_ref).collect())
        .unwrap_or_default();

    let default_entrance = content.get("default_entrance").and_then(parse_entrance_ref);

    let room_entrances = content
        .get("room_entrances")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(room_id, value)| Some((room_id.clone(), parse_entrance_ref(value)?)))
                .collect::<BTreeMap<_, _>>()
        })
        .unwrap_or_default();

    SoundboardPreferences {
        version,
        favorites,
        default_entrance,
        room_entrances,
    }
}

/// Apply `SoundboardPreferences` to an existing JSON object while preserving unknown fields.
pub fn apply_soundboard_preferences(
    mut content: Map<String, Value>,
    preferences: &SoundboardPreferences,
) -> (Map<String, Value>, SoundboardPreferences) {
    let normalized = SoundboardPreferences {
        version: preferences.version.max(1),
        favorites: preferences.favorites.clone(),
        default_entrance: preferences.default_entrance.clone(),
        room_entrances: preferences.room_entrances.clone(),
    };
    content.insert("version".to_owned(), json!(normalized.version));
    content.insert("favorites".to_owned(), json!(normalized.favorites));
    content.insert(
        "default_entrance".to_owned(),
        json!(normalized.default_entrance),
    );
    content.insert(
        "room_entrances".to_owned(),
        json!(normalized.room_entrances),
    );
    (content, normalized)
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashSet};

    use serde_json::{Map, Value, json};
    use tungstn_ipc_types::{
        PersonalSoundboardVaultStatus, RoomSoundboardPolicy, SoundboardEntranceRef,
        SoundboardFavoriteRef, SoundboardPackScope, SoundboardPreferences,
    };

    use super::{
        MAX_SOUNDBOARD_STATE_BYTES, SOUNDBOARD_EXT_EMOJI, SOUNDBOARD_EXT_VOLUME, SoundEntryCreate,
        SoundEntryMedia, SoundEntryUpdate, VaultRoomObservedState, add_soundboard_room_ref,
        apply_pack_metadata, apply_personal_soundboard_rooms, apply_room_soundboard_policy,
        apply_soundboard_preferences, clamp_soundboard_volume, ensure_state_size_limit,
        format_sha256_digest, insert_sound_entry, is_valid_create_shortcode,
        is_valid_read_shortcode, parse_personal_soundboard_rooms, parse_room_soundboard_policy,
        parse_sha256_digest, parse_soundboard_pack, parse_soundboard_preferences,
        parse_soundboard_room_refs, remove_sound_entry, remove_soundboard_room_entries,
        remove_soundboard_room_ref, resolve_vault_state, sanitize_read_body,
        select_default_vault_room_id, slugify_pack_key, update_sound_entry, validate_create_body,
        validate_emoji, verify_sha256_digest,
    };
    use crate::error::{CoreError, SoundboardErrorCode};

    fn as_map(value: Value) -> Map<String, Value> {
        value.as_object().expect("json object").clone()
    }

    #[test]
    fn validates_asymmetric_shortcodes_bodies_emojis_volumes_and_digests() {
        // Shortcodes: create <= 64, read <= 100
        assert!(is_valid_create_shortcode("air_horn-1"));
        assert!(!is_valid_create_shortcode(""));
        assert!(!is_valid_create_shortcode("bad space"));
        assert!(!is_valid_create_shortcode(&"a".repeat(65)));
        assert!(is_valid_read_shortcode(&"a".repeat(100)));
        assert!(!is_valid_read_shortcode(&"a".repeat(101)));

        // Auto-slugification avoids collisions and respects length
        let mut existing = HashSet::from(["squad-sfx".to_owned(), "squad-sfx-2".to_owned()]);
        assert_eq!(slugify_pack_key("Squad SFX!", &existing), "squad-sfx-3");
        existing.insert("default".to_owned());
        assert_eq!(slugify_pack_key("!!!", &existing), "default-2");

        // Body creation vs read sanitization
        assert_eq!(
            validate_create_body("  Air\n\tHorn  ").expect("valid body"),
            "AirHorn"
        );
        assert!(validate_create_body("a").is_err());
        assert!(validate_create_body(&"x".repeat(33)).is_err());
        assert_eq!(sanitize_read_body(None, "airhorn"), "airhorn");
        assert_eq!(sanitize_read_body(Some("\x00\n"), "airhorn"), "airhorn");
        assert_eq!(
            sanitize_read_body(Some(&"a".repeat(50)), "airhorn")
                .chars()
                .count(),
            32
        );

        // Single-grapheme emoji <= 16 UTF-8 bytes
        assert_eq!(validate_emoji("📣"), Some("📣".to_owned()));
        assert_eq!(validate_emoji(" \n🔥\t "), Some("🔥".to_owned()));
        assert_eq!(validate_emoji("🏳️‍🌈"), Some("🏳️‍🌈".to_owned())); // 14 UTF-8 bytes, 1 grapheme
        assert_eq!(validate_emoji("📣🔥"), None); // 2 graphemes
        assert_eq!(validate_emoji(""), None);
        assert_eq!(validate_emoji("👨‍👩‍👧‍👦"), None); // 25 UTF-8 bytes > 16

        // Volume clamping
        assert_eq!(clamp_soundboard_volume(0.8), 0.8);
        assert_eq!(clamp_soundboard_volume(-0.5), 0.0);
        assert_eq!(clamp_soundboard_volume(2.5), 1.0);
        assert_eq!(clamp_soundboard_volume(f32::NAN), 1.0);
        assert_eq!(clamp_soundboard_volume(f32::INFINITY), 1.0);
        assert_eq!(clamp_soundboard_volume(f32::NEG_INFINITY), 0.0);

        // SHA-256 canonical base64 parsing & verification
        let digest = format_sha256_digest(b"OggS-audio");
        assert!(parse_sha256_digest(&digest).is_some());
        assert!(verify_sha256_digest(b"OggS-audio", &digest));
        assert!(!verify_sha256_digest(b"OggS-other", &digest));
        assert!(parse_sha256_digest("not-prefixed").is_none());
        assert!(parse_sha256_digest("base64:short").is_none());
    }

    #[test]
    fn enforces_48_kib_serialized_state_content_limit() {
        let mut exact = Map::new();
        let overhead = serde_json::to_vec(&json!({ "pad": "" }))
            .expect("serialize overhead")
            .len();
        exact.insert(
            "pad".to_owned(),
            Value::String("a".repeat(MAX_SOUNDBOARD_STATE_BYTES - overhead)),
        );
        assert_eq!(
            ensure_state_size_limit(&exact).expect("exactly 48 KiB must pass"),
            MAX_SOUNDBOARD_STATE_BYTES
        );

        exact.insert(
            "pad".to_owned(),
            Value::String("a".repeat(MAX_SOUNDBOARD_STATE_BYTES - overhead + 1)),
        );
        let err = ensure_state_size_limit(&exact).expect_err("48 KiB + 1 byte must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::StateLimitExceeded,
                ..
            }
        ));
    }

    #[test]
    fn preserves_unknown_fields_and_encrypted_file_across_edits_and_omits_unit_volume() {
        let initial = as_map(json!({
            "org.example.top_unknown": { "keep": 1 },
            "pack": {
                "display_name": "Original",
                "org.example.pack_extra": "kept"
            },
            "sounds": {
                "secret": {
                    "url": "mxc://example.org/plain_fallback",
                    "file": {
                        "url": "mxc://example.org/encrypted_blob",
                        "v": "v2",
                        "key": { "kty": "oct", "k": "abc" }
                    },
                    "body": "Secret Clip",
                    "info": {
                        "mimetype": "audio/ogg",
                        "size": 1234,
                        "org.example.info_extra": true
                    },
                    "org.example.sound_extra": "preserve-me"
                }
            }
        }));

        // Reader prefers `file.url` over `url` and marks `has_encrypted_file = true`.
        let parsed = parse_soundboard_pack(
            "!room:example.org",
            "default",
            SoundboardPackScope::Room,
            true,
            &initial,
        )
        .expect("non-empty pack");
        assert_eq!(parsed.sounds.len(), 1);
        assert!(parsed.sounds[0].has_encrypted_file);
        assert_eq!(parsed.sounds[0].url, "mxc://example.org/encrypted_blob");
        assert_eq!(parsed.sounds[0].volume, 1.0);

        // Pack metadata update preserves unknown fields and existing sounds.
        let updated = apply_pack_metadata(
            initial,
            Some("Updated Pack"),
            None,
            Some(Some("Curated by @alice:example.org")),
        )
        .expect("update pack metadata");
        assert_eq!(updated["org.example.top_unknown"]["keep"], 1);
        assert_eq!(updated["pack"]["org.example.pack_extra"], "kept");
        assert_eq!(updated["pack"]["display_name"], "Updated Pack");

        // Sound update preserves `file`, `info` extras, and sound extras, and omits volume == 1.0.
        let updated = update_sound_entry(
            updated,
            "secret",
            SoundEntryUpdate {
                body: Some("Renamed Secret".to_owned()),
                emoji: Some(Some("🔒".to_owned())),
                volume: Some(1.0),
                ..SoundEntryUpdate::default()
            },
        )
        .expect("update sound");
        let secret = updated["sounds"]["secret"].as_object().expect("secret obj");
        assert_eq!(secret["org.example.sound_extra"], "preserve-me");
        assert_eq!(secret["file"]["url"], "mxc://example.org/encrypted_blob");
        assert_eq!(secret["info"]["org.example.info_extra"], true);
        assert_eq!(secret[SOUNDBOARD_EXT_EMOJI], "🔒");
        assert!(
            secret.get(SOUNDBOARD_EXT_VOLUME).is_none(),
            "volume == 1.0 must be omitted on write"
        );

        // Insert new sound with attenuated volume (written) and clamp > 1.0 to omitted 1.0.
        let digest = format_sha256_digest(b"OggS-horn");
        let updated = insert_sound_entry(
            updated,
            SoundEntryCreate {
                shortcode: "horn".to_owned(),
                media: SoundEntryMedia::PlainUrl("mxc://example.org/horn".to_owned()),
                body: "Air Horn".to_owned(),
                mimetype: "audio/ogg".to_owned(),
                size: 9,
                duration_ms: Some(1500),
                emoji: Some("📣".to_owned()),
                emoji_url: None,
                volume: 0.75,
                sha256: digest,
            },
        )
        .expect("insert sound");
        assert_eq!(
            updated["sounds"]["horn"][SOUNDBOARD_EXT_VOLUME],
            json!(0.75)
        );

        let updated = update_sound_entry(
            updated,
            "horn",
            SoundEntryUpdate {
                volume: Some(1.8),
                ..SoundEntryUpdate::default()
            },
        )
        .expect("clamp volume > 1.0");
        assert!(
            updated["sounds"]["horn"]
                .as_object()
                .expect("horn obj")
                .get(SOUNDBOARD_EXT_VOLUME)
                .is_none(),
            "clamped volume 1.0 must be omitted"
        );

        // Removal keeps unknown fields intact.
        let updated = remove_sound_entry(updated, "horn").expect("remove sound");
        assert!(
            updated["sounds"]
                .as_object()
                .expect("sounds")
                .get("horn")
                .is_none()
        );
        assert_eq!(updated["org.example.top_unknown"]["keep"], 1);

        // Empty tombstone `{}` returns None, whereas created empty pack returns Some.
        assert!(
            parse_soundboard_pack(
                "!room:example.org",
                "deleted",
                SoundboardPackScope::Room,
                true,
                &Map::new(),
            )
            .is_none()
        );
        let empty_created =
            apply_pack_metadata(Map::new(), Some("Fresh"), None, None).expect("create empty pack");
        let parsed_empty = parse_soundboard_pack(
            "!room:example.org",
            "fresh",
            SoundboardPackScope::Room,
            true,
            &empty_created,
        )
        .expect("created empty pack must be returned");
        assert!(parsed_empty.sounds.is_empty());
        assert_eq!(parsed_empty.display_name.as_deref(), Some("Fresh"));
    }

    #[test]
    fn room_policy_defaults_when_absent_and_drops_legacy_cooldown() {
        assert_eq!(
            parse_room_soundboard_policy(None),
            RoomSoundboardPolicy::default()
        );
        assert_eq!(
            parse_room_soundboard_policy(Some(&Map::new())),
            RoomSoundboardPolicy::default()
        );

        let legacy_content = as_map(json!({
            "version": 1,
            "enabled": false,
            "allow_external_sounds": false,
            "min_cooldown_ms": 50,
            "play_power_level": 25,
            "org.example.extra": "keep"
        }));
        let parsed = parse_room_soundboard_policy(Some(&legacy_content));
        assert!(!parsed.enabled);
        assert!(!parsed.allow_external_sounds);
        assert_eq!(parsed.play_power_level, 25);

        let (written, normalized) = apply_room_soundboard_policy(
            legacy_content,
            RoomSoundboardPolicy {
                version: 0,
                enabled: true,
                allow_external_sounds: false,
                play_power_level: 10,
            },
        );
        assert_eq!(normalized.version, 1);
        assert_eq!(normalized.play_power_level, 10);
        assert_eq!(written["org.example.extra"], "keep");
        assert!(!written.contains_key("min_cooldown_ms"));
    }

    #[test]
    fn multi_device_vault_tie_breaking_and_left_recovery_preserve_refs() {
        // Earliest origin_server_ts wins; equal timestamps break ties lexicographically;
        // Left rooms are ignored when choosing default_vault_room_id.
        assert_eq!(
            select_default_vault_room_id(&[
                ("!z:example.org".to_owned(), Some(200)),
                ("!b:example.org".to_owned(), Some(100)),
                ("!a:example.org".to_owned(), Some(100)),
                ("!missing_ts:example.org".to_owned(), None),
            ]),
            Some("!a:example.org".to_owned())
        );

        let resolution = resolve_vault_state(&[
            (
                "!left:example.org".to_owned(),
                VaultRoomObservedState::LeftOrMissing,
            ),
            (
                "!later:example.org".to_owned(),
                VaultRoomObservedState::Joined {
                    create_origin_server_ts: Some(500),
                },
            ),
            (
                "!earlier:example.org".to_owned(),
                VaultRoomObservedState::Joined {
                    create_origin_server_ts: Some(100),
                },
            ),
        ]);
        assert_eq!(
            resolution.vault_status,
            PersonalSoundboardVaultStatus::LeftOrMissing
        );
        assert_eq!(
            resolution.default_vault_room_id.as_deref(),
            Some("!earlier:example.org")
        );
        assert_eq!(
            resolution.joined_vault_room_ids,
            vec!["!later:example.org", "!earlier:example.org"]
        );
        assert_eq!(resolution.missing_vault_room_ids, vec!["!left:example.org"]);

        // Empty list => NotCreated
        assert_eq!(
            resolve_vault_state(&[]).vault_status,
            PersonalSoundboardVaultStatus::NotCreated
        );

        // Account data codecs preserve unknown fields across add/remove/prune
        let personal = apply_personal_soundboard_rooms(
            as_map(json!({ "extra": 42 })),
            Some("!earlier:example.org"),
            &[
                "!left:example.org".to_owned(),
                "!earlier:example.org".to_owned(),
                "!earlier:example.org".to_owned(),
            ],
        );
        assert_eq!(personal["extra"], 42);
        let parsed_personal = parse_personal_soundboard_rooms(&personal);
        assert_eq!(
            parsed_personal.room_ids,
            vec!["!left:example.org", "!earlier:example.org"]
        );

        let rooms = add_soundboard_room_ref(
            as_map(json!({ "custom": true })),
            "!left:example.org",
            "memes",
        );
        let rooms = add_soundboard_room_ref(rooms, "!squad:example.org", "default");
        assert_eq!(rooms["custom"], true);
        assert_eq!(parse_soundboard_room_refs(&rooms).len(), 2);

        let pruned =
            remove_soundboard_room_entries(rooms, &HashSet::from(["!left:example.org".to_owned()]));
        assert_eq!(pruned["custom"], true);
        let remaining = parse_soundboard_room_refs(&pruned);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].room_id, "!squad:example.org");

        let emptied = remove_soundboard_room_ref(pruned, "!squad:example.org", "default");
        assert!(parse_soundboard_room_refs(&emptied).is_empty());

        // Preferences preserve unknown fields
        let mut entrances = BTreeMap::new();
        entrances.insert(
            "!voice:example.org".to_owned(),
            SoundboardEntranceRef {
                room_id: "!earlier:example.org".to_owned(),
                pack_key: "memes".to_owned(),
                shortcode: "horn".to_owned(),
            },
        );
        let prefs = SoundboardPreferences {
            version: 1,
            favorites: vec![SoundboardFavoriteRef {
                room_id: "!earlier:example.org".to_owned(),
                pack_key: "memes".to_owned(),
                shortcode: "horn".to_owned(),
            }],
            default_entrance: None,
            room_entrances: entrances,
        };
        let (pref_map, _) =
            apply_soundboard_preferences(as_map(json!({ "unknown_pref": "ok" })), &prefs);
        assert_eq!(pref_map["unknown_pref"], "ok");
        assert_eq!(parse_soundboard_preferences(&pref_map), prefs);
    }

    #[test]
    fn malformed_file_dropped_audio_replacement_clears_file_and_extreme_f64_volumes_clamp() {
        // Malformed `file` (missing or invalid `file.url`) without valid top-level `url` is dropped.
        let content = as_map(json!({
            "pack": { "display_name": "Edge Cases" },
            "sounds": {
                "missing_file_url": {
                    "body": "Missing",
                    "file": { "v": "v2", "iv": "abc" }
                },
                "invalid_file_url": {
                    "body": "Invalid",
                    "file": { "url": "https://evil.example/a.ogg", "v": "v2" }
                },
                "fallback_plain": {
                    "body": "Fallback",
                    "url": "mxc://example.org/plain-fallback",
                    "file": { "url": "https://evil.example/bad.ogg", "v": "v2" }
                },
                "neg_overflow": {
                    "url": "mxc://example.org/neg",
                    "com.tungstn.soundboard.volume": -1e300
                },
                "pos_overflow": {
                    "url": "mxc://example.org/pos",
                    "com.tungstn.soundboard.volume": 1e300
                },
                "enc_sound": {
                    "body": "Encrypted",
                    "file": { "url": "mxc://example.org/enc-orig", "v": "v2", "iv": "orig-iv" }
                }
            }
        }));

        let parsed = parse_soundboard_pack(
            "!r:example.org",
            "edge",
            SoundboardPackScope::Room,
            true,
            &content,
        )
        .expect("pack should parse");

        assert!(
            parsed
                .sounds
                .iter()
                .all(|item| item.shortcode != "missing_file_url"
                    && item.shortcode != "invalid_file_url"),
            "malformed file-only entries without valid mxc URL must be dropped"
        );

        let fallback = parsed
            .sounds
            .iter()
            .find(|item| item.shortcode == "fallback_plain")
            .expect("valid top-level url fallback");
        assert_eq!(fallback.url, "mxc://example.org/plain-fallback");
        assert!(!fallback.has_encrypted_file);

        let neg = parsed
            .sounds
            .iter()
            .find(|item| item.shortcode == "neg_overflow")
            .expect("neg_overflow sound");
        assert_eq!(neg.volume, 0.0, "-1e300 must clamp to 0.0");

        let pos = parsed
            .sounds
            .iter()
            .find(|item| item.shortcode == "pos_overflow")
            .expect("pos_overflow sound");
        assert_eq!(pos.volume, 1.0, "+1e300 must clamp to 1.0");

        // Metadata-only edit on `enc_sound` MUST preserve `file`.
        let meta_edited = update_sound_entry(
            content,
            "enc_sound",
            SoundEntryUpdate {
                body: Some("Encrypted Renamed".to_owned()),
                ..SoundEntryUpdate::default()
            },
        )
        .expect("metadata edit on encrypted sound");
        assert_eq!(
            meta_edited["sounds"]["enc_sound"]["file"]["url"],
            "mxc://example.org/enc-orig"
        );

        // Replacing audio (`url: Some(...)`) on `enc_sound` MUST remove stale `file` and expose new url + sha256.
        let new_sha = format_sha256_digest(b"OggS-new-plain-clip");
        let audio_replaced = update_sound_entry(
            meta_edited,
            "enc_sound",
            SoundEntryUpdate {
                url: Some("mxc://example.org/new-plain".to_owned()),
                sha256: Some(new_sha.clone()),
                ..SoundEntryUpdate::default()
            },
        )
        .expect("audio replacement on encrypted sound");
        assert!(
            audio_replaced["sounds"]["enc_sound"].get("file").is_none(),
            "stale `file` object must be removed when replacing audio with an unencrypted upload"
        );

        let reparsed = parse_soundboard_pack(
            "!r:example.org",
            "edge",
            SoundboardPackScope::Room,
            true,
            &audio_replaced,
        )
        .expect("reparse replaced sound");
        let replaced_item = reparsed
            .sounds
            .iter()
            .find(|item| item.shortcode == "enc_sound")
            .expect("replaced sound present");
        assert_eq!(replaced_item.url, "mxc://example.org/new-plain");
        assert_eq!(replaced_item.sha256.as_deref(), Some(new_sha.as_str()));
        assert!(!replaced_item.has_encrypted_file);
    }

    #[test]
    fn msc4577_write_protocol_dual_read_merge_tombstone_precedence_and_account_data_union() {
        use std::collections::HashMap;

        use super::{
            ACTIVE_SOUNDBOARD_WRITE_PROTOCOL, ROOM_SOUNDBOARD_EVENT_TYPE,
            ROOM_SOUNDBOARD_EVENT_TYPE_STABLE, ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
            SOUNDBOARD_PLAY_TOPIC, SOUNDBOARD_PLAY_TOPIC_STABLE, SOUNDBOARD_PLAY_TOPIC_UNSTABLE,
            SOUNDBOARD_ROOMS_EVENT_TYPE, SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE,
            SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE, SoundboardWriteProtocol,
            is_room_soundboard_event_type, is_soundboard_play_topic,
            merge_soundboard_rooms_account_data, merge_soundboard_state_maps,
        };

        // Pre-FCP default MUST remain UnstableOnly.
        assert_eq!(
            ACTIVE_SOUNDBOARD_WRITE_PROTOCOL,
            SoundboardWriteProtocol::UnstableOnly
        );
        assert_eq!(
            ROOM_SOUNDBOARD_EVENT_TYPE,
            ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE
        );
        assert_eq!(
            SOUNDBOARD_ROOMS_EVENT_TYPE,
            SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE
        );
        assert_eq!(SOUNDBOARD_PLAY_TOPIC, SOUNDBOARD_PLAY_TOPIC_UNSTABLE);

        // Protocol helper outputs for UnstableOnly / DualWrite / StableOnly.
        assert_eq!(
            SoundboardWriteProtocol::UnstableOnly.room_soundboard_write_event_types(),
            &[ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE]
        );
        assert_eq!(
            SoundboardWriteProtocol::DualWrite.room_soundboard_write_event_types(),
            &[
                ROOM_SOUNDBOARD_EVENT_TYPE_STABLE,
                ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE
            ]
        );
        assert_eq!(
            SoundboardWriteProtocol::StableOnly.room_soundboard_write_event_types(),
            &[ROOM_SOUNDBOARD_EVENT_TYPE_STABLE]
        );
        assert_eq!(
            SoundboardWriteProtocol::UnstableOnly.soundboard_rooms_write_event_types(),
            &[SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE]
        );
        assert_eq!(
            SoundboardWriteProtocol::DualWrite.soundboard_rooms_write_event_types(),
            &[
                SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE,
                SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE
            ]
        );
        assert_eq!(
            SoundboardWriteProtocol::StableOnly.soundboard_rooms_write_event_types(),
            &[SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE]
        );
        assert_eq!(
            SoundboardWriteProtocol::UnstableOnly.play_write_topic(),
            SOUNDBOARD_PLAY_TOPIC_UNSTABLE
        );
        assert_eq!(
            SoundboardWriteProtocol::DualWrite.play_write_topic(),
            SOUNDBOARD_PLAY_TOPIC_UNSTABLE
        );
        assert_eq!(
            SoundboardWriteProtocol::StableOnly.play_write_topic(),
            SOUNDBOARD_PLAY_TOPIC_STABLE
        );

        assert!(is_room_soundboard_event_type(
            ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE
        ));
        assert!(is_room_soundboard_event_type(
            ROOM_SOUNDBOARD_EVENT_TYPE_STABLE
        ));
        assert!(!is_room_soundboard_event_type("m.room.message"));

        assert!(is_soundboard_play_topic(SOUNDBOARD_PLAY_TOPIC_UNSTABLE));
        assert!(is_soundboard_play_topic(SOUNDBOARD_PLAY_TOPIC_STABLE));
        assert!(!is_soundboard_play_topic("com.tungstn.soundboard.stop"));

        // Dual-read state map merge: stable overrides unstable, AND explicit `{}` stable tombstone
        // suppresses stale unstable pack!
        let mut unstable = HashMap::new();
        unstable.insert(
            "legacy_only".to_owned(),
            as_map(json!({ "pack": { "display_name": "Legacy" }, "sounds": {} })),
        );
        unstable.insert(
            "migrated".to_owned(),
            as_map(json!({ "pack": { "display_name": "Old Unstable" }, "sounds": {} })),
        );
        unstable.insert(
            "deleted_after_migration".to_owned(),
            as_map(json!({ "pack": { "display_name": "Zombie" }, "sounds": {} })),
        );

        let mut stable = HashMap::new();
        stable.insert(
            "stable_only".to_owned(),
            as_map(json!({ "pack": { "display_name": "Stable Only" }, "sounds": {} })),
        );
        stable.insert(
            "migrated".to_owned(),
            as_map(json!({ "pack": { "display_name": "New Stable" }, "sounds": {} })),
        );
        stable.insert("deleted_after_migration".to_owned(), Map::new());

        let merged = merge_soundboard_state_maps(stable, unstable);
        assert_eq!(merged["legacy_only"]["pack"]["display_name"], "Legacy");
        assert_eq!(merged["stable_only"]["pack"]["display_name"], "Stable Only");
        assert_eq!(merged["migrated"]["pack"]["display_name"], "New Stable");
        assert!(
            merged["deleted_after_migration"].is_empty(),
            "stable empty tombstone must suppress stale unstable pack"
        );
        assert!(
            parse_soundboard_pack(
                "!r:example.org",
                "deleted_after_migration",
                SoundboardPackScope::Room,
                true,
                &merged["deleted_after_migration"],
            )
            .is_none()
        );

        // Dual-read account data gives strict precedence to stable (`m.soundboard.rooms`) once present,
        // including `{"rooms": {}}`, so deleted subscriptions are NEVER resurrected from stale unstable data,
        // and falls back to unstable (`moe.crafty.soundboard_rooms`) when stable is absent (`None`).
        let stable_present = as_map(json!({
            "org.example.stable_ext": "keep-me",
            "rooms": {
                "!room-a:example.org": { "pack1": { "primary": true } },
                "!room-b:example.org": { "pack2": {} }
            }
        }));
        let unstable_stale = as_map(json!({
            "org.example.unstable_ext": "legacy",
            "rooms": {
                "!room-a:example.org": { "pack1": { "primary": false }, "deleted_pack": {} },
                "!legacy:example.org": { "old": {} }
            }
        }));
        let resolved_stable =
            merge_soundboard_rooms_account_data(Some(stable_present), Some(unstable_stale.clone()));
        assert_eq!(resolved_stable["org.example.stable_ext"], "keep-me");
        assert_eq!(
            resolved_stable["rooms"]["!room-a:example.org"]["pack1"]["primary"],
            true
        );
        let stable_refs = parse_soundboard_room_refs(&resolved_stable);
        assert_eq!(stable_refs.len(), 2);
        assert!(
            stable_refs
                .iter()
                .all(|r| r.room_id != "!legacy:example.org" && r.pack_key != "deleted_pack"),
            "stale unstable entries must not be resurrected once stable m.soundboard.rooms exists"
        );

        // Explicit empty stable `{"rooms": {}}` MUST suppress stale unstable subscriptions (returns `[]`).
        let empty_stable = as_map(json!({ "rooms": {} }));
        let cleared =
            merge_soundboard_rooms_account_data(Some(empty_stable), Some(unstable_stale.clone()));
        assert!(
            parse_soundboard_room_refs(&cleared).is_empty(),
            "empty stable m.soundboard.rooms must suppress stale unstable entries"
        );

        // When stable is absent (`None`), fall back cleanly to unstable (`moe.crafty.soundboard_rooms`).
        let fallback_unstable = merge_soundboard_rooms_account_data(None, Some(unstable_stale));
        assert_eq!(fallback_unstable["org.example.unstable_ext"], "legacy");
        let fallback_refs = parse_soundboard_room_refs(&fallback_unstable);
        assert_eq!(fallback_refs.len(), 3);
        assert!(
            fallback_refs
                .iter()
                .any(|r| r.room_id == "!legacy:example.org" && r.pack_key == "old")
        );
    }

    #[test]
    fn encrypted_file_insert_update_placeholder_lookup_and_shared_pack_codecs() {
        use super::{
            SOUNDBOARD_EXT_SHARED_ROOM_ID, find_encrypted_file_in_pack_content,
            placeholder_encrypted_file_json, prepare_shared_pack_content, set_pack_shared_room_id,
            sound_entry_has_encrypted_file,
        };

        let placeholder = placeholder_encrypted_file_json();
        let placeholder_bytes = serde_json::to_vec(&placeholder).expect("serialize placeholder");
        assert!(
            (350..=600).contains(&placeholder_bytes.len()),
            "placeholder EncryptedFile JSON should realistically approximate ~450 bytes, got {}",
            placeholder_bytes.len()
        );

        let plaintext_sha = format_sha256_digest(b"OggS-secret-plaintext");
        let content = insert_sound_entry(
            Map::new(),
            SoundEntryCreate {
                shortcode: "secret_horn".to_owned(),
                media: SoundEntryMedia::EncryptedFile(placeholder.clone()),
                body: "Secret Horn".to_owned(),
                mimetype: "audio/ogg".to_owned(),
                size: 1024,
                duration_ms: Some(1200),
                emoji: Some("🔒".to_owned()),
                emoji_url: None,
                volume: 0.9,
                sha256: plaintext_sha.clone(),
            },
        )
        .expect("insert encrypted sound");

        let sound_obj = &content["sounds"]["secret_horn"];
        assert!(
            sound_obj.get("url").is_none(),
            "encrypted sound entry must omit top-level plaintext url"
        );
        assert!(sound_obj.get("file").is_some());
        assert_eq!(sound_obj["com.tungstn.soundboard.sha256"], plaintext_sha);
        assert!(sound_entry_has_encrypted_file(&content, "secret_horn"));

        let placeholder_url = placeholder["url"].as_str().expect("placeholder url");
        let found = find_encrypted_file_in_pack_content(&content, placeholder_url)
            .expect("must extract typed EncryptedFile by mxc");
        assert_eq!(found.url.as_str(), placeholder_url);

        // Switching from encrypted to plaintext removes `file` and sets `url`;
        // setting both url and encrypted_file is rejected with InvalidInput.
        assert!(matches!(
            update_sound_entry(
                content.clone(),
                "secret_horn",
                SoundEntryUpdate {
                    url: Some("mxc://example.org/plain".to_owned()),
                    encrypted_file: Some(placeholder.clone()),
                    ..SoundEntryUpdate::default()
                },
            ),
            Err(CoreError::InvalidInput(_))
        ));

        // Add a plaintext sound, set `shared_room_id` on personal vault pack, and prepare shared copy.
        let with_plain = insert_sound_entry(
            content,
            SoundEntryCreate {
                shortcode: "public_horn".to_owned(),
                media: SoundEntryMedia::PlainUrl("mxc://example.org/public".to_owned()),
                body: "Public Horn".to_owned(),
                mimetype: "audio/ogg".to_owned(),
                size: 512,
                duration_ms: Some(800),
                emoji: None,
                emoji_url: None,
                volume: 1.0,
                sha256: format_sha256_digest(b"OggS-public"),
            },
        )
        .expect("insert public sound");

        assert!(matches!(
            set_pack_shared_room_id(with_plain.clone(), "not-a-room-id"),
            Err(CoreError::InvalidInput(_))
        ));
        let with_shared_ref = set_pack_shared_room_id(with_plain, "!shared-room:example.org")
            .expect("set shared_room_id");
        assert_eq!(
            with_shared_ref[SOUNDBOARD_EXT_SHARED_ROOM_ID],
            "!shared-room:example.org"
        );

        // `parse_soundboard_pack` populates `shared_room_id` only for Personal scope.
        let personal_pack = parse_soundboard_pack(
            "!vault:example.org",
            "memes",
            SoundboardPackScope::Personal,
            true,
            &with_shared_ref,
        )
        .expect("personal pack");
        assert_eq!(
            personal_pack.shared_room_id.as_deref(),
            Some("!shared-room:example.org")
        );
        let room_pack = parse_soundboard_pack(
            "!room:example.org",
            "memes",
            SoundboardPackScope::Room,
            true,
            &with_shared_ref,
        )
        .expect("room pack");
        assert_eq!(room_pack.shared_room_id, None);

        // `prepare_shared_pack_content` strips `shared_room_id` and any encrypted `file` sounds.
        let shared_copy =
            prepare_shared_pack_content(&with_shared_ref).expect("prepare shared copy");
        assert!(shared_copy.get(SOUNDBOARD_EXT_SHARED_ROOM_ID).is_none());
        let shared_sounds = shared_copy["sounds"].as_object().expect("sounds map");
        assert!(shared_sounds.contains_key("public_horn"));
        assert!(!shared_sounds.contains_key("secret_horn"));

        // Empty pack (0 sounds) MUST be rejected with InvalidInput.
        let empty_pack = as_map(json!({ "pack": { "display_name": "Empty" }, "sounds": {} }));
        assert!(matches!(
            prepare_shared_pack_content(&empty_pack),
            Err(CoreError::InvalidInput(_))
        ));
    }
}
