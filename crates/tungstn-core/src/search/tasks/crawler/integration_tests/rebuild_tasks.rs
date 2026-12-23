use std::{sync::Arc, time::Duration};

use futures_util::{pin_mut, poll};

use super::{
    super::*,
    lifecycle::{indexed_event, temp_db_path, wait_for_job_state},
    rebuild_support::{
        block_index_writes, install_rebuild_retirement_gate, job_state, matrix_client,
        wait_for_rebuild_reservations_to_release,
    },
};
use crate::search::{SearchIndexJobState, SearchIndexMutation, SearchIndexService, SearchScope};

#[tokio::test]
async fn dropping_last_service_reaps_an_in_flight_rebuild_without_a_reference_cycle() {
    let service =
        SearchIndexService::open(temp_db_path("detached-rebuild-owner")).expect("open index");
    let outcome_sender = install_rebuild_retirement_gate(&service);
    let job = service
        .rebuild_index(matrix_client().await, "client".to_owned(), None, Vec::new())
        .expect("queue rebuild");
    let rebuild_registry = Arc::downgrade(service.rebuilds.owner());
    let crawler_registry = Arc::downgrade(service.crawlers.owner());
    let write_gate = block_index_writes(service.path());

    outcome_sender.send_replace(Some(SearchCrawlerRetirementOutcome::Stopped));
    wait_for_job_state(&service, &job.job_id, SearchIndexJobState::Running).await;
    drop(service);

    tokio::time::timeout(Duration::from_secs(5), async {
        while rebuild_registry.upgrade().is_some() || crawler_registry.upgrade().is_some() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the rebuild reaper must not retain either service registry");

    write_gate
        .execute_batch("COMMIT")
        .expect("release index write gate");
}

#[tokio::test]
async fn running_cancellation_stays_terminal_while_an_in_flight_clear_finishes() {
    let service =
        SearchIndexService::open(temp_db_path("running-cancel-clear")).expect("open index");
    service
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event())])
        .await
        .expect("index event");
    crate::search::persistence::set_current_room(
        service.path(),
        "client",
        Some("!old:example.org".to_owned()),
    )
    .await
    .expect("seed rebuild status");
    let outcome_sender = install_rebuild_retirement_gate(&service);
    let job = service
        .rebuild_index(matrix_client().await, "client".to_owned(), None, Vec::new())
        .expect("queue rebuild");
    let write_gate = block_index_writes(service.path());

    outcome_sender.send_replace(Some(SearchCrawlerRetirementOutcome::Stopped));
    wait_for_job_state(&service, &job.job_id, SearchIndexJobState::Running).await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(
        job_state(&service, &job.job_id),
        SearchIndexJobState::Running,
        "in-flight clear must wait on SQLite busy_timeout while write_gate is held"
    );
    let cancellation = service.cancel_job("client", &job.job_id);
    pin_mut!(cancellation);
    assert!(
        poll!(&mut cancellation).is_pending(),
        "successful cancellation must wait for in-flight index work to quiesce"
    );
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        poll!(&mut cancellation).is_pending(),
        "in-flight clear must remain blocked until write_gate commits"
    );
    assert_eq!(
        job_state(&service, &job.job_id),
        SearchIndexJobState::Cancelled
    );

    write_gate
        .execute_batch("COMMIT")
        .expect("release index write gate");
    drop(write_gate);
    cancellation.await.expect("cancel running rebuild");
    let status = service
        .status("client".to_owned(), 0)
        .await
        .expect("status after cancellation");
    assert_eq!(
        status.current_room_id, None,
        "successful cancellation must include status cleanup"
    );
    assert_eq!(status.error_count, 0);
    assert_eq!(status.last_error, None);
    {
        let entries = service.crawlers.owner().read();
        let Some(SearchCrawlerEntry::Blocked(block)) = entries.get("client") else {
            panic!("synthetic crawler retirement should remain blocked");
        };
        assert!(
            block.active_rebuild_jobs.is_empty(),
            "successful cancellation must include crawler reservation release"
        );
    }

    assert_eq!(
        job_state(&service, &job.job_id),
        SearchIndexJobState::Cancelled,
        "normal task completion must not overwrite a terminal cancellation"
    );
    let response = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("search after cancelled rebuild");
    assert!(
        response.results.is_empty(),
        "cancellation does not interrupt a full-index clear that already started"
    );
}

