use super::*;

#[tokio::test(start_paused = true)]
async fn active_generation_transports_record_request_and_result() {
    let mut rig = NativeRunnerRig::start("record-transport", [StartOutcome::Run]);
    let mut generation = rig.next_generation().await;
    assert_eq!(generation.id, 1);
    let ready = rig
        .expect_next_status("Fake native backend is listening for system shortcuts.")
        .await;
    assert!(matches!(ready.state, GlobalShortcutsPortalState::Ready));
    rig.assert_record_sender_installed();

    let (_, reply_rx) = rig.queue_record_request().await;

    let request = generation.next_record_request().await;
    let expected = Some("<Control>MouseBack".to_owned());
    request
        .send(Ok(expected.clone()))
        .expect("record caller should still await the backend result");
    let actual = reply_rx
        .await
        .expect("backend should reply to the record request")
        .expect("synthetic record request should succeed");
    assert_eq!(actual, expected);

    rig.shutdown(generation).await;
}
