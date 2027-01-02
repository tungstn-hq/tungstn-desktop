use uuid::Uuid;

use crate::emoji_cache::fetch_emoticon_media;
use crate::emoticons::{EmoticonPackRef, TungstnEmojiMeta, TungstnEmojiRepair};
use crate::error::Result;
use crate::room::{TUNGSTN_EMOJI_META_EVENT_TYPE, TUNGSTN_EMOJI_REPAIR_EVENT_TYPE};

use super::super::state::get_emoticon_state;
use super::repair_requests::{delete_emoticon_repair_request, ensure_request_claimed_by};
use super::{RoomEmoticons, digest_sha256, send_state_event_raw};

fn repair_for_verified_location(
    handle: &RoomEmoticons,
    meta: &TungstnEmojiMeta,
    mxc_url: String,
) -> TungstnEmojiRepair {
    let now = chrono::Utc::now().timestamp_millis();
    TungstnEmojiRepair {
        emoji_id: meta.emoji_id.clone(),
        sha256: meta.sha256.clone(),
        mxc_url,
        mirrors: Vec::new(),
        uploaded_by: handle.room.own_user_id().to_string(),
        uploaded_at: now,
        verified_at: Some(now),
    }
}

pub(crate) async fn upsert_emoticon_metadata(
    handle: &RoomEmoticons,
    metadata: TungstnEmojiMeta,
) -> Result<()> {
    let emoji_id = metadata.emoji_id.clone();
    send_state_event_raw(
        handle,
        TUNGSTN_EMOJI_META_EVENT_TYPE,
        &emoji_id,
        serde_json::to_value(metadata)?,
    )
    .await
}

pub(crate) async fn delete_emoticon_metadata(handle: &RoomEmoticons, emoji_id: &str) -> Result<()> {
    send_state_event_raw(
        handle,
        TUNGSTN_EMOJI_META_EVENT_TYPE,
        emoji_id,
        serde_json::json!({}),
    )
    .await
}

pub(crate) async fn upsert_emoticon_repair(
    handle: &RoomEmoticons,
    repair: TungstnEmojiRepair,
) -> Result<()> {
    let emoji_id = repair.emoji_id.clone();
    send_state_event_raw(
        handle,
        TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
        &emoji_id,
        serde_json::to_value(repair)?,
    )
    .await?;
    delete_emoticon_repair_request(handle, &emoji_id).await
}

pub(crate) async fn delete_emoticon_repair(handle: &RoomEmoticons, emoji_id: &str) -> Result<()> {
    send_state_event_raw(
        handle,
        TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
        emoji_id,
        serde_json::json!({}),
    )
    .await
}

/// Publish a verified repair location for an existing emoji.
///
/// Looks up the existing non-deleted meta sidecar for `emoji_id` to copy
/// the `sha256`, then writes a `com.tungstn.emoji.repair` sidecar with the
/// caller as `uploaded_by` and `verified_at` set to now.
///
/// Intended for users who have `can_repair` authority but not full `can_edit`
/// authority — the image pack itself is not touched.
pub(crate) async fn publish_repair_location(
    handle: &RoomEmoticons,
    emoji_id: &str,
    mxc_url: String,
    mirrors: Vec<String>,
) -> Result<()> {
    let state = get_emoticon_state(handle).await?;
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(request) = state
        .repair_requests
        .iter()
        .find(|request| request.emoji_id == emoji_id)
    {
        ensure_request_claimed_by(request, handle.room.own_user_id().as_str(), now)?;
    }
    let meta = state
        .emoji_meta
        .iter()
        .find(|meta| meta.emoji_id == emoji_id && !meta.deleted)
        .ok_or_else(|| anyhow::anyhow!("Emoji metadata not found for {emoji_id}"))?
        .clone();

    let repair = TungstnEmojiRepair {
        emoji_id: meta.emoji_id.clone(),
        sha256: meta.sha256.clone(),
        mxc_url,
        mirrors,
        uploaded_by: handle.room.own_user_id().to_string(),
        uploaded_at: now,
        verified_at: Some(now),
    };
    upsert_emoticon_repair(handle, repair).await
}

/// Build an updated meta sidecar with a new `image_key`.
///
/// Pure function — does not touch the emoji_id (no new bytes = no new identity).
fn apply_relink(meta: TungstnEmojiMeta, new_image_key: &str) -> TungstnEmojiMeta {
    TungstnEmojiMeta {
        pack_ref: EmoticonPackRef {
            room_id: meta.pack_ref.room_id.clone(),
            pack_state_key: meta.pack_ref.pack_state_key.clone(),
            image_key: new_image_key.to_string(),
        },
        shortcode: new_image_key.to_string(),
        ..meta
    }
}

