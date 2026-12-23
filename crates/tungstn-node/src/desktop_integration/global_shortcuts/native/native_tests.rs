use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use tungstn_core::App;
use tungstn_core::event_bus::GlobalShortcutsPortalState;
use tungstn_ipc_types::PreferenceValue;

use super::{refresh_fallback_status, shortcut_commands, start_unavailable};
use crate::state::AppState;

fn test_state(name: &str) -> (Arc<AppState>, PathBuf) {
    let data_dir = std::env::temp_dir().join(format!(
        "tungstn-native-fallback-{name}-{}",
        std::process::id()
    ));
    let app = App::new(data_dir.clone()).expect("create native fallback test app");
    (Arc::new(AppState::new_for_test(app)), data_dir)
}

#[test]
fn unsupported_platform_entrypoint_is_classified_as_unsupported() {
    let (state, data_dir) = test_state("unsupported");
    let message = "System-global shortcuts are not implemented on this platform yet.";
    let binding_reason = "Native shortcut backend is not implemented on this platform yet.";

    start_unavailable(Arc::clone(&state));

    let enabled_by_id = shortcut_commands(&state)
        .expect("read default shortcut commands")
        .into_iter()
        .map(|command| (command.command_id, command.enabled))
        .collect::<HashMap<_, _>>();
    let status = state.global_shortcuts().status();
    assert!(matches!(
        status.state,
        GlobalShortcutsPortalState::Unsupported
    ));
    assert_eq!(status.message.as_deref(), Some(message));
    assert_eq!(status.version, None);
    assert!(!status.can_configure);
    assert!(!status.pending_apply);
    assert_eq!(status.desktop_environment, None);
    assert!(!status.shortcuts.is_empty());
    assert!(status.shortcuts.iter().all(|shortcut| !shortcut.bound));
    assert!(status.shortcuts.iter().all(|shortcut| {
        let enabled = enabled_by_id
            .get(&shortcut.command_id)
            .copied()
            .expect("status should refer to a known shortcut command");
        shortcut.unsupported_reason.as_deref() == enabled.then_some(binding_reason)
    }));

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[test]
fn available_platform_fallback_remains_unavailable() {
    let (state, data_dir) = test_state("unavailable");

    refresh_fallback_status(
        &state,
        GlobalShortcutsPortalState::Unavailable,
        "Native shortcut backend is unavailable.",
        "Native shortcut binding is unavailable.",
    );

    let status = state.global_shortcuts().status();
    assert!(matches!(
        status.state,
        GlobalShortcutsPortalState::Unavailable
    ));

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[test]
fn malformed_settings_override_the_requested_fallback_classification() {
    let (state, data_dir) = test_state("malformed");
    state.app.preferences().set(
        "shortcuts.system_bindings",
        PreferenceValue::String("{".to_owned()),
    );

    refresh_fallback_status(
        &state,
        GlobalShortcutsPortalState::Unsupported,
        "fallback",
        "fallback reason",
    );

    let status = state.global_shortcuts().status();
    assert!(matches!(status.state, GlobalShortcutsPortalState::Error));
    assert!(
        status
            .message
            .as_deref()
            .is_some_and(|message| message.starts_with("Invalid system shortcut settings:"))
    );
    assert!(!status.can_configure);
    assert!(!status.pending_apply);
    assert!(status.shortcuts.is_empty());

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
