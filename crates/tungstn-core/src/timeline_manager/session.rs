//! Ownership and retirement of one installed timeline generation.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use futures_util::{Stream, StreamExt};
use matrix_sdk::Room as MatrixRoom;
use parking_lot::Mutex;
use tokio::{
    runtime::Handle,
    sync::{mpsc, oneshot, watch},
    task::{AbortHandle, JoinHandle},
};

use tokio_util::sync::CancellationToken;

use crate::error::Result;

use super::{
    generation_registry::TimelineGeneration, read_receipts::ReceiptProfileCache,
    receipts::ScopedReadProgress,
};

pub(super) enum ProjectionControl {
    Flush,
    MembersSynced,
    Barrier(oneshot::Sender<()>),
}

pub(super) enum ProjectionDriverEvent<T> {
    Update(T),
    Flush,
    MembersSynced,
    Barrier(oneshot::Sender<()>),
}

pub(super) type ProjectionBarrierRequests = mpsc::UnboundedReceiver<ProjectionControl>;

/// Holds projection diff publication while a multi-step thread pagination runs.
pub(super) struct ProjectionBatchGuard {
    requests: Option<mpsc::UnboundedSender<ProjectionControl>>,
    batch_depth: Arc<AtomicUsize>,
}

impl Drop for ProjectionBatchGuard {
    fn drop(&mut self) {
        if self.batch_depth.fetch_sub(1, Ordering::AcqRel) == 1
            && let Some(requests) = self.requests.take()
        {
            let _ = requests.send(ProjectionControl::Flush);
        }
    }
}

/// Completion boundary between foreground pagination and the live projection driver.
#[derive(Clone)]
pub(super) struct TimelineProjectionBarrier {
    requests: Option<mpsc::UnboundedSender<ProjectionControl>>,
    batch_depth: Arc<AtomicUsize>,
}

impl TimelineProjectionBarrier {
    pub(super) fn new() -> (Self, ProjectionBarrierRequests) {
        let (requests, receiver) = mpsc::unbounded_channel();
        (
            Self {
                requests: Some(requests),
                batch_depth: Arc::new(AtomicUsize::new(0)),
            },
            receiver,
        )
    }

