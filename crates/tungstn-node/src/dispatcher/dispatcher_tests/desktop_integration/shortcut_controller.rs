use super::{TEST_TIMEOUT, test_state};

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
use tokio::sync::{broadcast, mpsc};

#[tokio::test]
async fn status_updates_store_and_emit_the_same_snapshot() {
    let (state, data_dir) = test_state("desktop-status-owner-contract");
    let mut events = state.app.events().subscribe();
    let mut expected = state.global_shortcuts().status();
    expected.state = tungstn_core::event_bus::GlobalShortcutsPortalState::Error;
    expected.message = Some("synthetic controller failure".to_owned());
    expected.version = Some(7);
    expected.can_configure = true;
    expected.pending_apply = true;
    expected.desktop_environment = Some("TestDesktop".to_owned());

    state.global_shortcuts().publish_status(expected.clone());

    let expected_json =
        serde_json::to_value(&expected).expect("expected shortcut status should serialize");
    assert_eq!(
        serde_json::to_value(state.global_shortcuts().status())
            .expect("stored shortcut status should serialize"),
        expected_json
    );
    let emitted = tokio::time::timeout(TEST_TIMEOUT, events.recv())
        .await
        .expect("shortcut status event should not hang")
        .expect("shortcut status update should emit an app event");
    let tungstn_core::event_bus::AppEvent::GlobalShortcutsStatusChanged(emitted) = emitted else {
        panic!("shortcut status update emitted an unrelated app event");
    };
    assert_eq!(
        serde_json::to_value(emitted).expect("emitted shortcut status should serialize"),
        expected_json
    );
    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[tokio::test]
async fn channel_replacement_and_clear_close_previous_generation() {
    let (state, data_dir) = test_state("desktop-channel-owner-contract");

    let (first_configure_tx, mut first_configure_rx) = mpsc::channel(1);
    state
        .global_shortcuts()
        .set_configure_sender(Some(first_configure_tx));
    let (second_configure_tx, mut second_configure_rx) = mpsc::channel(1);
    state
        .global_shortcuts()
        .set_configure_sender(Some(second_configure_tx));
    assert!(state.global_shortcuts().configure_sender().is_some());
    assert!(
        tokio::time::timeout(TEST_TIMEOUT, first_configure_rx.recv())
            .await
            .expect("replaced configure channel should close promptly")
            .is_none()
    );
    state.global_shortcuts().set_configure_sender(None);
    assert!(state.global_shortcuts().configure_sender().is_none());
    assert!(
        tokio::time::timeout(TEST_TIMEOUT, second_configure_rx.recv())
            .await
            .expect("cleared configure channel should close promptly")
            .is_none()
    );

    let (first_reload_tx, mut first_reload_rx) = broadcast::channel(1);
    state
        .global_shortcuts()
        .set_reload_sender(Some(first_reload_tx));
    let (second_reload_tx, mut second_reload_rx) = broadcast::channel(1);
    state
        .global_shortcuts()
        .set_reload_sender(Some(second_reload_tx));
    assert!(state.global_shortcuts().reload_sender().is_some());
    assert!(matches!(
        tokio::time::timeout(TEST_TIMEOUT, first_reload_rx.recv())
            .await
            .expect("replaced reload channel should close promptly"),
        Err(broadcast::error::RecvError::Closed)
    ));
    state.global_shortcuts().set_reload_sender(None);
    assert!(state.global_shortcuts().reload_sender().is_none());
    assert!(matches!(
        tokio::time::timeout(TEST_TIMEOUT, second_reload_rx.recv())
            .await
            .expect("cleared reload channel should close promptly"),
        Err(broadcast::error::RecvError::Closed)
    ));

    let (first_record_tx, mut first_record_rx) = mpsc::channel(1);
    state
        .global_shortcuts()
        .set_record_sender(Some(first_record_tx));
    let (second_record_tx, mut second_record_rx) = mpsc::channel(1);
    state
        .global_shortcuts()
        .set_record_sender(Some(second_record_tx));
    assert!(state.global_shortcuts().record_sender().is_some());
    assert!(
        tokio::time::timeout(TEST_TIMEOUT, first_record_rx.recv())
            .await
            .expect("replaced record channel should close promptly")
            .is_none()
    );
    state.global_shortcuts().set_record_sender(None);
    assert!(state.global_shortcuts().record_sender().is_none());
    assert!(
        tokio::time::timeout(TEST_TIMEOUT, second_record_rx.recv())
            .await
            .expect("cleared record channel should close promptly")
            .is_none()
    );

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
