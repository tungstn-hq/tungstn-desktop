//! Bundled default soundboard pack (`Tungstn`) shipped with the client.
//!
//! Clips are stored as compact 48 kHz OGG/Opus assets embedded in `tungstn-core`
//! so local previews and self-echoes work instantaneously offline with zero vault
//! room creation. When broadcast in a voice call, clips are lazily uploaded once
//! per account to the sender's homeserver so standard MSC4577 receivers on any
//! Matrix client can play them, while Tungstn receivers match the verified
//! SHA-256 digest directly against the bundled bytes without any download.

use std::sync::OnceLock;

use tungstn_ipc_types::{SoundboardItem, SoundboardPack, SoundboardPackScope};

use crate::{
    error::{CoreError, Result, SoundboardErrorCode},
    soundboard::{format_sha256_digest, parse_sha256_digest},
    soundboard_cache::CachedSoundboardAudio,
};

/// RFC 2606 reserved server name for built-in soundboard MXC URIs.
pub const BUILTIN_SOUNDBOARD_SERVER_NAME: &str = "builtin.tungstn.invalid";
/// Prefix shared by all built-in soundboard MXC URIs.
pub const BUILTIN_SOUNDBOARD_MXC_PREFIX: &str = "mxc://builtin.tungstn.invalid/";
/// Synthetic `!`-prefixed room ID identifying the built-in pack in favorites and entrance refs.
pub const BUILTIN_SOUNDBOARD_ROOM_ID: &str = "!builtin:tungstn.invalid";
/// Pack key for the default Tungstn soundboard pack.
pub const DEFAULT_SOUNDBOARD_PACK_KEY: &str = "tungstn";
/// Display title for the default Tungstn soundboard pack.
pub const DEFAULT_SOUNDBOARD_PACK_DISPLAY_NAME: &str = "Tungstn";
/// Attribution string for the default Tungstn soundboard pack.
pub const DEFAULT_SOUNDBOARD_PACK_ATTRIBUTION: &str = "Built-in Tungstn soundboard";

const BUILTIN_AUDIO_MIME: &str = "audio/ogg";

struct RawBuiltinClip {
    shortcode: &'static str,
    body: &'static str,
    emoji: &'static str,
    duration_ms: u64,
    bytes: &'static [u8],
}

const RAW_DEFAULT_CLIPS: &[RawBuiltinClip] = &[
    RawBuiltinClip {
        shortcode: "airhorn",
        body: "Airhorn",
        emoji: "📣",
        duration_ms: 1_557,
        bytes: include_bytes!("../assets/default_soundboard/airhorn.ogg"),
    },
    RawBuiltinClip {
        shortcode: "applause",
        body: "Applause",
        emoji: "👏",
        duration_ms: 5_096,
        bytes: include_bytes!("../assets/default_soundboard/applause.ogg"),
    },
    RawBuiltinClip {
        shortcode: "badum_tsh",
        body: "Ba Dum Tss",
        emoji: "🥁",
        duration_ms: 1_897,
        bytes: include_bytes!("../assets/default_soundboard/badum_tsh.ogg"),
    },
    RawBuiltinClip {
        shortcode: "crickets",
        body: "Crickets",
        emoji: "🦗",
        duration_ms: 2_001,
        bytes: include_bytes!("../assets/default_soundboard/crickets.ogg"),
    },
    RawBuiltinClip {
        shortcode: "heavenly_choir",
        body: "Heavenly Choir",
        emoji: "😇",
        duration_ms: 3_106,
        bytes: include_bytes!("../assets/default_soundboard/heavenly_choir.ogg"),
    },
    RawBuiltinClip {
        shortcode: "quack",
        body: "Quack",
        emoji: "🦆",
        duration_ms: 276,
        bytes: include_bytes!("../assets/default_soundboard/quack.ogg"),
    },
    RawBuiltinClip {
        shortcode: "rooster",
        body: "Rooster",
        emoji: "🐓",
        duration_ms: 2_427,
        bytes: include_bytes!("../assets/default_soundboard/rooster.ogg"),
    },
    RawBuiltinClip {
        shortcode: "three_wolf_moon",
        body: "Three Wolf Moon",
        emoji: "🐺",
        duration_ms: 4_858,
        bytes: include_bytes!("../assets/default_soundboard/three_wolf_moon.ogg"),
    },
    RawBuiltinClip {
        shortcode: "wilhelm_scream",
        body: "Wilhelm Scream",
        emoji: "😱",
        duration_ms: 1_447,
        bytes: include_bytes!("../assets/default_soundboard/wilhelm_scream.ogg"),
    },
];

