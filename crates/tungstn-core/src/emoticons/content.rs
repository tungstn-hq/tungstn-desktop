use serde_json::{Map, Value, json};

use super::EmoticonUsage;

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

    use super::{apply_pack_content, object_field, usage_from_content, usage_to_value};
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
}
