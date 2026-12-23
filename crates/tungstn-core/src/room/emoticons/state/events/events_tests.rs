use serde_json::json;

use crate::emoticons::{
    EmoticonUsage,
    content::{usage_from_content, usage_to_value},
};

use super::{RoomPackContent, image_pack_from_state_key, next_pack_state_key};

#[test]
fn usage_from_content_prefers_explicit_entries() {
    assert_eq!(
        usage_from_content(Some(&json!(["emoticon"])), EmoticonUsage::All),
        EmoticonUsage::Emoji
    );
    assert_eq!(
        usage_from_content(Some(&json!(["sticker"])), EmoticonUsage::All),
        EmoticonUsage::Sticker
    );
    assert_eq!(
        usage_from_content(
            Some(&json!(["emoticon", "sticker"])),
            EmoticonUsage::Inherit
        ),
        EmoticonUsage::All
    );
}

#[test]
fn usage_from_content_falls_back_for_missing_or_unknown_values() {
    assert_eq!(
        usage_from_content(None, EmoticonUsage::Inherit),
        EmoticonUsage::Inherit
    );
    assert_eq!(
        usage_from_content(Some(&json!(["custom"])), EmoticonUsage::Sticker),
        EmoticonUsage::Sticker
    );
    assert_eq!(
        usage_from_content(Some(&json!("emoticon")), EmoticonUsage::Emoji),
        EmoticonUsage::Emoji
    );
}

#[test]
fn usage_to_value_omits_inherit_only_when_allowed() {
    assert_eq!(
        usage_to_value(EmoticonUsage::Emoji, true),
        Some(json!(["emoticon"]))
    );
    assert_eq!(
        usage_to_value(EmoticonUsage::Sticker, true),
        Some(json!(["sticker"]))
    );
    assert_eq!(
        usage_to_value(EmoticonUsage::All, true),
        Some(json!(["emoticon", "sticker"]))
    );
    assert_eq!(usage_to_value(EmoticonUsage::Inherit, true), None);
    assert_eq!(
        usage_to_value(EmoticonUsage::Inherit, false),
        Some(json!(["emoticon", "sticker"]))
    );
}

#[test]
fn image_pack_from_state_key_maps_pack_and_images() {
    let content = json!({
        "pack": {
            "display_name": "Cats",
            "avatar_url": "mxc://example/avatar",
            "usage": ["sticker"],
        },
        "images": {
            ":cat:": {
                "url": "mxc://example/cat",
                "display_name": "Cat",
                "body": "Cat body"
            },
            ":wave:": {
                "url": "mxc://example/wave"
            }
        }
    });

    let pack = image_pack_from_state_key(
        "cats".to_string(),
        content.as_object().expect("object content"),
    )
    .expect("pack should parse");

    assert_eq!(pack.id, "cats");
    assert_eq!(pack.state_key, "cats");
    assert_eq!(pack.display_name.as_deref(), Some("Cats"));
    assert_eq!(pack.avatar_url.as_deref(), Some("mxc://example/avatar"));
    assert_eq!(pack.usage, EmoticonUsage::Sticker);
    assert_eq!(pack.images.len(), 2);

    let cat = pack
        .images
        .iter()
        .find(|emote| emote.key == ":cat:")
        .expect("cat emoticon");
    assert_eq!(cat.display_name.as_deref(), Some("Cat"));
    assert_eq!(cat.body.as_deref(), Some("Cat body"));
}

#[test]
fn next_pack_state_key_reuses_empty_tombstone_before_suffixing() {
    let events = vec![
        RoomPackContent {
            event_type: "m.image_pack".to_string(),
            state_key: "Cats".to_string(),
            content: json!({ "pack": { "display_name": "Cats" } })
                .as_object()
                .expect("object")
                .clone(),
        },
        RoomPackContent {
            event_type: "m.image_pack".to_string(),
            state_key: "Old Pack".to_string(),
            content: serde_json::Map::new(),
        },
    ];

    assert_eq!(next_pack_state_key(&events, "  New Pack  "), "Old Pack");
    assert_eq!(next_pack_state_key(&events, ""), "Pack");
}

#[test]
fn room_pack_rejects_overlong_media_locations() {
    for length in [250, 253] {
        let name = format!(
            "{}.{}.{}.{}",
            "a".repeat(63),
            "b".repeat(63),
            "c".repeat(63),
            "d".repeat(length - 192)
        );
        let url = format!("mxc://{name}/emoji");
        let pack = json!({"pack":{"avatar_url":url}, "images":{"invalid":{"url":url},"valid":{"url":"mxc://example.org/good"}}});
        let parsed = image_pack_from_state_key(
            "p".into(),
            pack.as_object().expect("pack JSON must be an object"),
        )
        .expect("pack fixture should parse");
        assert!(parsed.avatar_url.is_none());
        assert_eq!(parsed.images.len(), 1);
        assert_eq!(parsed.images[0].key, "valid");
    }
}
