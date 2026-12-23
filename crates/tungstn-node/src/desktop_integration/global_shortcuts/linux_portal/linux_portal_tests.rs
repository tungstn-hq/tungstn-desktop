use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tungstn_core::App;
use tungstn_core::event_bus::{AppEvent, GlobalShortcutsPortalState, GlobalShortcutsStatus};
use tungstn_ipc_types::PreferenceValue;

use super::{GlobalShortcutCancellation, run};
use crate::desktop_integration::global_shortcuts::RELOAD_CHANNEL_CAPACITY;
use crate::state::AppState;

fn test_state(name: &str) -> (Arc<AppState>, PathBuf) {
    let data_dir = std::env::temp_dir().join(format!(
        "tungstn-linux-shortcut-{name}-{}",
        std::process::id()
    ));
    let app = App::new(data_dir.clone()).expect("create Linux shortcut test app");
    (Arc::new(AppState::new_for_test(app)), data_dir)
}

fn assert_controller_stopped(state: &AppState) {
    assert!(state.global_shortcuts().configure_sender().is_none());
    assert!(state.global_shortcuts().record_sender().is_none());
    assert!(state.global_shortcuts().reload_sender().is_none());
}

async fn next_status(
    events: &mut tokio::sync::broadcast::Receiver<AppEvent>,
    runner: &mut tokio::task::JoinHandle<()>,
) -> GlobalShortcutsStatus {
    loop {
        let event = tokio::select! {
            event = events.recv() => event.expect("event bus should remain open"),
            result = &mut *runner => {
                panic!("Linux shortcut runner stopped before publishing status: {result:?}")
            }
        };
        if let AppEvent::GlobalShortcutsStatusChanged(status) = event {
            return status;
        }
    }
}

async fn next_status_event(
    events: &mut tokio::sync::broadcast::Receiver<AppEvent>,
) -> GlobalShortcutsStatus {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let event = events.recv().await.expect("event bus should remain open");
            if let AppEvent::GlobalShortcutsStatusChanged(status) = event {
                return status;
            }
        }
    })
    .await
    .expect("global shortcut status should be published")
}

#[tokio::test]
async fn cancellation_before_first_poll_never_installs_controller_senders() {
    let (state, data_dir) = test_state("cancel-before-first-poll");
    let cancellation = GlobalShortcutCancellation::new();
    cancellation.cancel();

    run(Arc::clone(&state), cancellation).await;

    assert_controller_stopped(&state);
    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn invalid_settings_wait_exits_on_cancellation_and_clears_senders() {
    let (state, data_dir) = test_state("cancel-invalid-settings");
    state.app.preferences().set(
        "shortcuts.system_bindings",
        PreferenceValue::String("{".to_owned()),
    );
    let mut events = state.app.events().subscribe();
    let cancellation = GlobalShortcutCancellation::new();
    let mut runner = tokio::spawn(run(Arc::clone(&state), cancellation.clone()));

    let status = next_status(&mut events, &mut runner).await;
    assert!(matches!(status.state, GlobalShortcutsPortalState::Error));
    assert!(state.global_shortcuts().reload_sender().is_some());

    cancellation.cancel();
    runner
        .await
        .expect("Linux shortcut runner should stop from its invalid-settings wait");
    assert_controller_stopped(&state);

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn production_start_keeps_malformed_persisted_settings_reloadable() {
    let (state, data_dir) = test_state("production-start-invalid-settings");
    state.app.preferences().set(
        "shortcuts.system_bindings",
        PreferenceValue::String("{".to_owned()),
    );
    let mut events = state.app.events().subscribe();

    let runtime = super::super::start(Arc::clone(&state));

    let status = next_status_event(&mut events).await;
    assert!(matches!(status.state, GlobalShortcutsPortalState::Error));
    assert!(
        status
            .message
            .as_deref()
            .is_some_and(|message| message.starts_with("Invalid system shortcut settings:"))
    );
    let reload = state
        .global_shortcuts()
        .reload_sender()
        .expect("malformed persisted settings should leave reload available");

    reload.send(()).expect("reload receiver should remain open");
    let reloaded_status = next_status_event(&mut events).await;
    assert!(matches!(
        reloaded_status.state,
        GlobalShortcutsPortalState::Error
    ));
    assert!(
        reloaded_status
            .message
            .as_deref()
            .is_some_and(|message| message.starts_with("Invalid system shortcut settings:"))
    );

    drop(reload);
    runtime.shutdown().await;
    assert_controller_stopped(&state);

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn reload_overflow_rechecks_invalid_settings_and_closed_channel_stops() {
    let (state, data_dir) = test_state("overflow-invalid-settings");
    state.app.preferences().set(
        "shortcuts.system_bindings",
        PreferenceValue::String("{".to_owned()),
    );
    let mut events = state.app.events().subscribe();
    let cancellation = GlobalShortcutCancellation::new();
    let mut runner = tokio::spawn(run(Arc::clone(&state), cancellation));

    let first_status = next_status(&mut events, &mut runner).await;
    assert!(matches!(
        first_status.state,
        GlobalShortcutsPortalState::Error
    ));

    let reload_tx = state
        .global_shortcuts()
        .reload_sender()
        .expect("Linux runner should install its reload sender");
    for _ in 0..=RELOAD_CHANNEL_CAPACITY {
        reload_tx
            .send(())
            .expect("Linux runner should retain its reload receiver");
    }

    let second_status = next_status(&mut events, &mut runner).await;
    assert!(matches!(
        second_status.state,
        GlobalShortcutsPortalState::Error
    ));
    assert!(!runner.is_finished());
    assert!(state.global_shortcuts().reload_sender().is_some());

    drop(reload_tx);
    state.global_shortcuts().set_reload_sender(None);
    runner
        .await
        .expect("Linux shortcut runner should stop when its reload channel closes");
    assert_controller_stopped(&state);

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
