use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
    time::Duration,
};

use parking_lot::Mutex;
use tokio::{sync::watch, task::JoinHandle};

use crate::{
    error::{Result, SearchCrawlerError},
    search::join_error,
};

pub(in crate::search) struct SearchCrawlerTask {
    cancellation: Arc<SearchCrawlerCancellation>,
    queue: Arc<SearchCrawlerQueue>,
    task: JoinHandle<()>,
}

impl SearchCrawlerTask {
    pub(in crate::search) fn new(
        cancellation: Arc<SearchCrawlerCancellation>,
        queue: Arc<SearchCrawlerQueue>,
        task: JoinHandle<()>,
    ) -> Self {
        Self {
            cancellation,
            queue,
            task,
        }
    }

    pub(in crate::search) fn cancellation(&self) -> &Arc<SearchCrawlerCancellation> {
        &self.cancellation
    }

    pub(in crate::search) fn cancel(&self) {
        self.cancellation.cancel();
    }

    pub(in crate::search) fn enqueue(&self, room_ids: impl IntoIterator<Item = String>) {
        self.queue.enqueue_back(room_ids);
    }

    pub(in crate::search) fn queued_room_count(&self) -> usize {
        self.queue.len()
    }

    pub(in crate::search) fn is_finished(&self) -> bool {
        self.task.is_finished()
    }

    pub(in crate::search) async fn shutdown(
        mut self,
        client_id: &str,
        timeout: Duration,
    ) -> Result<()> {
        self.cancellation.cancel();

        tokio::select! {
            biased;
            result = &mut self.task => result.map_err(join_error),
            () = tokio::time::sleep(timeout) => {
                tracing::warn!(
                    client_id = %client_id,
                    timeout_ms = timeout.as_millis(),
                    "Search crawler task did not stop cleanly; aborting"
                );
                self.task.abort();
                if let Err(error) = (&mut self.task).await
                    && !error.is_cancelled()
                {
                    tracing::warn!(
                        error = %error,
                        "Search crawler failed while aborting after shutdown timeout"
                    );
                }
                Err(SearchCrawlerError::ShutdownTimeout {
                    timeout_ms: timeout.as_millis(),
                }
                .into())
            }
        }
    }
}

impl Drop for SearchCrawlerTask {
    fn drop(&mut self) {
        self.cancellation.cancel();
        if !self.task.is_finished() {
            self.task.abort();
        }
    }
}

pub(in crate::search) struct SearchCrawlerCancellation {
    cancelled: watch::Sender<bool>,
}

impl SearchCrawlerCancellation {
    pub(in crate::search) fn new() -> Self {
        let (cancelled, _) = watch::channel(false);
        Self { cancelled }
    }

    pub(in crate::search) fn cancel(&self) {
        self.cancelled.send_replace(true);
    }

    pub(in crate::search) fn is_cancelled(&self) -> bool {
        *self.cancelled.borrow()
    }

    pub(in crate::search) async fn cancelled(&self) {
        let mut cancelled = self.cancelled.subscribe();
        while !*cancelled.borrow_and_update() {
            if cancelled.changed().await.is_err() {
                return;
            }
        }
    }
}

#[derive(Default)]
pub(in crate::search) struct SearchCrawlerQueue {
    inner: Mutex<SearchCrawlerQueueInner>,
}

#[derive(Default)]
struct SearchCrawlerQueueInner {
    rooms: VecDeque<String>,
    queued: HashSet<String>,
}

impl SearchCrawlerQueue {
    pub(in crate::search) fn enqueue_back(&self, room_ids: impl IntoIterator<Item = String>) {
        let mut inner = self.inner.lock();
        for room_id in room_ids {
            if inner.queued.insert(room_id.clone()) {
                inner.rooms.push_back(room_id);
            }
        }
    }

    pub(in crate::search) fn pop_front(&self) -> Option<String> {
        let mut inner = self.inner.lock();
        let room_id = inner.rooms.pop_front()?;
        inner.queued.remove(&room_id);
        Some(room_id)
    }

    pub(in crate::search) fn len(&self) -> usize {
        self.inner.lock().rooms.len()
    }
}
