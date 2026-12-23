use std::{future::pending, sync::Arc, time::Duration};

use tokio::{
    sync::{Notify, oneshot},
    task::JoinHandle,
};

use super::*;
use crate::error::{CoreError, SearchCrawlerError};

struct DropSignal(Option<oneshot::Sender<()>>);

impl Drop for DropSignal {
    fn drop(&mut self) {
        if let Some(sender) = self.0.take() {
            let _ = sender.send(());
        }
    }
}

fn task_with_handle(
    cancellation: Arc<SearchCrawlerCancellation>,
    task: JoinHandle<()>,
) -> SearchCrawlerTask {
    SearchCrawlerTask::new(cancellation, Arc::new(SearchCrawlerQueue::default()), task)
}

#[tokio::test]
async fn shutdown_signals_cancellation_and_joins_completion() {
    let cancellation = Arc::new(SearchCrawlerCancellation::new());
    let (completed_sender, mut completed_receiver) = oneshot::channel();
    let task = tokio::spawn({
        let cancellation = cancellation.clone();
        async move {
            cancellation.cancelled().await;
            let _ = completed_sender.send(());
        }
    });
    let crawler = task_with_handle(cancellation, task);

    crawler
        .shutdown("client", Duration::from_secs(1))
        .await
        .expect("shutdown");
    completed_receiver
        .try_recv()
        .expect("crawler task should complete before shutdown returns");
}

#[tokio::test]
async fn shutdown_timeout_aborts_and_joins_non_cooperative_task() {
    let cancellation = Arc::new(SearchCrawlerCancellation::new());
    let (dropped_sender, mut dropped_receiver) = oneshot::channel();
    let started = Arc::new(Notify::new());
    let task = tokio::spawn({
        let started = started.clone();
        async move {
            let _drop_signal = DropSignal(Some(dropped_sender));
            started.notify_one();
            pending::<()>().await;
        }
    });
    started.notified().await;
    let crawler = task_with_handle(cancellation, task);

    let error = crawler
        .shutdown("client", Duration::ZERO)
        .await
        .expect_err("non-cooperative task should time out");
    assert!(matches!(
        &error,
        CoreError::SearchCrawler(SearchCrawlerError::ShutdownTimeout { timeout_ms: 0 })
    ));
    assert_eq!(
        error.to_string(),
        "Search crawler task did not stop within 0 ms"
    );
    dropped_receiver
        .try_recv()
        .expect("aborted task should be joined before shutdown returns");
}

#[tokio::test]
async fn dropping_owner_aborts_in_flight_task() {
    let cancellation = Arc::new(SearchCrawlerCancellation::new());
    let (dropped_sender, dropped_receiver) = oneshot::channel();
    let started = Arc::new(Notify::new());
    let task = tokio::spawn({
        let started = started.clone();
        async move {
            let _drop_signal = DropSignal(Some(dropped_sender));
            started.notify_one();
            pending::<()>().await;
        }
    });
    started.notified().await;

    drop(task_with_handle(cancellation.clone(), task));

    assert!(cancellation.is_cancelled());
    tokio::time::timeout(Duration::from_secs(1), dropped_receiver)
        .await
        .expect("aborted task should be dropped")
        .expect("drop signal sender should run");
}

#[test]
fn queue_deduplicates_pending_rooms_but_allows_completed_rooms_again() {
    let queue = SearchCrawlerQueue::default();
    queue.enqueue_back([
        "!one:example.org".to_owned(),
        "!two:example.org".to_owned(),
        "!one:example.org".to_owned(),
    ]);

    assert_eq!(queue.len(), 2);
    assert_eq!(queue.pop_front().as_deref(), Some("!one:example.org"));
    queue.enqueue_back(["!one:example.org".to_owned()]);
    assert_eq!(queue.pop_front().as_deref(), Some("!two:example.org"));
    assert_eq!(queue.pop_front().as_deref(), Some("!one:example.org"));
    assert_eq!(queue.pop_front(), None);
}