/// Materialized metadata and static audio bytes for a built-in soundboard clip.
#[derive(Debug)]
pub struct BuiltinSoundboardClip {
    pub shortcode: &'static str,
    pub body: &'static str,
    pub emoji: &'static str,
    pub duration_ms: u64,
    pub mxc: String,
    pub sha256: String,
    pub bytes: &'static [u8],
}

static BUILTIN_CLIPS: OnceLock<Vec<BuiltinSoundboardClip>> = OnceLock::new();

/// All bundled default soundboard clips in display order.
pub fn default_soundboard_clips() -> &'static [BuiltinSoundboardClip] {
    BUILTIN_CLIPS
        .get_or_init(|| {
            RAW_DEFAULT_CLIPS
                .iter()
                .map(|raw| BuiltinSoundboardClip {
                    shortcode: raw.shortcode,
                    body: raw.body,
                    emoji: raw.emoji,
                    duration_ms: raw.duration_ms,
                    mxc: format!("{BUILTIN_SOUNDBOARD_MXC_PREFIX}{}", raw.shortcode),
                    sha256: format_sha256_digest(raw.bytes),
                    bytes: raw.bytes,
                })
                .collect()
        })
        .as_slice()
}

/// Build the projected list of built-in soundboard packs (`Tungstn`).
pub fn builtin_soundboard_packs() -> Vec<SoundboardPack> {
    let sounds = default_soundboard_clips()
        .iter()
        .map(|clip| SoundboardItem {
            shortcode: clip.shortcode.to_owned(),
            url: clip.mxc.clone(),
            body: Some(clip.body.to_owned()),
            mimetype: Some(BUILTIN_AUDIO_MIME.to_owned()),
            size: u64::try_from(clip.bytes.len()).ok(),
            duration_ms: Some(clip.duration_ms),
            emoji: Some(clip.emoji.to_owned()),
            emoji_url: None,
            volume: 1.0,
            sha256: Some(clip.sha256.clone()),
            has_encrypted_file: false,
        })
        .collect();

    vec![SoundboardPack {
        room_id: BUILTIN_SOUNDBOARD_ROOM_ID.to_owned(),
        pack_key: DEFAULT_SOUNDBOARD_PACK_KEY.to_owned(),
        scope: SoundboardPackScope::BuiltIn,
        display_name: Some(DEFAULT_SOUNDBOARD_PACK_DISPLAY_NAME.to_owned()),
        avatar_url: None,
        attribution: Some(DEFAULT_SOUNDBOARD_PACK_ATTRIBUTION.to_owned()),
        shared_room_id: None,
        can_edit: false,
        sounds,
        raw_content_bytes: 0,
    }]
}

/// Returns `true` if `mxc` uses the reserved built-in soundboard MXC namespace.
pub fn is_builtin_soundboard_mxc(mxc: &str) -> bool {
    mxc.starts_with(BUILTIN_SOUNDBOARD_MXC_PREFIX)
}

/// Look up a bundled built-in clip by its synthetic `mxc://builtin.tungstn.invalid/<shortcode>` URI.
pub fn find_builtin_clip_by_mxc(mxc: &str) -> Option<&'static BuiltinSoundboardClip> {
    let shortcode = mxc.strip_prefix(BUILTIN_SOUNDBOARD_MXC_PREFIX)?;
    default_soundboard_clips()
        .iter()
        .find(|clip| clip.shortcode == shortcode)
}

