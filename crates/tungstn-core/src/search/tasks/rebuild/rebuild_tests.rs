use std::{sync::Arc, time::Duration};

use futures_util::{pin_mut, poll};
use matrix_sdk::Client as MatrixClient;
use tokio::sync::{Notify, mpsc, oneshot};

use super::{
    SearchRebuildSequencer,
    lifecycle::SearchRebuildRegistry,
    owner::{SearchRebuildCancellation, SearchRebuildCompletion, SearchRebuildTask},
    sequencer::SearchRebuildTurn,
};
use crate::error::{CoreError, SearchRebuildError};
use crate::search::{
    SearchIndexJobState, SearchIndexService,
    tasks::crawler::{
        SearchCrawlerBlock, SearchCrawlerEntry, SearchCrawlerRetirement,
        SearchCrawlerRetirementOutcome,
    },
};

struct DropSignal(Option<oneshot::Sender<()>>);

impl Drop for DropSignal {
    fn drop(&mut self) {
        if let Some(sender) = self.0.take() {
            let _ = sender.send(());
        }
    }
}

async fn report_turn(
    mut turn: SearchRebuildTurn,
    sequence: usize,
    sender: mpsc::UnboundedSender<usize>,
) {
    turn.wait().await;
    sender.send(sequence).expect("report rebuild turn");
}

#[tokio::test]
async fn same_client_turns_follow_synchronous_reservation_order() {
    let sequencer = SearchRebuildSequencer::default();
    let first = sequencer.reserve("client");
    let second = sequencer.reserve("client");
    let third = sequencer.reserve("client");
    let (sender, mut receiver) = mpsc::unbounded_channel();

    let third_task = tokio::spawn(report_turn(third, 3, sender.clone()));
    let second_task = tokio::spawn(report_turn(second, 2, sender.clone()));
    let first_task = tokio::spawn(report_turn(first, 1, sender));

    assert_eq!(receiver.recv().await, Some(1));
    assert_eq!(receiver.recv().await, Some(2));
    assert_eq!(receiver.recv().await, Some(3));

    first_task.await.expect("join first turn");
    second_task.await.expect("join second turn");
    third_task.await.expect("join third turn");
}

#[tokio::test]
async fn dropping_a_queued_middle_turn_does_not_release_its_successor_early() {
    let sequencer = SearchRebuildSequencer::default();
    let mut first = sequencer.reserve("client");
    let second = sequencer.reserve("client");
    let mut third = sequencer.reserve("client");

    first.wait().await;
    drop(second);
    {
        let third_wait = third.wait();
        pin_mut!(third_wait);
        assert!(
            poll!(&mut third_wait).is_pending(),
            "dropping a middle ticket must not bypass the serving ticket"
        );
    }

    drop(first);
    third.wait().await;
}

#[tokio::test]
async fn different_client_lanes_remain_independent() {
    let sequencer = SearchRebuildSequencer::default();
    let mut first_client = sequencer.reserve("first");
    let mut second_client = sequencer.reserve("second");

    first_client.wait().await;
    second_client.wait().await;
}

#[tokio::test]
async fn cancellation_state_wakes_registered_and_late_waiters() {
    let cancellation = Arc::new(SearchRebuildCancellation::new());
    let registered_waiter = cancellation.cancelled();
    pin_mut!(registered_waiter);
    assert!(poll!(&mut registered_waiter).is_pending());

    cancellation.cancel();

    registered_waiter.await;
    tokio::time::timeout(Duration::from_secs(1), cancellation.cancelled())
        .await
        .expect("late cancellation waiter should observe retained state");
}

#[test]
fn cancelling_an_unknown_job_preserves_the_public_failure() {
    let Err(error) = SearchRebuildRegistry::new().request_cancellation("client", "missing-job")
    else {
        panic!("missing rebuild job should fail");
    };

    assert!(matches!(
        &error,
        CoreError::SearchRebuild(SearchRebuildError::JobNotFound)
    ));
    assert_eq!(error.to_string(), "Search index job not found");
}

#[tokio::test]
async fn shutdown_timeout_retains_the_driver_until_cooperative_exit() {
    let cancellation = Arc::new(SearchRebuildCancellation::new());
    let completion = SearchRebuildCompletion::pending();
    let started = Arc::new(Notify::new());
    let (release_sender, release_receiver) = oneshot::channel();
    let (dropped_sender, mut dropped_receiver) = oneshot::channel();
    let driver = tokio::spawn({
        let started = started.clone();
        let completion = completion.clone();
        async move {
            let _drop_signal = DropSignal(Some(dropped_sender));
            started.notify_one();
            release_receiver.await.expect("release rebuild driver");
            completion.complete(super::owner::SearchRebuildTaskOutcome::Cancelled);
        }
    });
    started.notified().await;
    let task = SearchRebuildTask::new(cancellation.clone(), completion.clone(), driver);

    let error = task
        .wait_for_shutdown("client", "job", Duration::ZERO, true)
        .await
        .expect_err("non-cooperative rebuild driver should time out");
    assert!(matches!(
        &error,
        CoreError::SearchRebuild(SearchRebuildError::ShutdownTimeout { timeout_ms: 0 })
    ));
    assert_eq!(
        error.to_string(),
        "Search index rebuild did not stop within 0 ms"
    );
    assert!(cancellation.is_cancelled());
    assert!(completion.outcome().is_none());
    assert!(matches!(
        dropped_receiver.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));

    release_sender.send(()).expect("release rebuild driver");
    task.wait_for_shutdown("client", "job", Duration::from_secs(1), true)
        .await
        .expect("repeated shutdown should join the eventual real outcome");
    dropped_receiver
        .try_recv()
        .expect("cooperatively stopped rebuild driver must be joined");
}

