use mime::Mime;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::emoticons::{
    EmoticonPackRef, EmoticonUsage, TungstnEmojiMeta, TungstnEmojiRepair,
    content::{object_field, usage_to_value},
};
use crate::error::Result;
use crate::room::LEGACY_ROOM_EMOTES_EVENT_TYPE;

use super::super::{RoomEmoticons, digest_sha256};

pub(super) fn insert_emoticon_content(
    mut content: Map<String, Value>,
    shortcode: &str,
    usage: EmoticonUsage,
    url: String,
    event_type: &str,
) -> Map<String, Value> {
    let mut images = object_field(&mut content, "images");
    let mut emote = Map::new();
    emote.insert("url".to_string(), Value::String(url));
    emote.insert(
        "display_name".to_string(),
        Value::String(shortcode.trim().to_string()),
    );
    if event_type == LEGACY_ROOM_EMOTES_EVENT_TYPE
        && let Some(usage) = usage_to_value(usage, true)
    {
        emote.insert("usage".to_string(), usage);
    }

    images.insert(shortcode.trim().to_string(), Value::Object(emote));
    content.insert("images".to_string(), Value::Object(images));
    content
}

pub(super) fn update_emoticon_content(
    mut content: Map<String, Value>,
    previous_shortcode: &str,
    shortcode: &str,
    usage: EmoticonUsage,
    url: Option<String>,
    event_type: &str,
) -> Result<Map<String, Value>> {
    let mut images = object_field(&mut content, "images");
    let Some(existing) = images.remove(previous_shortcode) else {
        return Err(crate::error::CoreError::msg(
            "Emoticon not found".to_string(),
        ));
    };

    let mut emote = existing.as_object().cloned().unwrap_or_default();
    emote.insert(
        "display_name".to_string(),
        Value::String(shortcode.trim().to_string()),
    );
    if event_type == LEGACY_ROOM_EMOTES_EVENT_TYPE {
        if let Some(usage) = usage_to_value(usage, true) {
            emote.insert("usage".to_string(), usage);
        } else {
            emote.remove("usage");
        }
    } else {
        emote.remove("usage");
    }
    if let Some(url) = url {
        emote.insert("url".to_string(), Value::String(url));
    }

    images.insert(shortcode.trim().to_string(), Value::Object(emote));
    content.insert("images".to_string(), Value::Object(images));
    Ok(content)
}

pub(super) fn delete_emoticon_content(
    mut content: Map<String, Value>,
    shortcode: &str,
) -> Map<String, Value> {
    let mut images = object_field(&mut content, "images");
    images.remove(shortcode);
    content.insert("images".to_string(), Value::Object(images));
    content
}

pub(super) async fn upload_emoticon_media(
    handle: &RoomEmoticons,
    prepared: &crate::image_upload::PreparedMedia,
) -> Result<String> {
    let mime: Mime = prepared.mime_type.parse()?;
    let response = handle
        .room
        .client()
        .media()
        .upload(&mime, prepared.bytes.clone(), None)
        .await?;
    Ok(response.content_uri.to_string())
}

pub(super) fn new_meta(
    handle: &RoomEmoticons,
    state_key: &str,
    shortcode: &str,
    data: &[u8],
    mime_type: &str,
) -> TungstnEmojiMeta {
    TungstnEmojiMeta {
        emoji_id: format!("te_{}", Uuid::new_v4().simple()),
        pack_ref: EmoticonPackRef {
            room_id: handle.room_id(),
            pack_state_key: state_key.to_string(),
            image_key: shortcode.to_string(),
        },
        shortcode: shortcode.to_string(),
        sha256: digest_sha256(data),
        mime: mime_type.to_string(),
        width: None,
        height: None,
        deleted: false,
    }
}

pub(super) fn repair_for_upload(
    handle: &RoomEmoticons,
    meta: &TungstnEmojiMeta,
    mxc_url: String,
) -> TungstnEmojiRepair {
    TungstnEmojiRepair {
        emoji_id: meta.emoji_id.clone(),
        sha256: meta.sha256.clone(),
        mxc_url,
        mirrors: Vec::new(),
        uploaded_by: handle.room.own_user_id().to_string(),
        uploaded_at: chrono::Utc::now().timestamp_millis(),
        verified_at: None,
    }
}

#[cfg(test)]
mod support_tests {
    use serde_json::json;

    use crate::emoticons::{EmoticonUsage, content::apply_pack_content};

    use super::{delete_emoticon_content, insert_emoticon_content, update_emoticon_content};

    #[test]
    fn apply_pack_content_preserves_existing_fields_and_updates_pack_fields() {
        let content = json!({
            "pack": {
                "display_name": "Old",
                "avatar_url": "mxc://old/avatar"
            },
            "images": {
                ":cat:": {
                    "url": "mxc://cat"
                }
            }
        })
        .as_object()
        .expect("object")
        .clone();

        let updated = apply_pack_content(
            content,
            "New Name",
            EmoticonUsage::Sticker,
            Some("mxc://new/avatar".to_string()),
        );

        assert_eq!(updated["pack"]["display_name"], "New Name");
        assert_eq!(updated["pack"]["avatar_url"], "mxc://new/avatar");
        assert_eq!(updated["pack"]["usage"], json!(["sticker"]));
        assert!(updated.get("images").is_some());
    }

    #[test]
    fn update_emoticon_content_removes_image_usage_for_msc2545() {
        let content = json!({
            "images": {
                ":old:": {
                    "display_name": "Old",
                    "url": "mxc://old",
                    "usage": ["sticker"]
                }
            }
        })
        .as_object()
        .expect("object")
        .clone();

        let updated = update_emoticon_content(
            content,
            ":old:",
            ":new:",
            EmoticonUsage::Inherit,
            Some("mxc://new".to_string()),
            "m.image_pack",
        )
        .expect("updated content");

        assert!(updated["images"].get(":old:").is_none());
        assert_eq!(updated["images"][":new:"]["display_name"], ":new:");
        assert_eq!(updated["images"][":new:"]["url"], "mxc://new");
        assert!(updated["images"][":new:"].get("usage").is_none());
    }

    #[test]
    fn insert_and_delete_emoticon_content_manage_images_map() {
        let inserted = insert_emoticon_content(
            serde_json::Map::new(),
            ":wave:",
            EmoticonUsage::Emoji,
            "mxc://wave".to_string(),
            "m.image_pack",
        );
        assert_eq!(inserted["images"][":wave:"]["display_name"], ":wave:");
        assert!(inserted["images"][":wave:"].get("usage").is_none());

        let deleted = delete_emoticon_content(inserted, ":wave:");
        assert!(
            deleted["images"]
                .as_object()
                .expect("images object")
                .is_empty()
        );
    }
}