/// Look up a bundled built-in clip by its canonical `"base64:<sha256>"` digest.
pub fn find_builtin_clip_by_sha256(sha256: &str) -> Option<&'static BuiltinSoundboardClip> {
    parse_sha256_digest(sha256)?;
    default_soundboard_clips()
        .iter()
        .find(|clip| clip.sha256 == sha256)
}

/// Resolve a bundled built-in soundboard clip from RAM without network or disk I/O.
///
/// Matches either a direct `mxc://builtin.tungstn.invalid/<shortcode>` URI or a
/// federated `mxc://` URI whose verified `expected_sha256` matches one of the
/// public bundled clips. Unknown URIs under `builtin.tungstn.invalid` fail
/// closed with `M_NOT_FOUND` so callers never hit the network for `.invalid`.
pub fn read_builtin_soundboard_audio(
    mxc: &str,
    expected_sha256: Option<&str>,
) -> Result<Option<CachedSoundboardAudio>> {
    if let Some(expected) = expected_sha256
        && parse_sha256_digest(expected).is_none()
    {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::HashMismatch,
            "Invalid soundboard SHA-256 digest",
        ));
    }

    if is_builtin_soundboard_mxc(mxc) {
        let Some(clip) = find_builtin_clip_by_mxc(mxc) else {
            return Err(CoreError::MatrixApi {
                kind: "M_NOT_FOUND".to_owned(),
                code: Some("404".to_owned()),
                msg: "Built-in soundboard clip not found".to_owned(),
            });
        };
        if let Some(expected) = expected_sha256
            && expected != clip.sha256
        {
            return Err(CoreError::soundboard(
                SoundboardErrorCode::HashMismatch,
                "Soundboard clip SHA-256 digest does not match",
            ));
        }
        return Ok(Some(CachedSoundboardAudio {
            bytes: clip.bytes.to_vec(),
            content_type: BUILTIN_AUDIO_MIME,
            sha256: clip.sha256.clone(),
        }));
    }

    if let Some(expected) = expected_sha256
        && let Some(clip) = find_builtin_clip_by_sha256(expected)
    {
        return Ok(Some(CachedSoundboardAudio {
            bytes: clip.bytes.to_vec(),
            content_type: BUILTIN_AUDIO_MIME,
            sha256: clip.sha256.clone(),
        }));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use tungstn_ipc_types::SoundboardPackScope;

    use super::{
        BUILTIN_SOUNDBOARD_ROOM_ID, DEFAULT_SOUNDBOARD_PACK_DISPLAY_NAME,
        DEFAULT_SOUNDBOARD_PACK_KEY, builtin_soundboard_packs, default_soundboard_clips,
        find_builtin_clip_by_mxc, find_builtin_clip_by_sha256, is_builtin_soundboard_mxc,
        read_builtin_soundboard_audio,
    };
    use crate::{
        error::{CoreError, SoundboardErrorCode},
        media::validated_mxc,
        soundboard::{
            MAX_SOUNDBOARD_UPLOAD_BYTES, format_sha256_digest, is_valid_create_shortcode,
            parse_sha256_digest, validate_create_body, validate_emoji,
        },
        soundboard_audio_bounds::validate_soundboard_audio_container,
    };

    #[test]
    fn default_tungstn_pack_clips_pass_all_soundboard_validators() {
        let packs = builtin_soundboard_packs();
        assert_eq!(packs.len(), 1);
        let pack = &packs[0];
        assert_eq!(pack.room_id, BUILTIN_SOUNDBOARD_ROOM_ID);
        assert_eq!(pack.pack_key, DEFAULT_SOUNDBOARD_PACK_KEY);
        assert_eq!(
            pack.display_name.as_deref(),
            Some(DEFAULT_SOUNDBOARD_PACK_DISPLAY_NAME)
        );
        assert_eq!(pack.scope, SoundboardPackScope::BuiltIn);
        assert!(!pack.can_edit);
        assert_eq!(pack.sounds.len(), 9);

        let mut seen_shortcodes = HashSet::new();
        let mut seen_digests = HashSet::new();
        for clip in default_soundboard_clips() {
            assert!(
                seen_shortcodes.insert(clip.shortcode),
                "duplicate built-in shortcode {}",
                clip.shortcode
            );
            assert!(
                is_valid_create_shortcode(clip.shortcode),
                "invalid shortcode {}",
                clip.shortcode
            );
            assert!(
                validate_create_body(clip.body).is_ok(),
                "invalid body {}",
                clip.body
            );
            assert_eq!(
                validate_emoji(clip.emoji).as_deref(),
                Some(clip.emoji),
                "invalid emoji for {}",
                clip.shortcode
            );
            assert!(
                validated_mxc(&clip.mxc).is_some(),
                "invalid built-in mxc {}",
                clip.mxc
            );
            assert!(is_builtin_soundboard_mxc(&clip.mxc));
            assert!(
                parse_sha256_digest(&clip.sha256).is_some(),
                "invalid sha256 for {}",
                clip.shortcode
            );
            assert!(
                seen_digests.insert(clip.sha256.as_str()),
                "duplicate audio digest for {}",
                clip.shortcode
            );
            assert!(!clip.bytes.is_empty());
            assert!(
                clip.bytes.len() <= MAX_SOUNDBOARD_UPLOAD_BYTES,
                "clip {} exceeds upload cap ({} bytes)",
                clip.shortcode,
                clip.bytes.len()
            );
            assert_eq!(
                validate_soundboard_audio_container(clip.bytes),
                Ok("audio/ogg"),
                "clip {} must pass fail-closed OGG container validation",
                clip.shortcode
            );
            assert!(clip.duration_ms > 0 && clip.duration_ms <= 6_000);
        }
    }

    #[test]
    fn read_builtin_audio_handles_direct_mxc_sha_fast_path_and_failures() {
        let airhorn = find_builtin_clip_by_mxc("mxc://builtin.tungstn.invalid/airhorn")
            .expect("airhorn clip");

        // Direct built-in MXC lookup without sha256.
        let direct = read_builtin_soundboard_audio(&airhorn.mxc, None)
            .expect("direct lookup succeeds")
            .expect("direct clip found");
        assert_eq!(direct.content_type, "audio/ogg");
        assert_eq!(direct.sha256, airhorn.sha256);
        assert_eq!(direct.bytes, airhorn.bytes);

        // Federated MXC with matching built-in sha256 resolves locally without network.
        let by_sha = read_builtin_soundboard_audio(
            "mxc://peer.example.org/uploaded123",
            Some(&airhorn.sha256),
        )
        .expect("sha fast-path succeeds")
        .expect("sha clip found");
        assert_eq!(by_sha.bytes, airhorn.bytes);
        assert_eq!(
            find_builtin_clip_by_sha256(&airhorn.sha256).map(|c| c.shortcode),
            Some("airhorn")
        );

        // Wrong sha256 against built-in MXC fails closed with HashMismatch.
        let wrong_sha = format_sha256_digest(b"not-airhorn");
        let mismatch = read_builtin_soundboard_audio(&airhorn.mxc, Some(&wrong_sha))
            .expect_err("hash mismatch must fail");
        assert!(matches!(
            mismatch,
            CoreError::Soundboard {
                code: SoundboardErrorCode::HashMismatch,
                ..
            }
        ));

        // Unknown shortcode under builtin.tungstn.invalid returns M_NOT_FOUND (never network).
        let missing =
            read_builtin_soundboard_audio("mxc://builtin.tungstn.invalid/does_not_exist", None)
                .expect_err("unknown built-in clip must fail");
        assert!(matches!(
            missing,
            CoreError::MatrixApi { ref kind, .. } if kind == "M_NOT_FOUND"
        ));

        // Unrelated MXC with unrelated sha256 returns None so normal cache/MSC3916 fetch runs.
        let unrelated =
            read_builtin_soundboard_audio("mxc://peer.example.org/custom", Some(&wrong_sha))
                .expect("unrelated lookup returns Ok(None)");
        assert!(unrelated.is_none());
    }
}
