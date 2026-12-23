use super::*;

#[tokio::test(start_paused = true)]
async fn start_failure_retries_after_the_exact_delay() {
    let mut rig = NativeRunnerRig::start(
        "start-failure-retry",
        [StartOutcome::Fail("synthetic start"), StartOutcome::Run],
    );

    let failed = rig
        .expect_next_status("Fake native backend failed to start: synthetic start")
        .await;
    assert!(matches!(failed.state, GlobalShortcutsPortalState::Error));
    assert!(rig.state.global_shortcuts().record_sender().is_none());
    assert!(matches!(
        rig.generations_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
    settle_runner().await;

    tokio::time::advance(RETRY_DELAY - Duration::from_millis(1)).await;
    settle_runner().await;
    assert!(matches!(
        rig.generations_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    tokio::time::advance(Duration::from_millis(1)).await;
    settle_runner().await;
    let generation = rig
        .generations_rx
        .try_recv()
        .expect("fake backend should retry at the exact configured deadline");
    assert_eq!(generation.id, 1);
    let listening = rig
        .expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    assert!(matches!(listening.state, GlobalShortcutsPortalState::Ready));
    rig.assert_record_sender_installed();

    rig.shutdown(generation).await;
}

#[tokio::test(start_paused = true)]
async fn runtime_error_clears_record_and_retries_after_the_exact_delay() {
    let mut rig = NativeRunnerRig::start(
        "runtime-error-retry",
        [StartOutcome::Run, StartOutcome::Run],
    );
    let generation = rig.next_generation().await;
    assert_eq!(generation.id, 1);
    rig.expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    rig.assert_record_sender_installed();

    generation.finish(Err(anyhow::anyhow!("synthetic runtime")));
    let failed = rig
        .expect_next_status("Fake native backend stopped with an error: synthetic runtime")
        .await;
    assert!(matches!(failed.state, GlobalShortcutsPortalState::Error));
    assert!(rig.state.global_shortcuts().record_sender().is_none());
    settle_runner().await;

    tokio::time::advance(RETRY_DELAY - Duration::from_millis(1)).await;
    settle_runner().await;
    assert!(matches!(
        rig.generations_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    tokio::time::advance(Duration::from_millis(1)).await;
    settle_runner().await;
    let next_generation = rig
        .generations_rx
        .try_recv()
        .expect("fake backend should retry at the exact configured deadline");
    assert_eq!(next_generation.id, 2);
    let listening = rig
        .expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    assert!(matches!(listening.state, GlobalShortcutsPortalState::Ready));
    rig.assert_record_sender_installed();

    rig.shutdown(next_generation).await;
}

#[tokio::test(start_paused = true)]
async fn lagged_reload_burst_restarts_instead_of_stopping_the_supervisor() {
    let mut rig = NativeRunnerRig::start(
        "lagged-reload-retry",
        [StartOutcome::Fail("synthetic start"), StartOutcome::Run],
    );
    rig.expect_next_status("Fake native backend failed to start: synthetic start")
        .await;

    let reload_tx = rig
        .state
        .global_shortcuts()
        .reload_sender()
        .expect("native runner should install its reload sender");
    for _ in 0..=RELOAD_CHANNEL_CAPACITY {
        reload_tx
            .send(())
            .expect("native runner should retain its reload receiver");
    }
    drop(reload_tx);

    let generation = rig.next_generation().await;
    assert_eq!(generation.id, 1);
    rig.expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    rig.assert_record_sender_installed();

    rig.shutdown(generation).await;
}
