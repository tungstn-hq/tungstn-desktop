use super::*;

#[tokio::test(start_paused = true)]
async fn clean_completion_reports_stopped_without_requesting_stop() {
    let mut rig = NativeRunnerRig::start("clean-completion", [StartOutcome::Run]);
    let mut generation = rig.next_generation().await;
    assert_eq!(generation.id, 1);
    let listening = rig
        .expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    assert!(matches!(listening.state, GlobalShortcutsPortalState::Ready));
    rig.assert_record_sender_installed();

    generation.send_completion(Ok(()));
    let stopped = rig.expect_next_status("Fake native backend stopped.").await;
    assert!(matches!(stopped.state, GlobalShortcutsPortalState::Error));
    assert!(rig.state.global_shortcuts().record_sender().is_none());
    settle_runner().await;
    assert!(matches!(
        rig.generations_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    rig.shutdown_while_waiting().await;
    generation.assert_stop_not_called();
}

#[tokio::test(start_paused = true)]
async fn cancelled_completion_reports_missing_result_without_requesting_stop() {
    let mut rig = NativeRunnerRig::start("cancelled-completion", [StartOutcome::Run]);
    let mut generation = rig.next_generation().await;
    assert_eq!(generation.id, 1);
    let listening = rig
        .expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    assert!(matches!(listening.state, GlobalShortcutsPortalState::Ready));
    rig.assert_record_sender_installed();

    generation.cancel_completion();
    let stopped = rig
        .expect_next_status("Fake native backend stopped before reporting a result.")
        .await;
    assert!(matches!(stopped.state, GlobalShortcutsPortalState::Error));
    assert!(rig.state.global_shortcuts().record_sender().is_none());
    settle_runner().await;
    assert!(matches!(
        rig.generations_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    rig.shutdown_while_waiting().await;
    generation.assert_stop_not_called();
}
