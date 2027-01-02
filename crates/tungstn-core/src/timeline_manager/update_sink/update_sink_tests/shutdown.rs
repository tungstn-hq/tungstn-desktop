use super::*;

#[tokio::test]
async fn shutdown_drains_queued_work_and_rejects_later_updates() {
    let search =
        Arc::new(SearchIndexService::open(temp_db_path("shutdown")).expect("open search index"));
    let worker = TimelineIndexWorker::new(search.clone());
    let sink = worker
        .update_sink(
            Arc::new(EventBus::new()),
            &key(),
            generation(),
            TimelineActivity::active_for_test(),
            true,
        )
        .await
        .expect("configure encrypted sink");
    let persisted_id = "$before-shutdown:example.org";

    sink.index_initial(vec![
        text_event(persisted_id, "persisted before shutdown").into(),
    ]);
    let (first_shutdown, second_shutdown) = tokio::join!(worker.shutdown(), worker.shutdown());
    first_shutdown.expect("first shutdown drains worker");
    second_shutdown.expect("concurrent shutdown joins the same drain");
    assert!(matches!(
        &*worker.lifecycle.lock().await,
        WorkerLifecycle::Terminal(_)
    ));
    assert!(
        worker
            .update_sink(
                Arc::new(EventBus::new()),
                &key(),
                generation(),
                TimelineActivity::active_for_test(),
                true,
            )
            .await
            .is_err(),
        "shutdown is terminal"
    );

    sink.index_initial(vec![
        text_event("$after-shutdown:example.org", "must not be persisted").into(),
    ]);
    let persisted = search
        .search(
            CLIENT_ID.to_owned(),
            "persisted before shutdown".to_owned(),
            SearchScope::Room {
                room_id: ROOM_ID.to_owned(),
            },
            10,
        )
        .await
        .expect("search drained event");
    assert_eq!(persisted.results.len(), 1);
    assert_eq!(persisted.results[0].event_id, persisted_id);
    let rejected = search
        .search(
            CLIENT_ID.to_owned(),
            "must not be persisted".to_owned(),
            SearchScope::Room {
                room_id: ROOM_ID.to_owned(),
            },
            10,
        )
        .await
        .expect("search rejected event");
    assert!(rejected.results.is_empty());
}

#[tokio::test]
async fn canceled_shutdown_caller_does_not_detach_terminal_drain() {
    let search = Arc::new(
        SearchIndexService::open(temp_db_path("canceled-shutdown")).expect("open search index"),
    );
    let (command_sender, mut command_receiver) = mpsc::unbounded_channel();
    let commands: SharedCommandSender = Arc::new(parking_lot::Mutex::new(Some(command_sender)));
    let (started_sender, started_receiver) = tokio::sync::oneshot::channel();
    let (release_sender, release_receiver) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        assert!(matches!(
            command_receiver.recv().await,
            Some(IndexCommand::Shutdown)
        ));
        started_sender.send(()).expect("signal shutdown started");
        release_receiver.await.expect("release shutdown worker");
    });
    let worker = Arc::new(TimelineIndexWorker {
        search,
        lifecycle: tokio::sync::Mutex::new(WorkerLifecycle::Open(Some(Arc::new(
            super::super::WorkerState {
                commands,
                task: parking_lot::Mutex::new(Some(task)),
            },
        )))),
    });

    let first_shutdown = {
        let worker = worker.clone();
        tokio::spawn(async move { worker.shutdown().await })
    };
    started_receiver
        .await
        .expect("worker receives terminal command");
    first_shutdown.abort();
    assert!(
        first_shutdown
            .await
            .expect_err("first shutdown caller is canceled")
            .is_cancelled()
    );

    let retry = worker.shutdown();
    tokio::pin!(retry);
    assert!(futures_util::poll!(&mut retry).is_pending());

    release_sender.send(()).expect("release terminal drain");
    retry.await.expect("retry observes completed drain");
    worker
        .shutdown()
        .await
        .expect("later shutdown observes cached completion");
}