#[tokio::test]
async fn driver_exit_without_completion_preserves_the_public_failure() {
    let cancellation = Arc::new(SearchRebuildCancellation::new());
    let completion = SearchRebuildCompletion::pending();
    let task = SearchRebuildTask::new(cancellation, completion, tokio::spawn(async {}));

    let error = task
        .wait_for_shutdown("client", "job", Duration::from_secs(1), false)
        .await
        .expect_err("driver exit without completion should fail");
    assert!(matches!(
        &error,
        CoreError::SearchRebuild(SearchRebuildError::DriverFailed { message })
            if message.as_ref() == "Search index rebuild stopped without reporting completion"
    ));
    assert_eq!(
        error.to_string(),
        "Search index rebuild stopped without reporting completion"
    );
}

#[tokio::test]
async fn dropping_the_rebuild_owner_reaps_after_cooperative_shutdown() {
    let cancellation = Arc::new(SearchRebuildCancellation::new());
    let completion = SearchRebuildCompletion::pending();
    let started = Arc::new(Notify::new());
    let (cancellation_seen_sender, cancellation_seen_receiver) = oneshot::channel();
    let (release_sender, release_receiver) = oneshot::channel();
    let (dropped_sender, mut dropped_receiver) = oneshot::channel();
    let driver = tokio::spawn({
        let started = started.clone();
        let cancellation = cancellation.clone();
        async move {
            let _drop_signal = DropSignal(Some(dropped_sender));
            started.notify_one();
            cancellation.cancelled().await;
            cancellation_seen_sender
                .send(())
                .expect("report observed cancellation");
            release_receiver.await.expect("release rebuild driver");
        }
    });
    started.notified().await;
    let task = SearchRebuildTask::new(cancellation.clone(), completion.clone(), driver);

    drop(task);

    assert!(cancellation.is_cancelled());
    tokio::time::timeout(Duration::from_secs(1), cancellation_seen_receiver)
        .await
        .expect("owner drop should signal cancellation")
        .expect("cancellation observation signal");
    assert!(matches!(
        dropped_receiver.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    release_sender.send(()).expect("release rebuild driver");
    tokio::time::timeout(Duration::from_secs(1), dropped_receiver)
        .await
        .expect("owner drop reaper should await the rebuild driver")
        .expect("rebuild driver drop signal");
    tokio::time::timeout(Duration::from_secs(1), async {
        while completion.outcome().is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("owner drop reaper should reconcile driver completion");
    assert!(matches!(
        completion.outcome(),
        Some(super::owner::SearchRebuildTaskOutcome::DriverFailed(_))
    ));
}

#[tokio::test]
async fn worker_panic_fails_the_job_and_finishes_cleanup_before_completion() {
    let path = std::env::temp_dir().join(format!(
        "tungstn-search-rebuild-panic-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let service = SearchIndexService::open(path).expect("open index");
    crate::search::persistence::set_current_room(
        service.path(),
        "client",
        Some("!old:example.org".to_owned()),
    )
    .await
    .expect("seed rebuild status");
    let (retirement, retirement_outcome) = SearchCrawlerRetirement::pending();
    service.crawlers.owner().write().insert(
        "client".to_owned(),
        SearchCrawlerEntry::Blocked(SearchCrawlerBlock::new(Some(retirement), [])),
    );
    let matrix_client = MatrixClient::builder()
        .homeserver_url("http://localhost")
        .build()
        .await
        .expect("build matrix client");
    let job = service
        .rebuild_index_with_test_panic(matrix_client, "client".to_owned())
        .expect("queue panicking rebuild");
    retirement_outcome.send_replace(Some(SearchCrawlerRetirementOutcome::Stopped));

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let state = service
                .rebuilds
                .owner()
                .read()
                .get(&job.job_id)
                .expect("job record")
                .job
                .state
                .clone();
            if state == SearchIndexJobState::Failed {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("panicking rebuild should fail");
    service
        .cancel_job("client", &job.job_id)
        .await
        .expect("terminal cancellation should wait for cleanup");

    let status = service
        .status("client".to_owned(), 0)
        .await
        .expect("status after panic");
    assert_eq!(status.current_room_id, None);
    assert_eq!(status.error_count, 1);
    assert_eq!(
        status.rebuild_job.as_ref().map(|job| &job.state),
        Some(&SearchIndexJobState::Failed)
    );
    assert!(
        status
            .last_error
            .is_some_and(|error| error.contains("panicked"))
    );
    let entries = service.crawlers.owner().read();
    let Some(SearchCrawlerEntry::Blocked(block)) = entries.get("client") else {
        panic!("synthetic crawler retirement should remain blocked");
    };
    assert!(block.active_rebuild_jobs.is_empty());
}
