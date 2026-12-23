use std::{path::PathBuf, sync::Arc, time::Duration};

use tokio::sync::{Notify, oneshot};

use super::super::*;
use crate::search::{SearchIndexEvent, SearchIndexJobState, SearchIndexService};

pub(super) struct DropSignal(pub(super) Option<oneshot::Sender<()>>);

impl Drop for DropSignal {
    fn drop(&mut self) {
        if let Some(sender) = self.0.take() {
            let _ = sender.send(());
        }
    }
}

pub(super) fn temp_db_path(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-search-crawler-{name}-{}.sqlite3",
        uuid::Uuid::new_v4()
    ))
}

pub(super) fn indexed_event() -> SearchIndexEvent {
    SearchIndexEvent {
        client_id: "client".to_owned(),
        room_id: "!room:example.org".to_owned(),
        event_id: "$event".to_owned(),
        sender_id: "@alice:example.org".to_owned(),
        origin_server_ts: 1_700_000_000,
        event_type: "m.room.message".to_owned(),
        msgtype: Some("m.text".to_owned()),
        body: "preserved needle".to_owned(),
        sender_display_name: Some("Alice".to_owned()),
        sender_avatar_url: None,
    }
}

pub(super) fn install_gated_crawler(
    service: &SearchIndexService,
) -> (Arc<Notify>, Arc<Notify>, Arc<SearchCrawlerCancellation>) {
    let cancellation = Arc::new(SearchCrawlerCancellation::new());
    let cleanup_started = Arc::new(Notify::new());
    let release_cleanup = Arc::new(Notify::new());
    let task = tokio::spawn({
        let cancellation = cancellation.clone();
        let cleanup_started = cleanup_started.clone();
        let release_cleanup = release_cleanup.clone();
        async move {
            cancellation.cancelled().await;
            cleanup_started.notify_one();
            release_cleanup.notified().await;
        }
    });
    service.crawlers.owner().write().insert(
        "client".to_owned(),
        SearchCrawlerEntry::Running(SearchCrawlerTask::new(
            cancellation.clone(),
            Arc::new(SearchCrawlerQueue::default()),
            task,
        )),
    );
    (cleanup_started, release_cleanup, cancellation)
}

pub(super) async fn wait_for_job_state(
    service: &SearchIndexService,
    job_id: &str,
    expected: SearchIndexJobState,
) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let state = service
                .rebuilds
                .owner()
                .read()
                .get(job_id)
                .expect("job record")
                .job
                .state
                .clone();
            if state == expected {
                return;
            }
            if matches!(
                state,
                SearchIndexJobState::Completed
                    | SearchIndexJobState::Cancelled
                    | SearchIndexJobState::Failed
            ) {
                panic!(
                    "job {job_id} reached unexpected terminal state {state:?} while waiting for {expected:?}"
                );
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        let state = service
            .rebuilds
            .owner()
            .read()
            .get(job_id)
            .map(|record| record.job.state.clone());
        panic!(
            "timed out waiting for job {job_id} to reach {expected:?}; last state was {state:?}"
        );
    });
}

#[tokio::test]
async fn service_stop_waits_for_crawler_cleanup_and_is_idempotent() {
    let service = SearchIndexService::open(temp_db_path("stop")).expect("open index");
    crate::search::persistence::set_current_room(
        service.path(),
        "client",
        Some("!old:example.org".to_owned()),
    )
    .await
    .expect("seed crawler status");
    let (cleanup_started, release_cleanup, cancellation) = install_gated_crawler(&service);
    assert!(
        service
            .status("client".to_owned(), 0)
            .await
            .expect("status while crawler is running")
            .crawler_running
    );
    let stop_service = service.clone();
    let stop = tokio::spawn(async move {
        stop_service
            .stop_background_crawler("client")
            .await
            .expect("stop crawler");
    });

    tokio::time::timeout(Duration::from_secs(1), cleanup_started.notified())
        .await
        .expect("crawler cleanup should start");
    assert!(cancellation.is_cancelled());
    assert!(!stop.is_finished());
    assert_eq!(
        service
            .status("client".to_owned(), 0)
            .await
            .expect("status during cleanup")
            .current_room_id
            .as_deref(),
        Some("!old:example.org")
    );
    release_cleanup.notify_one();
    tokio::time::timeout(Duration::from_secs(1), stop)
        .await
        .expect("stop should finish")
        .expect("stop task");

    assert!(!service.has_current_crawler("client"));
    assert_eq!(
        service
            .status("client".to_owned(), 0)
            .await
            .expect("status after cleanup")
            .current_room_id,
        None
    );
    service
        .stop_background_crawler("client")
        .await
        .expect("repeated stop");
}

#[tokio::test]
async fn concurrent_stops_wait_for_the_same_crawler_cleanup() {
    let service = SearchIndexService::open(temp_db_path("concurrent-stop")).expect("open index");
    let (cleanup_started, release_cleanup, cancellation) = install_gated_crawler(&service);

    let first_service = service.clone();
    let first_stop =
        tokio::spawn(async move { first_service.stop_background_crawler("client").await });
    tokio::time::timeout(Duration::from_secs(1), cleanup_started.notified())
        .await
        .expect("first stop should start crawler cleanup");
    let first_retirement = {
        let entries = service.crawlers.owner().read();
        let Some(SearchCrawlerEntry::Blocked(block)) = entries.get("client") else {
            panic!("retiring crawler state must remain discoverable");
        };
        block.retirement.clone().expect("retirement handle")
    };
    let repeated_retirement = service
        .block_search_crawler("client", None, true, CRAWLER_SHUTDOWN_TIMEOUT)
        .expect("shared retirement");
    assert!(Arc::ptr_eq(&first_retirement, &repeated_retirement));

    let second_service = service.clone();
    let second_stop =
        tokio::spawn(async move { second_service.stop_background_crawler("client").await });
    tokio::task::yield_now().await;

    assert!(cancellation.is_cancelled());
    assert!(!first_stop.is_finished());
    assert!(
        !second_stop.is_finished(),
        "every successful stop must wait for the retiring crawler"
    );

    release_cleanup.notify_one();
    tokio::time::timeout(Duration::from_secs(1), first_stop)
        .await
        .expect("first stop should finish")
        .expect("first stop task")
        .expect("first stop result");
    tokio::time::timeout(Duration::from_secs(1), second_stop)
        .await
        .expect("second stop should finish")
        .expect("second stop task")
        .expect("second stop result");
}
