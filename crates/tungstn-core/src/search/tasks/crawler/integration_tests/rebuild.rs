use std::{future::pending, sync::Arc, time::Duration};

use matrix_sdk::Client as MatrixClient;
use tokio::sync::{Notify, oneshot};

use super::{
    super::*,
    lifecycle::{
        DropSignal, indexed_event, install_gated_crawler, temp_db_path, wait_for_job_state,
    },
};
use crate::search::{
    SearchIndexJobState, SearchIndexMutation, SearchIndexService, SearchRoomEncryption,
    SearchRoomInfo, SearchScope,
};

#[tokio::test]
async fn rebuild_waits_for_retired_crawler_before_clearing_index() {
    let matrix_client = MatrixClient::builder()
        .homeserver_url("http://localhost")
        .build()
        .await
        .expect("build matrix client");
    let service = SearchIndexService::open(temp_db_path("rebuild-handoff")).expect("open index");
    service
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event())])
        .await
        .expect("index event");
    let (cleanup_started, release_cleanup, _) = install_gated_crawler(&service);

    let job = service
        .rebuild_index(matrix_client, "client".to_owned(), None, Vec::new())
        .expect("queue rebuild");
    tokio::time::timeout(Duration::from_secs(1), cleanup_started.notified())
        .await
        .expect("rebuild should start crawler cleanup");

    assert_eq!(
        service
            .rebuilds
            .owner()
            .read()
            .get(&job.job_id)
            .expect("job record")
            .job
            .state,
        SearchIndexJobState::Queued
    );
    let response = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("search before handoff");
    assert_eq!(response.results.len(), 1);

    release_cleanup.notify_one();
    wait_for_job_state(&service, &job.job_id, SearchIndexJobState::Completed).await;
    let response = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("search after rebuild");
    assert!(response.results.is_empty());
}

#[tokio::test]
async fn crawler_start_waits_behind_the_active_rebuild_reservation() {
    let matrix_client = MatrixClient::builder()
        .homeserver_url("http://localhost")
        .build()
        .await
        .expect("build matrix client");
    let service =
        SearchIndexService::open(temp_db_path("start-during-rebuild")).expect("open index");
    service
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event())])
        .await
        .expect("index event");
    let (cleanup_started, release_cleanup, _) = install_gated_crawler(&service);

    let job = service
        .rebuild_index(matrix_client.clone(), "client".to_owned(), None, Vec::new())
        .expect("queue rebuild");
    tokio::time::timeout(Duration::from_secs(1), cleanup_started.notified())
        .await
        .expect("rebuild should start crawler cleanup");

    service
        .start_background_crawler(
            matrix_client,
            "client".to_owned(),
            vec![SearchRoomInfo {
                room_id: "!pending:example.org".to_owned(),
                encryption: SearchRoomEncryption::Encrypted,
            }],
        )
        .expect("defer crawler start");

    {
        let entries = service.crawlers.owner().read();
        let Some(SearchCrawlerEntry::Blocked(block)) = entries.get("client") else {
            panic!("rebuild must retain a blocked crawler lifecycle entry");
        };
        assert!(block.active_rebuild_jobs.contains(&job.job_id));
        assert_eq!(
            block
                .pending_start
                .as_ref()
                .map(PendingSearchCrawlerStart::queued_room_count),
            Some(1)
        );
    }
    assert!(!service.has_current_crawler("client"));
    assert_eq!(
        service
            .rebuilds
            .owner()
            .read()
            .get(&job.job_id)
            .expect("job record")
            .job
            .state,
        SearchIndexJobState::Queued
    );
    let response = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("search before handoff");
    assert_eq!(response.results.len(), 1);
    assert_eq!(
        service
            .status("client".to_owned(), 0)
            .await
            .expect("status before handoff")
            .error_count,
        0
    );

    release_cleanup.notify_one();
    wait_for_job_state(&service, &job.job_id, SearchIndexJobState::Completed).await;
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if service
                .status("client".to_owned(), 0)
                .await
                .expect("status after handoff")
                .error_count
                > 0
            {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("pending crawler should run after rebuild completion");
    assert!(service.has_current_crawler("client"));
}

#[tokio::test]
async fn queued_cancellation_survives_crawler_shutdown_timeout_and_cleans_status() {
    let matrix_client = MatrixClient::builder()
        .homeserver_url("http://localhost")
        .build()
        .await
        .expect("build matrix client");
    let service = SearchIndexService::open(temp_db_path("cancel-timeout")).expect("open index");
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
    .expect("seed crawler status");

    let cancellation = Arc::new(SearchCrawlerCancellation::new());
    let cleanup_started = Arc::new(Notify::new());
    let task_started = Arc::new(Notify::new());
    let (dropped_sender, dropped_receiver) = oneshot::channel();
    let task = tokio::spawn({
        let cancellation = cancellation.clone();
        let cleanup_started = cleanup_started.clone();
        let task_started = task_started.clone();
        async move {
            let _drop_signal = DropSignal(Some(dropped_sender));
            task_started.notify_one();
            cancellation.cancelled().await;
            cleanup_started.notify_one();
            pending::<()>().await;
        }
    });
    tokio::time::timeout(Duration::from_secs(1), task_started.notified())
        .await
        .expect("crawler should start");
    service.crawlers.owner().write().insert(
        "client".to_owned(),
        SearchCrawlerEntry::Running(SearchCrawlerTask::new(
            cancellation,
            Arc::new(SearchCrawlerQueue::default()),
            task,
        )),
    );

    let job = service
        .rebuild_index_with_crawler_shutdown_timeout(
            matrix_client,
            "client".to_owned(),
            None,
            Vec::new(),
            Duration::from_millis(200),
        )
        .expect("queue rebuild");
    service
        .cancel_job("client", &job.job_id)
        .await
        .expect("cancel queued rebuild");
    tokio::time::timeout(Duration::from_secs(1), cleanup_started.notified())
        .await
        .expect("crawler should observe retirement");

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let released = {
                let entries = service.crawlers.owner().read();
                matches!(
                    entries.get("client"),
                    Some(SearchCrawlerEntry::Blocked(block))
                        if block.active_rebuild_jobs.is_empty()
                            && block.retirement.as_ref().is_some_and(|retirement| {
                                matches!(
                                    retirement.outcome(),
                                    Some(SearchCrawlerRetirementOutcome::Failed(
                                        crate::error::SearchCrawlerError::ShutdownTimeout {
                                            timeout_ms: 200
                                        }
                                    ))
                                )
                            })
                )
            };
            if released {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("failed retirement should release the rebuild reservation");
    tokio::time::timeout(Duration::from_secs(1), dropped_receiver)
        .await
        .expect("timed-out crawler should be aborted and joined")
        .expect("crawler drop signal");

    assert_eq!(
        service
            .rebuilds
            .owner()
            .read()
            .get(&job.job_id)
            .expect("job record")
            .job
            .state,
        SearchIndexJobState::Cancelled
    );
    assert_eq!(
        service
            .status("client".to_owned(), 0)
            .await
            .expect("search status")
            .current_room_id,
        None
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
    assert_eq!(response.results.len(), 1);
}
