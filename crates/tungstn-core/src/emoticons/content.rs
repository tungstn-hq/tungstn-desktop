use serde_json::{Map, Value, json};

use super::{EmoticonPack, EmoticonUsage, ImagePackImage};

const MAX_IMAGE_PACK_ORDER_BYTES: usize = 50;

/// Parse an MSC4377 image pack or image `order` string.
///
/// Matches Matrix `m.space.child` `order` rules: 1..=50 bytes of printable ASCII (`0x20..=0x7E`).
pub(crate) fn parse_image_pack_order(value: Option<&Value>) -> Option<String> {
    let raw = value?.as_str()?;
    let bytes = raw.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_IMAGE_PACK_ORDER_BYTES
        || !bytes.iter().all(|byte| (0x20..=0x7E).contains(byte))
    {
        return None;
    }
    Some(raw.to_owned())
}

/// Deterministic sort key matching MSC4377 `order` semantics.
///
/// Ordered items precede unordered items, sorted lexicographically by `order`, then `key`.
pub(crate) fn image_pack_order_key<'a>(
    order: Option<&'a str>,
    key: &'a str,
) -> (bool, Option<&'a str>, &'a str) {
    (order.is_none(), order, key)
}

/// Sort images within a pack by `(order.is_none(), order, key)`.
pub(crate) fn sort_image_pack_images(images: &mut [ImagePackImage]) {
    images.sort_by(|left, right| {
        image_pack_order_key(left.order.as_deref(), &left.key)
            .cmp(&image_pack_order_key(right.order.as_deref(), &right.key))
    });
}

/// Sort emoticon packs by `(order.is_none(), order, state_key)`.
pub(crate) fn sort_emoticon_packs(packs: &mut [EmoticonPack]) {
    packs.sort_by(|left, right| {
        image_pack_order_key(left.image_pack.order.as_deref(), &left.state_key).cmp(
            &image_pack_order_key(right.image_pack.order.as_deref(), &right.state_key),
        )
    });
}

