use super::{
    super::*,
    lifecycle::{indexed_event, temp_db_path, wait_for_job_state},
    rebuild_support::{
        block_index_writes, install_rebuild_retirement_gate, job_state, matrix_client,
        wait_for_rebuild_reservations_to_release,
    },
};
use crate::search::{SearchIndexJobState, SearchIndexMutation, SearchIndexService};

#[tokio::test]
async fn queued_successor_cancellation_preserves_the_active_predecessor_status() {
    let service =
        SearchIndexService::open(temp_db_path("queued-cancel-status")).expect("open index");
    crate::search::persistence::set_current_room(
        service.path(),
        "client",
        Some("!active:example.org".to_owned()),
    )
    .await
    .expect("seed active crawler status");
    let retirement = install_rebuild_retirement_gate(&service);
    let matrix_client = matrix_client().await;
    let first = service
        .rebuild_index(matrix_client.clone(), "client".to_owned(), None, Vec::new())
        .expect("queue first rebuild");
    let second = service
        .rebuild_index(matrix_client, "client".to_owned(), None, Vec::new())
        .expect("queue second rebuild");

    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    service
        .cancel_job("client", &second.job_id)
        .await
        .expect("cancel queued successor");

    assert_eq!(
        job_state(&service, &first.job_id),
        SearchIndexJobState::Queued,
        "the predecessor should still own the serving turn"
    );
    let status = service
        .status("client".to_owned(), 0)
        .await
        .expect("status after queued cancellation");
    assert_eq!(
        status.rebuild_job.as_ref().map(|job| job.job_id.as_str()),
        Some(first.job_id.as_str()),
        "status should expose the oldest active job instead of a newer cancelled job"
    );
    assert_eq!(
        status.current_room_id.as_deref(),
        Some("!active:example.org"),
        "a queued successor must not clear its predecessor's shared status"
    );

    service
        .cancel_job("client", &first.job_id)
        .await
        .expect("cancel active predecessor");
    retirement.send_replace(Some(SearchCrawlerRetirementOutcome::Stopped));
}

#[tokio::test]
async fn same_client_rebuilds_are_serialized_and_cancel_independently() {
    let service =
        SearchIndexService::open(temp_db_path("same-client-rebuilds")).expect("open index");
    service
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event())])
        .await
        .expect("index event");
    let outcome_sender = install_rebuild_retirement_gate(&service);
    let matrix_client = matrix_client().await;
    let first = service
        .rebuild_index(matrix_client.clone(), "client".to_owned(), None, Vec::new())
        .expect("queue first rebuild");
    let write_gate = block_index_writes(service.path());

    outcome_sender.send_replace(Some(SearchCrawlerRetirementOutcome::Stopped));
    wait_for_job_state(&service, &first.job_id, SearchIndexJobState::Running).await;
    let second = service
        .rebuild_index(matrix_client, "client".to_owned(), None, Vec::new())
        .expect("queue second rebuild");
    assert_ne!(first.job_id, second.job_id);
    {
        let entries = service.crawlers.owner().read();
        let Some(SearchCrawlerEntry::Blocked(block)) = entries.get("client") else {
            panic!("same-client rebuilds must share the crawler lifecycle block");
        };
        assert!(block.active_rebuild_jobs.contains(&first.job_id));
        assert!(block.active_rebuild_jobs.contains(&second.job_id));
    }
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }

    assert_eq!(
        job_state(&service, &second.job_id),
        SearchIndexJobState::Queued,
        "a same-client rebuild must remain queued behind the running job"
    );
    let indexed_event_count: u64 = write_gate
        .query_row(
            "SELECT COUNT(*) FROM indexed_events WHERE client_id = 'client'",
            [],
            |row| row.get(0),
        )
        .expect("read index through write gate");
    assert_eq!(
        indexed_event_count, 1,
        "the queued rebuild must not clear the index"
    );

    let cancel_service = service.clone();
    let first_job_id = first.job_id.clone();
    let cancel_task = tokio::spawn(async move {
        cancel_service
            .cancel_job("client", &first_job_id)
            .await
            .expect("cancel first rebuild");
    });
    wait_for_job_state(&service, &first.job_id, SearchIndexJobState::Cancelled).await;
    assert_eq!(
        job_state(&service, &first.job_id),
        SearchIndexJobState::Cancelled
    );
    assert_eq!(
        job_state(&service, &second.job_id),
        SearchIndexJobState::Queued,
        "cancelling one same-client rebuild must not cancel its sibling"
    );

    write_gate
        .execute_batch("COMMIT")
        .expect("release index write gate");
    drop(write_gate);
    cancel_task.await.expect("join first cancellation");
    wait_for_job_state(&service, &second.job_id, SearchIndexJobState::Completed).await;
    wait_for_rebuild_reservations_to_release(&service).await;

    assert_eq!(
        job_state(&service, &first.job_id),
        SearchIndexJobState::Cancelled
    );
    assert_eq!(
        job_state(&service, &second.job_id),
        SearchIndexJobState::Completed
    );
}
