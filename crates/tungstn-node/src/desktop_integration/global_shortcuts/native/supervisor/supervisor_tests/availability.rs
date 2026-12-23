use super::*;

#[tokio::test(start_paused = true)]
async fn disabled_shortcuts_become_ready_after_enabling_and_reload() {
    let mut rig = NativeRunnerRig::start_disabled("disabled-reload", [StartOutcome::Run]);

    let unavailable = rig
        .expect_next_status("Tungstn System Helper is disabled.")
        .await;
    assert!(matches!(
        unavailable.state,
        GlobalShortcutsPortalState::Unavailable
    ));
    assert!(!unavailable.shortcuts.is_empty());
    assert!(unavailable.shortcuts.iter().all(|shortcut| !shortcut.bound));
    assert!(unavailable.shortcuts.iter().all(|shortcut| {
        shortcut.unsupported_reason.as_deref() == Some("Native global shortcuts are disabled.")
    }));
    let unavailable_ids = unavailable
        .shortcuts
        .iter()
        .map(|shortcut| shortcut.command_id.as_str())
        .collect::<Vec<_>>();
    assert!(rig.state.global_shortcuts().record_sender().is_none());
    assert!(matches!(
        rig.generations_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    rig.state.app.preferences().set(
        NATIVE_GLOBAL_SHORTCUTS_ENABLED_PREF_KEY,
        PreferenceValue::Bool(true),
    );
    rig.state
        .global_shortcuts()
        .reload_sender()
        .expect("disabled native runner should retain its reload sender")
        .send(())
        .expect("disabled native runner should remain subscribed to reloads");

    let generation = rig.next_generation().await;
    assert_eq!(generation.id, 1);
    let ready = rig
        .expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    assert!(matches!(ready.state, GlobalShortcutsPortalState::Ready));
    assert_eq!(
        ready
            .shortcuts
            .iter()
            .map(|shortcut| shortcut.command_id.as_str())
            .collect::<Vec<_>>(),
        unavailable_ids
    );
    assert!(ready.shortcuts.iter().all(|shortcut| shortcut.bound));
    assert!(
        ready
            .shortcuts
            .iter()
            .all(|shortcut| shortcut.unsupported_reason.is_none())
    );
    rig.assert_record_sender_installed();

    rig.shutdown(generation).await;
}