#[tokio::test]
async fn shutdown_timeout_retains_the_same_client_turn_until_sqlite_quiesces() {
    let service =
        SearchIndexService::open(temp_db_path("rebuild-timeout-turn")).expect("open index");
    service
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event())])
        .await
        .expect("index event");
    crate::search::persistence::set_current_room(
        service.path(),
        "client",
        Some("!active:example.org".to_owned()),
    )
    .await
    .expect("seed rebuild status");
    let outcome_sender = install_rebuild_retirement_gate(&service);
    let matrix_client = matrix_client().await;
    let first = service
        .rebuild_index(matrix_client.clone(), "client".to_owned(), None, Vec::new())
        .expect("queue first rebuild");
    let write_gate = block_index_writes(service.path());

    outcome_sender.send_replace(Some(SearchCrawlerRetirementOutcome::Stopped));
    wait_for_job_state(&service, &first.job_id, SearchIndexJobState::Running).await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(
        job_state(&service, &first.job_id),
        SearchIndexJobState::Running,
        "in-flight clear must wait on SQLite busy_timeout while write_gate is held"
    );
    let second = service
        .rebuild_index(matrix_client, "client".to_owned(), None, Vec::new())
        .expect("queue second rebuild");

    let error = service
        .cancel_job_with_shutdown_timeout("client", &first.job_id, Duration::ZERO)
        .await
        .expect_err("blocked SQLite work should exceed a zero shutdown timeout");
    assert!(error.to_string().contains("did not stop within 0 ms"));
    tokio::time::sleep(Duration::from_millis(30)).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        job_state(&service, &second.job_id),
        SearchIndexJobState::Queued,
        "a timeout must retain the FIFO turn while blocking SQLite work is still active"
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
        "in-flight clear must remain blocked until write_gate commits"
    );
    {
        let entries = service.crawlers.owner().read();
        let Some(SearchCrawlerEntry::Blocked(block)) = entries.get("client") else {
            panic!("same-client rebuilds must share the crawler lifecycle block");
        };
        assert!(
            block.active_rebuild_jobs.contains(&first.job_id),
            "a timeout must retain the active rebuild's crawler reservation"
        );
        assert!(block.active_rebuild_jobs.contains(&second.job_id));
    }

    write_gate
        .execute_batch("COMMIT")
        .expect("release index write gate");
    drop(write_gate);
    service
        .cancel_job("client", &first.job_id)
        .await
        .expect("observe quiescence after releasing SQLite");
    wait_for_job_state(&service, &second.job_id, SearchIndexJobState::Completed).await;
    wait_for_rebuild_reservations_to_release(&service).await;
    let status = service
        .status("client".to_owned(), 0)
        .await
        .expect("status after timeout recovery");
    assert_eq!(
        status.current_room_id, None,
        "completion after a timeout must still include status cleanup"
    );
    assert_eq!(status.error_count, 0);
    assert_eq!(status.last_error, None);
}

#[tokio::test]
async fn concurrent_and_repeated_cancellation_share_one_completion() {
    let service =
        SearchIndexService::open(temp_db_path("shared-rebuild-cancel")).expect("open index");
    service
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event())])
        .await
        .expect("index event");
    let outcome_sender = install_rebuild_retirement_gate(&service);
    let job = service
        .rebuild_index(matrix_client().await, "client".to_owned(), None, Vec::new())
        .expect("queue rebuild");
    let write_gate = block_index_writes(service.path());

    outcome_sender.send_replace(Some(SearchCrawlerRetirementOutcome::Stopped));
    wait_for_job_state(&service, &job.job_id, SearchIndexJobState::Running).await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(
        job_state(&service, &job.job_id),
        SearchIndexJobState::Running,
        "in-flight clear must wait on SQLite busy_timeout while write_gate is held"
    );
    let first = service.cancel_job("client", &job.job_id);
    let second = service.cancel_job("client", &job.job_id);
    pin_mut!(first, second);
    assert!(poll!(&mut first).is_pending());
    assert!(poll!(&mut second).is_pending());
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        poll!(&mut first).is_pending(),
        "first cancellation must remain blocked until write_gate commits"
    );
    assert!(
        poll!(&mut second).is_pending(),
        "second cancellation must remain blocked until write_gate commits"
    );
    assert_eq!(
        job_state(&service, &job.job_id),
        SearchIndexJobState::Cancelled
    );

    write_gate
        .execute_batch("COMMIT")
        .expect("release index write gate");
    drop(write_gate);
    first.await.expect("first cancellation");
    second.await.expect("second cancellation");

    let status = service
        .status("client".to_owned(), 0)
        .await
        .expect("status after shared cancellation");
    assert_eq!(status.error_count, 0);
    assert_eq!(status.last_error, None);
    let response = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("search after shared cancellation");
    assert!(
        response.results.is_empty(),
        "in-flight clear must finish after write_gate commits"
    );

    let repeated = service.cancel_job("client", &job.job_id);
    pin_mut!(repeated);
    assert!(
        poll!(&mut repeated).is_ready(),
        "a repeated cancellation should reuse the completed lifecycle outcome"
    );
}
