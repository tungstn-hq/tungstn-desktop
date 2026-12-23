use super::*;

#[test]
fn shared_read_and_write_contract() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../test-fixtures/username-styles.json"
    )))
    .expect("shared fixtures parse");
    for fixture in fixtures {
        let (style, state) = decode(Some(&fixture["input"]));
        assert_eq!(
            serde_json::to_value(state).expect("state serializes"),
            fixture["state"],
            "{}",
            fixture["name"]
        );
        assert_eq!(
            serde_json::to_value(style).expect("style serializes"),
            fixture["style"],
            "{}",
            fixture["name"]
        );
        let strict = serde_json::from_value::<UsernameStyle>(fixture["input"].clone())
            .ok()
            .and_then(|style| validate(style).ok());
        assert_eq!(
            strict.is_some(),
            fixture["strict"].as_bool().expect("strict flag"),
            "{}",
            fixture["name"]
        );
    }
}

#[test]
fn byte_limit_and_absence() {
    assert_eq!(decode(None), (None, UsernameStyleState::Absent));
    let mut value =
        json!({"version": 1, "font": "default", "paint": {"kind": "default"}, "extra": ""});
    let length = serde_json::to_vec(&value).expect("serialize").len();
    value["extra"] = json!("x".repeat(MAX_BYTES - length));
    assert_eq!(decode(Some(&value)).1, UsernameStyleState::Valid);
    value["extra"] = json!("x".repeat(MAX_BYTES - length + 1));
    assert_eq!(decode(Some(&value)).1, UsernameStyleState::Invalid);
    value["extra"] = json!("é".repeat(MAX_BYTES - length));
    assert_eq!(decode(Some(&value)).1, UsernameStyleState::Invalid);
    assert_eq!(
        validate(UsernameStyle {
            version: 1,
            font: UsernameFont::Default,
            hover: None,
            hover_colors: None,
            paint: UsernamePaint::Default
        })
        .expect("default is valid"),
        None
    );
}

#[test]
fn custom_hover_colors_normalize_on_write_and_drop_when_disabled() {
    let mut style: UsernameStyle = serde_json::from_value(json!({
        "version": 1, "font": "fredoka", "paint": {"kind": "default"},
        "hover": "duotone_split", "hover_colors": ["#aabbcc", "#ff8800"]
    }))
    .expect("valid custom hover style");
    let saved = validate(style.clone())
        .expect("valid style")
        .expect("non-default");
    assert_eq!(
        saved.hover_colors,
        Some(vec!["#AABBCC".into(), "#FF8800".into()])
    );
    style.hover = None;
    assert_eq!(
        validate(style)
            .expect("valid style")
            .expect("font remains")
            .hover_colors,
        None
    );
}
