use tungstn_global_shortcuts_macos::parse_macos_key;

#[test]
fn validates_normalized_macos_keys_against_native_keycodes() {
    assert_eq!(parse_macos_key(" Command ").as_deref(), Some("Meta"));
    assert_eq!(parse_macos_key(" F20 ").as_deref(), Some("F20"));
    assert_eq!(parse_macos_key("F01"), None);
}
