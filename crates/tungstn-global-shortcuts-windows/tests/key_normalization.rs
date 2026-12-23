#![cfg(target_os = "windows")]

use tungstn_global_shortcuts_windows::parse_windows_key;

#[test]
fn exposes_shared_windows_normalization_through_the_native_crate() {
    assert_eq!(parse_windows_key("Up").as_deref(), Some("ArrowUp"));
    assert_eq!(parse_windows_key("!").as_deref(), Some("!"));
    assert_eq!(parse_windows_key(" F24 ").as_deref(), Some("F24"));
    assert_eq!(parse_windows_key("F25"), None);
}
