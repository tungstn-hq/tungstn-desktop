use tokio::sync::{broadcast, mpsc};

use super::{NativeRunnerRig, StartOutcome, settle_runner};

#[tokio::test(start_paused = true)]
async fn cancellation_before_first_poll_never_starts_the_backend() {
    let mut rig = NativeRunnerRig::start_cancelled("cancel-before-first-poll", [StartOutcome::Run]);

    (&mut rig.runner)
        .await
        .expect("pre-cancelled native runner should exit cleanly");
    assert!(rig.state.global_shortcuts().record_sender().is_none());
    assert!(rig.state.global_shortcuts().reload_sender().is_none());
    assert!(matches!(
        rig.generations_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Disconnected)
    ));
    assert!(matches!(
        rig.events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));

    drop(rig.state);
    let _ = std::fs::remove_dir_all(rig.data_dir);
}

#[tokio::test(start_paused = true)]
async fn cancellation_during_start_stops_before_publishing_ready() {
    let mut rig = NativeRunnerRig::start("cancel-during-start", [StartOutcome::RunAndCancel]);
    let mut generation = rig.next_generation().await;

    assert!(
        generation.stopped().await,
        "record sender should remain clear when cancellation races backend startup"
    );
    assert!(matches!(
        rig.events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    generation.send_completion(Ok(()));

    rig.join_after_cancellation().await;
}

#[tokio::test(start_paused = true)]
async fn explicit_cancellation_preempts_the_retry_delay() {
    let mut rig = NativeRunnerRig::start(
        "cancel-retry-delay",
        [StartOutcome::Fail("synthetic start")],
    );
    rig.expect_next_status("Fake native backend failed to start: synthetic start")
        .await;
    settle_runner().await;

    rig.cancellation.cancel();
    settle_runner().await;
    assert!(rig.runner.is_finished());

    rig.join_after_cancellation().await;
}

#[tokio::test(start_paused = true)]
async fn explicit_cancellation_stops_and_joins_without_error_or_restart() {
    let mut rig = NativeRunnerRig::start("cancel-active", [StartOutcome::Run]);
    let mut generation = rig.next_generation().await;
    rig.expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    rig.assert_record_sender_installed();
    let (stale_record_tx, queued_reply_rx) = rig.queue_record_request().await;

    rig.cancellation.cancel();
    assert!(
        generation.stopped().await,
        "record sender should be cleared before the backend stop callback"
    );
    settle_runner().await;
    assert!(
        !rig.runner.is_finished(),
        "supervisor should await backend completion after requesting stop"
    );
    assert!(matches!(
        rig.events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));

    generation.finish(Ok(()));
    assert!(
        queued_reply_rx.await.is_err(),
        "ending the cancelled generation should cancel its queued record request"
    );
    NativeRunnerRig::assert_record_sender_retired(stale_record_tx).await;
    rig.join_after_cancellation().await;
}