/// Relink an orphaned meta sidecar to a new image key in the same pack.
///
/// When a foreign client renames an image key the existing meta sidecar
/// becomes orphaned. This function updates the sidecar's `pack_ref.image_key`
/// without minting a new `emoji_id` — no new bytes means no new identity.
pub(crate) async fn relink_emoticon_metadata(
    handle: &RoomEmoticons,
    emoji_id: &str,
    new_image_key: &str,
) -> Result<()> {
    let state = get_emoticon_state(handle).await?;
    let meta = state
        .emoji_meta
        .iter()
        .find(|meta| meta.emoji_id == emoji_id && !meta.deleted)
        .ok_or_else(|| anyhow::anyhow!("Emoji metadata not found for {emoji_id}"))?
        .clone();
    upsert_emoticon_metadata(handle, apply_relink(meta, new_image_key)).await
}

pub(crate) async fn synthesize_missing_emoticon_sidecars(handle: &RoomEmoticons) -> Result<usize> {
    let state = get_emoticon_state(handle).await?;
    let client = handle.room.client();
    let mut synthesized = 0usize;

    let missing = state
        .packs
        .iter()
        .flat_map(|pack| &pack.emoticons)
        .filter(|emoticon| emoticon.missing_sidecar)
        .take(crate::emoji_cache::MAX_ROOM_BLOBS);
    for emoticon in missing {
        let Some(pack_ref) = emoticon.pack_ref.clone() else {
            continue;
        };
        let (bytes, mime) = match fetch_emoticon_media(&client, &emoticon.image.url).await {
            Ok(result) => result,
            Err(e) => {
                tracing::warn!(
                    url = %emoticon.image.url,
                    shortcode = %emoticon.shortcode,
                    error = %e,
                    "Skipping emoji with unavailable media during sidecar synthesis"
                );
                continue;
            }
        };
        let sha256 = digest_sha256(&bytes);

        let metadata = TungstnEmojiMeta {
            emoji_id: format!("te_{}", Uuid::new_v4().simple()),
            pack_ref: pack_ref.clone(),
            shortcode: emoticon.shortcode.clone(),
            sha256: sha256.clone(),
            mime: mime.clone(),
            width: None,
            height: None,
            deleted: false,
        };

        upsert_emoticon_metadata(handle, metadata.clone()).await?;
        upsert_emoticon_repair(
            handle,
            repair_for_verified_location(handle, &metadata, emoticon.image.url.clone()),
        )
        .await?;
        synthesized += 1;
    }

    Ok(synthesized)
}

#[cfg(test)]
mod repairs_tests {
    use crate::emoticons::{EmoticonPackRef, TungstnEmojiMeta};

    use super::apply_relink;

    fn make_test_meta(emoji_id: &str, pack_state_key: &str, image_key: &str) -> TungstnEmojiMeta {
        TungstnEmojiMeta {
            emoji_id: emoji_id.to_string(),
            pack_ref: EmoticonPackRef {
                room_id: "!room:example.org".to_string(),
                pack_state_key: pack_state_key.to_string(),
                image_key: image_key.to_string(),
            },
            shortcode: image_key.to_string(),
            sha256: "base64:abc".to_string(),
            mime: "image/webp".to_string(),
            width: Some(64),
            height: Some(64),
            deleted: false,
        }
    }

    #[test]
    fn apply_relink_updates_image_key_and_shortcode_preserving_identity() {
        let original = make_test_meta("te_abc", "fun", "wave");
        let relinked = apply_relink(original, "wave_v2");

        // Identity must not change — no new bytes means no new emoji_id.
        assert_eq!(relinked.emoji_id, "te_abc");
        // Pack membership is preserved.
        assert_eq!(relinked.pack_ref.pack_state_key, "fun");
        assert_eq!(relinked.pack_ref.room_id, "!room:example.org");
        // Image key and shortcode are updated.
        assert_eq!(relinked.pack_ref.image_key, "wave_v2");
        assert_eq!(relinked.shortcode, "wave_v2");
        // Content metadata is unchanged.
        assert_eq!(relinked.sha256, "base64:abc");
        assert_eq!(relinked.mime, "image/webp");
        assert_eq!(relinked.width, Some(64));
        assert_eq!(relinked.height, Some(64));
    }

    #[test]
    fn apply_relink_to_same_key_is_idempotent() {
        let original = make_test_meta("te_abc", "fun", "blobcat");
        let relinked = apply_relink(original, "blobcat");
        assert_eq!(relinked.pack_ref.image_key, "blobcat");
        assert_eq!(relinked.emoji_id, "te_abc");
    }
}