pub(crate) fn object_field(content: &mut Map<String, Value>, key: &str) -> Map<String, Value> {
    content
        .remove(key)
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

pub(crate) fn usage_from_content(value: Option<&Value>, fallback: EmoticonUsage) -> EmoticonUsage {
    let Some(values) = value.and_then(Value::as_array) else {
        return fallback;
    };

    let has_emoji = values
        .iter()
        .any(|entry| entry.as_str() == Some("emoticon"));
    let has_sticker = values.iter().any(|entry| entry.as_str() == Some("sticker"));

    match (has_emoji, has_sticker) {
        (true, true) => EmoticonUsage::All,
        (true, false) => EmoticonUsage::Emoji,
        (false, true) => EmoticonUsage::Sticker,
        (false, false) => fallback,
    }
}

pub(crate) fn usage_to_value(usage: EmoticonUsage, allow_inherit: bool) -> Option<Value> {
    match usage {
        EmoticonUsage::Emoji => Some(json!(["emoticon"])),
        EmoticonUsage::Sticker => Some(json!(["sticker"])),
        EmoticonUsage::All => Some(json!(["emoticon", "sticker"])),
        EmoticonUsage::Inherit if allow_inherit => None,
        EmoticonUsage::Inherit => Some(json!(["emoticon", "sticker"])),
    }
}

pub(crate) fn resolve_room_pack_display_name(
    pack_display_name: Option<&str>,
    room_name: Option<&str>,
    state_key: &str,
) -> String {
    pack_display_name
        .filter(|value| !value.trim().is_empty())
        .or_else(|| room_name.filter(|value| !value.trim().is_empty()))
        .or_else(|| (!state_key.trim().is_empty()).then_some(state_key))
        .unwrap_or("Room Emotes")
        .to_string()
}

pub(crate) fn resolve_room_pack_avatar_url(
    pack_avatar_url: Option<&str>,
    room_avatar_url: Option<&str>,
) -> Option<String> {
    pack_avatar_url
        .and_then(crate::media::validated_mxc)
        .or_else(|| room_avatar_url.and_then(crate::media::validated_mxc))
        .map(str::to_owned)
}

pub(crate) fn apply_pack_content(
    mut content: Map<String, Value>,
    name: &str,
    usage: EmoticonUsage,
    avatar_url: Option<String>,
) -> Map<String, Value> {
    let mut pack = object_field(&mut content, "pack");
    pack.insert(
        "display_name".to_string(),
        Value::String(name.trim().to_string()),
    );
    if let Some(usage) = usage_to_value(usage, false) {
        pack.insert("usage".to_string(), usage);
    }
    if let Some(avatar_url) = avatar_url {
        pack.insert("avatar_url".to_string(), Value::String(avatar_url));
    }
    content.insert("pack".to_string(), Value::Object(pack));
    content
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        apply_pack_content, object_field, resolve_room_pack_avatar_url,
        resolve_room_pack_display_name, usage_from_content, usage_to_value,
    };
    use crate::emoticons::EmoticonUsage;

    #[test]
    fn usage_conversion_preserves_explicit_and_inherited_policy() {
        assert_eq!(
            usage_from_content(Some(&json!(["emoticon"])), EmoticonUsage::All),
            EmoticonUsage::Emoji
        );
        assert_eq!(
            usage_from_content(
                Some(&json!(["emoticon", "sticker"])),
                EmoticonUsage::Inherit
            ),
            EmoticonUsage::All
        );
        assert_eq!(
            usage_from_content(Some(&json!(["custom"])), EmoticonUsage::Sticker),
            EmoticonUsage::Sticker
        );

        assert_eq!(
            usage_to_value(EmoticonUsage::Sticker, true),
            Some(json!(["sticker"]))
        );
        assert_eq!(usage_to_value(EmoticonUsage::Inherit, true), None);
        assert_eq!(
            usage_to_value(EmoticonUsage::Inherit, false),
            Some(json!(["emoticon", "sticker"]))
        );
    }

    #[test]
    fn pack_content_preserves_unowned_fields() {
        let mut source = json!({
            "pack": {"custom": true},
            "images": {"wave": {"url": "mxc://wave"}}
        })
        .as_object()
        .expect("object")
        .clone();
        let pack = object_field(&mut source, "pack");
        assert_eq!(pack["custom"], true);
        assert!(source.get("pack").is_none());

        let updated = apply_pack_content(
            source,
            " Pack ",
            EmoticonUsage::Emoji,
            Some("mxc://avatar".to_owned()),
        );
        assert_eq!(updated["pack"]["display_name"], "Pack");
        assert_eq!(updated["pack"]["usage"], json!(["emoticon"]));
        assert_eq!(updated["pack"]["avatar_url"], "mxc://avatar");
        assert!(updated.get("images").is_some());
    }

    #[test]
    fn room_pack_display_name_and_avatar_fallbacks_follow_v119_order() {
        assert_eq!(
            resolve_room_pack_display_name(Some("Pack Name"), Some("Room Name"), "key"),
            "Pack Name"
        );
        assert_eq!(
            resolve_room_pack_display_name(None, Some("Room Name"), ""),
            "Room Name"
        );
        assert_eq!(
            resolve_room_pack_display_name(Some("   "), Some("Room Name"), "key"),
            "Room Name"
        );
        assert_eq!(
            resolve_room_pack_display_name(None, None, "custom_key"),
            "custom_key"
        );
        assert_eq!(
            resolve_room_pack_display_name(None, Some("   "), ""),
            "Room Emotes"
        );
        assert_eq!(
            resolve_room_pack_display_name(None, None, ""),
            "Room Emotes"
        );

        assert_eq!(
            resolve_room_pack_avatar_url(
                Some("mxc://example.org/pack"),
                Some("mxc://example.org/room")
            )
            .as_deref(),
            Some("mxc://example.org/pack")
        );
        assert_eq!(
            resolve_room_pack_avatar_url(None, Some("mxc://example.org/room")).as_deref(),
            Some("mxc://example.org/room")
        );
        assert_eq!(
            resolve_room_pack_avatar_url(
                Some("https://not-mxc.example.org/x"),
                Some("mxc://example.org/room")
            )
            .as_deref(),
            Some("mxc://example.org/room")
        );
        assert_eq!(
            resolve_room_pack_avatar_url(None, Some("https://not-mxc.example.org/x")),
            None
        );
    }

    #[test]
    fn parse_image_pack_order_enforces_printable_ascii_and_length_bounds() {
        let max_order = "~".repeat(50);
        let too_long = "~".repeat(51);

        assert_eq!(
            super::parse_image_pack_order(Some(&json!("01"))).as_deref(),
            Some("01")
        );
        assert_eq!(
            super::parse_image_pack_order(Some(&json!(" ~"))).as_deref(),
            Some(" ~")
        );
        assert_eq!(
            super::parse_image_pack_order(Some(&json!(max_order))).as_deref(),
            Some(max_order.as_str())
        );

        for invalid in [
            json!(""),
            json!(too_long),
            json!("a\nb"),
            json!("a\x7fb"),
            json!("é"),
            json!("😀"),
            json!(123),
            json!(null),
        ] {
            assert_eq!(
                super::parse_image_pack_order(Some(&invalid)),
                None,
                "expected None for {invalid:?}"
            );
        }
        assert_eq!(super::parse_image_pack_order(None), None);
    }

    #[test]
    fn apply_pack_content_preserves_msc4377_order() {
        let source = json!({
            "pack": {
                "display_name": "Before",
                "order": "001"
            },
            "images": {}
        })
        .as_object()
        .expect("object")
        .clone();

        let updated = apply_pack_content(source, "After", EmoticonUsage::All, None);
        assert_eq!(updated["pack"]["display_name"], "After");
        assert_eq!(updated["pack"]["order"], "001");
    }
}
