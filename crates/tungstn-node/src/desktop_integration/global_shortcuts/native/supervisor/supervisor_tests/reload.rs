use super::*;

#[tokio::test(start_paused = true)]
async fn reload_clears_stops_and_awaits_before_restarting() {
    let mut rig = NativeRunnerRig::start("reload-order", [StartOutcome::Run, StartOutcome::Run]);
    let mut generation = rig.next_generation().await;
    assert_eq!(generation.id, 1);
    rig.expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    rig.assert_record_sender_installed();
    let (stale_record_tx, queued_reply_rx) = rig.queue_record_request().await;

    let reload_tx = rig
        .state
        .global_shortcuts()
        .reload_sender()
        .expect("native runner should install a reload sender");
    for _ in 0..=RELOAD_CHANNEL_CAPACITY {
        reload_tx
            .send(())
            .expect("native runner should subscribe to reloads");
    }
    drop(reload_tx);

    assert!(
        generation.stopped().await,
        "record sender must be cleared before the backend stop callback"
    );
    settle_runner().await;
    assert!(matches!(
        rig.generations_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    generation.finish(Ok(()));
    assert!(
        queued_reply_rx.await.is_err(),
        "ending the old generation should cancel its queued record request"
    );
    NativeRunnerRig::assert_record_sender_retired(stale_record_tx).await;
    let mut next_generation = rig.next_generation().await;
    assert_eq!(next_generation.id, 2);
    let next_status = rig.next_status().await;
    assert!(matches!(
        next_status.state,
        GlobalShortcutsPortalState::Ready
    ));
    assert_eq!(
        next_status.message.as_deref(),
        Some("Fake native backend is listening for system shortcuts.")
    );
    rig.assert_record_sender_installed();
    let (_, replacement_reply_rx) = rig.queue_record_request().await;
    next_generation
        .next_record_request()
        .await
        .send(Ok(Some("replacement generation".to_owned())))
        .expect("replacement record caller should await its backend result");
    assert_eq!(
        replacement_reply_rx
            .await
            .expect("replacement backend should answer its record request")
            .expect("replacement record request should succeed")
            .as_deref(),
        Some("replacement generation")
    );

    rig.shutdown(next_generation).await;
}

#[tokio::test(start_paused = true)]
async fn reload_restarts_at_the_exact_completion_timeout() {
    let mut rig = NativeRunnerRig::start("reload-timeout", [StartOutcome::Run, StartOutcome::Run]);
    let mut generation = rig.next_generation().await;
    assert_eq!(generation.id, 1);
    rig.expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    rig.assert_record_sender_installed();

    let reload_tx = rig
        .state
        .global_shortcuts()
        .reload_sender()
        .expect("native runner should install a reload sender");
    reload_tx
        .send(())
        .expect("native runner should subscribe to reloads");
    drop(reload_tx);
    assert!(
        generation.stopped().await,
        "record sender must be cleared before the backend stop callback"
    );
    settle_runner().await;

    assert_eq!(RELOAD_STOP_TIMEOUT, Duration::from_secs(2));
    tokio::time::advance(RELOAD_STOP_TIMEOUT - Duration::from_millis(1)).await;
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
        .expect("native runner should restart at the exact completion timeout");
    assert_eq!(next_generation.id, 2);
    let listening = rig
        .expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    assert!(matches!(listening.state, GlobalShortcutsPortalState::Ready));
    rig.assert_record_sender_installed();

    generation.assert_completion_receiver_dropped();
    rig.shutdown(next_generation).await;
}
