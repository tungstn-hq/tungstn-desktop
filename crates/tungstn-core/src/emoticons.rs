//! Emoticon/sticker pack management.

pub use tungstn_ipc_types::{
    AccountImagePackRoomRef, EmojiRepairRunResult, Emoticon, EmoticonPack, EmoticonPackRef,
    EmoticonUsage, ImagePack, ImagePackImage, RoomEmoticonState, TungstnEmojiMeta,
    TungstnEmojiRepair, TungstnEmojiRepairRequest,
};

pub(crate) mod content;

/// Maximum allowed size in bytes for custom emoji, stickers, and pack avatars.
/// Aligned with [`crate::emoji_cache::MAX_BLOB_BYTES`] (8 MiB).
pub const MAX_EMOTICON_BYTES: usize = crate::emoji_cache::MAX_BLOB_BYTES;

/// Enforce the coherent 8 MiB emoticon/sticker upload limit.
pub fn ensure_emoticon_size(len: usize) -> crate::error::Result<()> {
    if len > MAX_EMOTICON_BYTES {
        return Err(crate::error::CoreError::EmoticonTooLarge {
            max: MAX_EMOTICON_BYTES as u64,
            current: len as u64,
        });
    }
    Ok(())
}

/// Validate that the given bytes match the expected prefixed-base64 SHA-256 hash.
///
/// Expected format: `"base64:<standard-base64-encoded-sha256>"`.
/// Returns `false` for any unknown format or decode error.
pub fn verify_sha256(data: &[u8], expected: &str) -> bool {
    use base64::{Engine as _, engine::general_purpose};
    use sha2::{Digest, Sha256};

    let Some(b64) = expected.strip_prefix("base64:") else {
        return false;
    };
    let Ok(expected_bytes) = general_purpose::STANDARD.decode(b64) else {
        return false;
    };
    let computed = Sha256::digest(data);
    computed.as_slice() == expected_bytes.as_slice()
}

/// Return the best available URL for an emoticon.
///
/// Prefers the repair URL (from a verified repair sidecar) when present,
/// falling back to the base image pack URL.
pub fn best_url(emoticon: &Emoticon) -> &str {
    emoticon
        .repair_url
        .as_deref()
        .unwrap_or(emoticon.url.as_str())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{EmoticonPackRef, TungstnEmojiMeta, TungstnEmojiRepair, TungstnEmojiRepairRequest};

    #[test]
    fn tungstn_emoji_meta_round_trips_through_json() {
        let meta = TungstnEmojiMeta {
            emoji_id: "te_123".to_string(),
            pack_ref: EmoticonPackRef {
                room_id: "!room:example.org".to_string(),
                pack_state_key: "fun".to_string(),
                image_key: "blobcat".to_string(),
            },
            shortcode: "blobcat".to_string(),
            sha256: "base64:test".to_string(),
            mime: "image/webp".to_string(),
            width: Some(64),
            height: Some(64),
            deleted: false,
        };

        let value = serde_json::to_value(&meta).expect("serialize meta");
        assert_eq!(value["pack_ref"]["pack_state_key"], "fun");
        let decoded: TungstnEmojiMeta = serde_json::from_value(value).expect("deserialize meta");
        assert_eq!(decoded.emoji_id, "te_123");
        assert_eq!(decoded.mime, "image/webp");
    }

    #[test]
    fn verify_sha256_accepts_matching_bytes() {
        use base64::{Engine as _, engine::general_purpose};
        use sha2::{Digest, Sha256};

        let data = b"hello emoji";
        let hash = Sha256::digest(data);
        let expected = format!("base64:{}", general_purpose::STANDARD.encode(hash));
        assert!(super::verify_sha256(data, &expected));
    }

    #[test]
    fn verify_sha256_rejects_mismatched_bytes() {
        use base64::{Engine as _, engine::general_purpose};
        use sha2::{Digest, Sha256};

        let data = b"hello emoji";
        let hash = Sha256::digest(data);
        let expected = format!("base64:{}", general_purpose::STANDARD.encode(hash));
        assert!(!super::verify_sha256(b"different bytes", &expected));
    }

    #[test]
    fn verify_sha256_rejects_missing_prefix() {
        assert!(!super::verify_sha256(b"data", "notbase64:abc"));
    }

    #[test]
    fn tungstn_emoji_repair_round_trips_through_json() {
        let repair = TungstnEmojiRepair {
            emoji_id: "te_123".to_string(),
            sha256: "base64:test".to_string(),
            mxc_url: "mxc://example.org/blobcat".to_string(),
            mirrors: vec!["mxc://mirror/blobcat".to_string()],
            uploaded_by: "@alice:example.org".to_string(),
            uploaded_at: 1775779200000,
            verified_at: Some(1775779205000),
        };

        let value = serde_json::to_value(&repair).expect("serialize repair");
        assert_eq!(
            value,
            json!({
                "emoji_id": "te_123",
                "sha256": "base64:test",
                "mxc_url": "mxc://example.org/blobcat",
                "mirrors": ["mxc://mirror/blobcat"],
                "uploaded_by": "@alice:example.org",
                "uploaded_at": 1775779200000_i64,
                "verified_at": 1775779205000_i64
            })
        );
        let decoded: TungstnEmojiRepair =
            serde_json::from_value(value).expect("deserialize repair");
        assert_eq!(decoded.mxc_url, "mxc://example.org/blobcat");
    }

    #[test]
    fn tungstn_emoji_repair_request_round_trips_through_json() {
        let request = TungstnEmojiRepairRequest {
            emoji_id: "te_123".to_string(),
            sha256: "base64:test".to_string(),
            requested_by: "@alice:example.org".to_string(),
            requested_at: 1775779200000,
            last_known_url: Some("mxc://example.org/blobcat".to_string()),
            attempts: 2,
            claimed_by: Some("@alice:example.org".to_string()),
            claimed_until: Some(1775779260000),
            last_error: Some("upload failed".to_string()),
        };

        let value = serde_json::to_value(&request).expect("serialize request");
        assert_eq!(
            value,
            json!({
                "emoji_id": "te_123",
                "sha256": "base64:test",
                "requested_by": "@alice:example.org",
                "requested_at": 1775779200000_i64,
                "last_known_url": "mxc://example.org/blobcat",
                "attempts": 2_u32,
                "claimed_by": "@alice:example.org",
                "claimed_until": 1775779260000_i64,
                "last_error": "upload failed"
            })
        );
        let decoded: TungstnEmojiRepairRequest =
            serde_json::from_value(value).expect("deserialize request");
        assert_eq!(decoded.attempts, 2);
        assert_eq!(decoded.claimed_by.as_deref(), Some("@alice:example.org"));
    }

    #[test]
    fn ensure_emoticon_size_enforces_eight_mib_limit() {
        assert_eq!(super::MAX_EMOTICON_BYTES, 8 * 1024 * 1024);
        assert!(super::ensure_emoticon_size(super::MAX_EMOTICON_BYTES).is_ok());
        let err = super::ensure_emoticon_size(super::MAX_EMOTICON_BYTES + 1)
            .expect_err("payload over 8 MiB must fail");
        assert!(matches!(
            err,
            crate::error::CoreError::EmoticonTooLarge {
                max,
                current,
            } if max == super::MAX_EMOTICON_BYTES as u64
                && current == (super::MAX_EMOTICON_BYTES + 1) as u64
        ));
    }
}