    #[cfg(test)]
    fn disabled() -> Self {
        Self {
            requests: None,
            batch_depth: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub(super) fn begin_batch(&self) -> ProjectionBatchGuard {
        self.batch_depth.fetch_add(1, Ordering::AcqRel);
        ProjectionBatchGuard {
            requests: self.requests.clone(),
            batch_depth: self.batch_depth.clone(),
        }
    }

    pub(super) fn is_batching(&self) -> bool {
        self.batch_depth.load(Ordering::Acquire) > 0
    }

    pub(super) fn notify_members_synced(&self) {
        if let Some(requests) = &self.requests {
            let _ = requests.send(ProjectionControl::MembersSynced);
        }
    }

    pub(super) async fn wait(&self) -> Result<()> {
        let Some(requests) = &self.requests else {
            return Ok(());
        };
        let (acknowledge, acknowledged) = oneshot::channel();
        requests
            .send(ProjectionControl::Barrier(acknowledge))
            .map_err(|_| {
                crate::error::CoreError::msg("Timeline projection driver is unavailable")
            })?;
        acknowledged.await.map_err(|_| {
            crate::error::CoreError::msg("Timeline projection driver stopped before completion")
        })
    }
}

/// Cloneable data used by foreground timeline operations.
pub(super) struct TimelineSessionHandle {
    pub(super) timeline: Arc<matrix_sdk_ui::timeline::Timeline>,
    pub(super) room: MatrixRoom,
    pub(super) generation: TimelineGeneration,
    pub(super) timeline_item_id_scope: String,
    pub(super) projection_barrier: TimelineProjectionBarrier,
    pub(super) retirement: CancellationToken,
    pub(super) is_live: bool,
    pub(super) subscribed_item_count: Arc<AtomicUsize>,
    pub(super) receipt_profiles: Arc<Mutex<ReceiptProfileCache>>,
}

/// Owns the SDK timeline and its exact live-stream driver.
pub(super) struct TimelineSession {
    timeline: Arc<matrix_sdk_ui::timeline::Timeline>,
    room: MatrixRoom,
    generation: TimelineGeneration,
    timeline_item_id_scope: String,
    projection_barrier: TimelineProjectionBarrier,
    retirement: CancellationToken,
    is_live: bool,
    subscribed_item_count: Arc<AtomicUsize>,
    receipt_profiles: Arc<Mutex<ReceiptProfileCache>>,
    pub(super) read_progress: Arc<ScopedReadProgress>,
    live_task: TimelineLiveTask,
}

impl TimelineSession {
    #[cfg(test)]
    pub(super) fn prepared(
        timeline: Arc<matrix_sdk_ui::timeline::Timeline>,
        room: MatrixRoom,
        generation: TimelineGeneration,
        timeline_item_id_scope: String,
    ) -> Self {
        Self::prepared_with_projection_barrier(
            timeline,
            room,
            generation,
            timeline_item_id_scope,
            TimelineProjectionBarrier::disabled(),
            CancellationToken::new(),
            false,
            Arc::new(AtomicUsize::new(0)),
            Arc::new(Mutex::new(ReceiptProfileCache::default())),
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "TimelineSession owns the exact per-generation runtime handles together"
    )]
    pub(super) fn prepared_with_projection_barrier(
        timeline: Arc<matrix_sdk_ui::timeline::Timeline>,
        room: MatrixRoom,
        generation: TimelineGeneration,
        timeline_item_id_scope: String,
        projection_barrier: TimelineProjectionBarrier,
        retirement: CancellationToken,
        is_live: bool,
        subscribed_item_count: Arc<AtomicUsize>,
        receipt_profiles: Arc<Mutex<ReceiptProfileCache>>,
    ) -> Self {
        Self {
            timeline,
            room,
            generation,
            timeline_item_id_scope,
            projection_barrier,
            read_progress: Arc::new(ScopedReadProgress::new(retirement.clone())),
            retirement,
            is_live,
            subscribed_item_count,
            receipt_profiles,
            live_task: TimelineLiveTask::default(),
        }
    }

    pub(super) fn handle(&self) -> TimelineSessionHandle {
        TimelineSessionHandle {
            timeline: self.timeline.clone(),
            room: self.room.clone(),
            generation: self.generation,
            timeline_item_id_scope: self.timeline_item_id_scope.clone(),
            projection_barrier: self.projection_barrier.clone(),
            retirement: self.retirement.clone(),
            is_live: self.is_live,
            subscribed_item_count: self.subscribed_item_count.clone(),
            receipt_profiles: self.receipt_profiles.clone(),
        }
    }

    pub(super) fn warm_park_candidate(
        &self,
    ) -> Option<(Arc<matrix_sdk_ui::timeline::Timeline>, MatrixRoom)> {
        (self.is_live && self.room.state() == matrix_sdk::RoomState::Joined)
            .then(|| (self.timeline.clone(), self.room.clone()))
    }

    pub(super) fn attach_live_task(&mut self, task: JoinHandle<()>) -> AbortHandle {
        self.live_task.attach(task)
    }

    pub(super) fn attach_fetch_members_task(&mut self, task: JoinHandle<()>) {
        self.live_task.attach_companion(task);
    }

    pub(super) fn begin_retirement(mut self) -> TimelineRetirement {
        self.live_task.begin_retirement()
    }
}

pub(super) fn projection_updates<S, T>(
    updates: S,
    requests: ProjectionBarrierRequests,
) -> impl Stream<Item = ProjectionDriverEvent<T>>
where
    S: Stream<Item = T>,
{
    futures_util::stream::unfold(
        (Box::pin(updates), requests, true),
        |(mut updates, mut requests, mut open)| async move {
            loop {
                tokio::select! {
                    biased;
                    update = updates.next() => {
                        return update.map(|update| {
                            (ProjectionDriverEvent::Update(update), (updates, requests, open))
                        });
                    }
                    request = requests.recv(), if open => match request {
                        Some(ProjectionControl::Flush) => {
                            return Some((ProjectionDriverEvent::Flush, (updates, requests, open)));
                        }
                        Some(ProjectionControl::MembersSynced) => {
                            return Some((
                                ProjectionDriverEvent::MembersSynced,
                                (updates, requests, open),
                            ));
                        }
                        Some(ProjectionControl::Barrier(acknowledge)) => {
                            return Some((
                                ProjectionDriverEvent::Barrier(acknowledge),
                                (updates, requests, open),
                            ));
                        }
                        None => open = false,
                    }
                }
            }
        },
    )
}

#[derive(Default)]
struct TimelineLiveTask {
    task: Option<OwnedLiveTask>,
    companion_task: Option<OwnedLiveTask>,
}

struct OwnedLiveTask {
    task: JoinHandle<()>,
    runtime: Handle,
}

impl TimelineLiveTask {
    fn attach(&mut self, task: JoinHandle<()>) -> AbortHandle {
        assert!(
            self.task.is_none(),
            "timeline live task may only be attached once"
        );
        let abort = task.abort_handle();
        self.task = Some(OwnedLiveTask {
            task,
            runtime: Handle::current(),
        });
        abort
    }

    fn attach_companion(&mut self, task: JoinHandle<()>) {
        assert!(
            self.companion_task.is_none(),
            "timeline companion task may only be attached once"
        );
        self.companion_task = Some(OwnedLiveTask {
            task,
            runtime: Handle::current(),
        });
    }

    fn begin_retirement(&mut self) -> TimelineRetirement {
        let mut owned_tasks = Vec::new();
        if let Some(live_task) = self.task.take() {
            live_task.task.abort();
            owned_tasks.push(("live", live_task));
        }
        if let Some(companion_task) = self.companion_task.take() {
            companion_task.task.abort();
            owned_tasks.push(("fetch_members", companion_task));
        }
        TimelineRetirement::start(owned_tasks)
    }
}

impl Drop for TimelineLiveTask {
    fn drop(&mut self) {
        if let Some(owned_task) = self.task.take() {
            owned_task.task.abort();
        }
        if let Some(companion_task) = self.companion_task.take() {
            companion_task.task.abort();
        }
    }
}

/// Cancellation-safe observation of a task retirement already in progress.
#[derive(Clone)]
pub(super) struct TimelineRetirement {
    completed: watch::Receiver<bool>,
}

impl TimelineRetirement {
    fn start(owned_tasks: Vec<(&'static str, OwnedLiveTask)>) -> Self {
        let (completed_sender, completed) = watch::channel(owned_tasks.is_empty());
        if let Some((_, first)) = owned_tasks.first() {
            let runtime = first.runtime.clone();
            runtime.spawn(async move {
                for (label, OwnedLiveTask { task, .. }) in owned_tasks {
                    if let Err(error) = task.await
                        && !error.is_cancelled()
                    {
                        tracing::warn!("Timeline {label} task failed during retirement: {error}");
                    }
                }
                completed_sender.send_replace(true);
            });
        }
        Self { completed }
    }

    pub(super) async fn wait(&self) {
        let mut completed = self.completed.clone();
        while !*completed.borrow() {
            if completed.changed().await.is_err() {
                tracing::warn!("Timeline retirement coordinator stopped unexpectedly");
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::pending,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use futures_util::{StreamExt as _, stream};
    use tokio::sync::oneshot;

    use super::{
        ProjectionControl, ProjectionDriverEvent, TimelineLiveTask, TimelineProjectionBarrier,
        projection_updates,
    };

    struct DropNotice(Option<oneshot::Sender<()>>);

    impl Drop for DropNotice {
        fn drop(&mut self) {
            if let Some(notice) = self.0.take() {
                let _ = notice.send(());
            }
        }
    }

    #[tokio::test]
    async fn projection_barrier_acknowledges_after_ready_updates() {
        let (barrier, barrier_requests) = TimelineProjectionBarrier::new();
        let (acknowledge, acknowledged) = oneshot::channel();
        barrier
            .requests
            .as_ref()
            .expect("active projection barrier")
            .send(ProjectionControl::Barrier(acknowledge))
            .expect("queue projection barrier");

        let applied = Arc::new(AtomicUsize::new(0));
        let task_applied = applied.clone();
        let updates = stream::iter([3]).chain(stream::pending());
        let driver = tokio::spawn(projection_updates(updates, barrier_requests).for_each(
            move |event| {
                match event {
                    ProjectionDriverEvent::Update(count) => {
                        task_applied.fetch_add(count, Ordering::SeqCst);
                    }
                    ProjectionDriverEvent::Flush | ProjectionDriverEvent::MembersSynced => {}
                    ProjectionDriverEvent::Barrier(ack) => {
                        let _ = ack.send(());
                    }
                }
                std::future::ready(())
            },
        ));

        acknowledged.await.expect("projection barrier acknowledged");
        assert_eq!(applied.load(Ordering::SeqCst), 3);

        driver.abort();
    }

    #[tokio::test]
    async fn projection_batch_guard_tracks_nesting_and_flushes_on_last_drop() {
        let (barrier, mut barrier_requests) = TimelineProjectionBarrier::new();
        assert!(!barrier.is_batching());

        let outer = barrier.begin_batch();
        let inner = barrier.begin_batch();
        assert!(barrier.is_batching());

        drop(inner);
        assert!(barrier.is_batching());
        assert!(barrier_requests.try_recv().is_err());

        drop(outer);
        assert!(!barrier.is_batching());
        assert!(matches!(
            barrier_requests.try_recv(),
            Ok(ProjectionControl::Flush)
        ));
    }

    #[tokio::test]
    async fn retirement_aborts_and_joins_the_exact_task() {
        let (dropped_tx, dropped_rx) = oneshot::channel();
        let (started_tx, started_rx) = oneshot::channel();
        let mut owner = TimelineLiveTask::default();
        owner.attach(tokio::spawn(async move {
            let _drop_notice = DropNotice(Some(dropped_tx));
            started_tx.send(()).expect("signal task started");
            pending::<()>().await;
        }));
        started_rx.await.expect("live task started");

        let retirement = owner.begin_retirement();
        retirement.wait().await;
        dropped_rx.await.expect("live task future was dropped");
    }

    #[tokio::test]
    async fn canceled_waiter_does_not_detach_retirement() {
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let mut owner = TimelineLiveTask::default();
        owner.attach(tokio::task::spawn_blocking(move || {
            started_tx.send(()).expect("signal task started");
            release_rx.recv().expect("release blocking task");
        }));
        started_rx.recv().expect("blocking task started");

        let retirement = owner.begin_retirement();
        let (waiting_tx, waiting_rx) = oneshot::channel();
        let first_waiter = tokio::spawn({
            let retirement = retirement.clone();
            async move {
                waiting_tx.send(()).expect("signal waiter started");
                retirement.wait().await;
            }
        });
        waiting_rx.await.expect("first waiter started");
        first_waiter.abort();

        let retry = retirement.wait();
        tokio::pin!(retry);
        assert!(futures_util::poll!(&mut retry).is_pending());

        release_tx.send(()).expect("release blocking task");
        retry.await;
    }

    #[tokio::test]
    async fn drop_is_an_abort_fallback() {
        let (dropped_tx, dropped_rx) = oneshot::channel();
        let (started_tx, started_rx) = oneshot::channel();
        let mut owner = TimelineLiveTask::default();
        owner.attach(tokio::spawn(async move {
            let _drop_notice = DropNotice(Some(dropped_tx));
            started_tx.send(()).expect("signal task started");
            pending::<()>().await;
        }));
        started_rx.await.expect("live task started");

        drop(owner);
        dropped_rx.await.expect("dropping owner aborted live task");
    }

    #[test]
    fn retirement_uses_the_tasks_runtime_outside_an_entered_context() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build runtime");
        let (mut owner, dropped_rx) = runtime.block_on(async {
            let (dropped_tx, dropped_rx) = oneshot::channel();
            let (started_tx, started_rx) = oneshot::channel();
            let mut owner = TimelineLiveTask::default();
            owner.attach(tokio::spawn(async move {
                let _drop_notice = DropNotice(Some(dropped_tx));
                started_tx.send(()).expect("signal task started");
                pending::<()>().await;
            }));
            started_rx.await.expect("live task started");
            (owner, dropped_rx)
        });

        let retirement = owner.begin_retirement();
        runtime.block_on(async {
            retirement.wait().await;
            dropped_rx.await.expect("task was joined");
        });
    }

    #[tokio::test]
    async fn retirement_aborts_and_joins_both_live_and_companion_tasks() {
        let (live_started_tx, live_started_rx) = oneshot::channel();
        let (live_dropped_tx, live_dropped_rx) = oneshot::channel();
        let (companion_started_tx, companion_started_rx) = std::sync::mpsc::channel();
        let (companion_release_tx, companion_release_rx) = std::sync::mpsc::channel();

        let mut owner = TimelineLiveTask::default();
        owner.attach(tokio::spawn(async move {
            let _drop_notice = DropNotice(Some(live_dropped_tx));
            live_started_tx.send(()).expect("signal live task started");
            pending::<()>().await;
        }));
        owner.attach_companion(tokio::task::spawn_blocking(move || {
            companion_started_tx
                .send(())
                .expect("signal companion task started");
            companion_release_rx
                .recv()
                .expect("release blocking companion task");
        }));

        live_started_rx.await.expect("live task started");
        companion_started_rx
            .recv()
            .expect("companion blocking task started");

        let retirement = owner.begin_retirement();
        let wait = retirement.wait();
        tokio::pin!(wait);
        // Live task is aborted, but retirement must wait until the companion
        // task also finishes joining.
        assert!(futures_util::poll!(&mut wait).is_pending());

        companion_release_tx
            .send(())
            .expect("release blocking companion task");
        wait.await;
        live_dropped_rx.await.expect("live task future was dropped");
    }

    #[tokio::test]
    async fn drop_aborts_both_live_and_companion_tasks() {
        let (live_started_tx, live_started_rx) = oneshot::channel();
        let (live_dropped_tx, live_dropped_rx) = oneshot::channel();
        let (companion_started_tx, companion_started_rx) = oneshot::channel();
        let (companion_dropped_tx, companion_dropped_rx) = oneshot::channel();

        let mut owner = TimelineLiveTask::default();
        owner.attach(tokio::spawn(async move {
            let _drop_notice = DropNotice(Some(live_dropped_tx));
            live_started_tx.send(()).expect("signal live task started");
            pending::<()>().await;
        }));
        owner.attach_companion(tokio::spawn(async move {
            let _drop_notice = DropNotice(Some(companion_dropped_tx));
            companion_started_tx
                .send(())
                .expect("signal companion task started");
            pending::<()>().await;
        }));

        live_started_rx.await.expect("live task started");
        companion_started_rx.await.expect("companion task started");

        drop(owner);
        live_dropped_rx
            .await
            .expect("dropping owner aborted live task");
        companion_dropped_rx
            .await
            .expect("dropping owner aborted companion task");
    }

    #[tokio::test]
    async fn projection_updates_delivers_members_synced_signal() {
        let (barrier, barrier_requests) = TimelineProjectionBarrier::new();
        barrier.notify_members_synced();

        let mut events = Box::pin(projection_updates(
            stream::pending::<()>(),
            barrier_requests,
        ));
        assert!(matches!(
            events.next().await,
            Some(ProjectionDriverEvent::MembersSynced)
        ));
    }
}
