use std::{future::pending, sync::Arc, time::Duration};

use matrix_sdk::Client as MatrixClient;
use tokio::sync::{Notify, oneshot};

use super::{
    super::*,
    lifecycle::{DropSignal, temp_db_path},
};
use crate::search::{SearchIndexService, SearchRoomEncryption, SearchRoomInfo};

#[tokio::test]
async fn restart_observes_a_finished_crawler_panic_before_replacement() {
    let matrix_client = MatrixClient::builder()
        .homeserver_url("http://localhost")
        .build()
        .await
        .expect("build matrix client");
    let service = SearchIndexService::open(temp_db_path("panic-reap")).expect("open index");
    let cancellation = Arc::new(SearchCrawlerCancellation::new());
    let started = Arc::new(Notify::new());
    let task = tokio::spawn({
        let started = started.clone();
        async move {
            started.notify_one();
            panic!("characterized crawler panic");
        }
    });
    service.crawlers.owner().write().insert(
        "client".to_owned(),
        SearchCrawlerEntry::Running(SearchCrawlerTask::new(
            cancellation,
            Arc::new(SearchCrawlerQueue::default()),
            task,
        )),
    );
    tokio::time::timeout(Duration::from_secs(1), started.notified())
        .await
        .expect("panicking crawler should start");
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let finished = {
                let entries = service.crawlers.owner().read();
                matches!(
                    entries.get("client"),
                    Some(SearchCrawlerEntry::Running(crawler)) if crawler.is_finished()
                )
            };
            if finished {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("crawler task should finish");

    service
        .start_background_crawler(
            matrix_client.clone(),
            "client".to_owned(),
            vec![SearchRoomInfo {
                room_id: "!pending:example.org".to_owned(),
                encryption: SearchRoomEncryption::Encrypted,
            }],
        )
        .expect("first restart should begin finished-task reaping");
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let failed = {
                let entries = service.crawlers.owner().read();
                matches!(
                    entries.get("client"),
                    Some(SearchCrawlerEntry::Blocked(block))
                        if block.pending_start.is_none()
                            && matches!(
                                block
                                    .retirement
                                    .as_ref()
                                    .and_then(|retirement| retirement.outcome()),
                                Some(SearchCrawlerRetirementOutcome::Failed(_))
                            )
                )
            };
            if failed {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("finished crawler outcome should be reaped");

    let error = service
        .start_background_crawler(
            matrix_client,
            "client".to_owned(),
            vec![SearchRoomInfo {
                room_id: "!next:example.org".to_owned(),
                encryption: SearchRoomEncryption::Encrypted,
            }],
        )
        .expect_err("a panicked crawler must not be silently replaced");
    assert!(error.to_string().contains("panicked"));
    assert!(!service.has_current_crawler("client"));
}

#[tokio::test]
async fn dropping_last_service_aborts_crawler_without_reference_cycle() {
    let service = SearchIndexService::open(temp_db_path("drop-service")).expect("open index");
    let cancellation = Arc::new(SearchCrawlerCancellation::new());
    let (dropped_sender, dropped_receiver) = oneshot::channel();
    let started = Arc::new(Notify::new());
    let worker = service.crawler_worker();
    let task = tokio::spawn({
        let started = started.clone();
        async move {
            let _worker = worker;
            let _drop_signal = DropSignal(Some(dropped_sender));
            started.notify_one();
            pending::<()>().await;
        }
    });
    service.crawlers.owner().write().insert(
        "client".to_owned(),
        SearchCrawlerEntry::Running(SearchCrawlerTask::new(
            cancellation,
            Arc::new(SearchCrawlerQueue::default()),
            task,
        )),
    );
    tokio::time::timeout(Duration::from_secs(1), started.notified())
        .await
        .expect("crawler worker should start");

    drop(service);

    tokio::time::timeout(Duration::from_secs(1), dropped_receiver)
        .await
        .expect("crawler worker should be aborted")
        .expect("drop signal sender should run");
}

#[tokio::test]
async fn dropping_last_service_aborts_an_in_flight_retirement_without_a_cycle() {
    let service = SearchIndexService::open(temp_db_path("drop-retirement")).expect("open index");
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

    let retirement = service
        .block_search_crawler("client", None, true, Duration::from_secs(60))
        .expect("retirement");
    tokio::time::timeout(Duration::from_secs(1), cleanup_started.notified())
        .await
        .expect("retirement should start");

    drop(retirement);
    drop(service);

    tokio::time::timeout(Duration::from_secs(1), dropped_receiver)
        .await
        .expect("retirement owner should abort the crawler")
        .expect("crawler drop signal");
}
