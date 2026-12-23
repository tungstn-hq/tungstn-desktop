use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
};

use matrix_sdk::Client as MatrixClient;
use parking_lot::RwLock;
use tokio::{sync::watch, task::JoinHandle};

use crate::{
    error::{CoreError, Result, SearchCrawlerError},
    search::tasks::crawler::owner::{SearchCrawlerQueue, SearchCrawlerTask},
};

pub(in crate::search) type SearchCrawlerEntries = RwLock<HashMap<String, SearchCrawlerEntry>>;

#[derive(Clone)]
pub(in crate::search) struct SearchCrawlerRegistry {
    entries: Arc<SearchCrawlerEntries>,
}

impl SearchCrawlerRegistry {
    pub(in crate::search) fn new() -> Self {
        Self {
            entries: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub(in crate::search) fn owner(&self) -> &Arc<SearchCrawlerEntries> {
        &self.entries
    }

    pub(in crate::search) fn downgrade(&self) -> Weak<SearchCrawlerEntries> {
        Arc::downgrade(&self.entries)
    }

    pub(in crate::search) fn is_running(&self, client_id: &str) -> bool {
        matches!(
            self.entries.read().get(client_id),
            Some(SearchCrawlerEntry::Running(task)) if !task.is_finished()
        )
    }
}

pub(in crate::search) enum SearchCrawlerEntry {
    Running(SearchCrawlerTask),
    Blocked(SearchCrawlerBlock),
}

pub(in crate::search) struct SearchCrawlerBlock {
    pub(in crate::search) retirement: Option<Arc<SearchCrawlerRetirement>>,
    pub(in crate::search) retirement_driver: Option<SearchCrawlerRetirementDriver>,
    pub(in crate::search) active_rebuild_jobs: HashSet<String>,
    pub(in crate::search) pending_start: Option<PendingSearchCrawlerStart>,
}

impl SearchCrawlerBlock {
    pub(in crate::search) fn new(
        retirement: Option<Arc<SearchCrawlerRetirement>>,
        active_rebuild_jobs: impl IntoIterator<Item = String>,
    ) -> Self {
        Self {
            retirement,
            retirement_driver: None,
            active_rebuild_jobs: active_rebuild_jobs.into_iter().collect(),
            pending_start: None,
        }
    }
}

pub(in crate::search) struct SearchCrawlerRetirementDriver {
    task: JoinHandle<()>,
    finished: Arc<AtomicBool>,
}

impl SearchCrawlerRetirementDriver {
    pub(in crate::search) fn new(task: JoinHandle<()>, finished: Arc<AtomicBool>) -> Self {
        Self { task, finished }
    }
}

impl Drop for SearchCrawlerRetirementDriver {
    fn drop(&mut self) {
        if !self.finished.load(Ordering::Acquire) && !self.task.is_finished() {
            self.task.abort();
        }
    }
}

pub(in crate::search) struct PendingSearchCrawlerStart {
    matrix_client: MatrixClient,
    queue: Arc<SearchCrawlerQueue>,
}

impl PendingSearchCrawlerStart {
    pub(in crate::search) fn new(
        matrix_client: MatrixClient,
        room_ids: impl IntoIterator<Item = String>,
    ) -> Self {
        let queue = Arc::new(SearchCrawlerQueue::default());
        queue.enqueue_back(room_ids);
        Self {
            matrix_client,
            queue,
        }
    }

    pub(in crate::search) fn enqueue(&self, room_ids: impl IntoIterator<Item = String>) {
        self.queue.enqueue_back(room_ids);
    }

    pub(in crate::search) fn queued_room_count(&self) -> usize {
        self.queue.len()
    }

    pub(in crate::search) fn into_parts(self) -> (MatrixClient, Arc<SearchCrawlerQueue>) {
        (self.matrix_client, self.queue)
    }
}

pub(in crate::search) struct SearchCrawlerRetirement {
    outcome: watch::Receiver<Option<SearchCrawlerRetirementOutcome>>,
}

impl SearchCrawlerRetirement {
    pub(in crate::search) fn pending() -> (
        Arc<Self>,
        watch::Sender<Option<SearchCrawlerRetirementOutcome>>,
    ) {
        let (sender, outcome) = watch::channel(None);
        (Arc::new(Self { outcome }), sender)
    }

    pub(in crate::search) fn outcome(&self) -> Option<SearchCrawlerRetirementOutcome> {
        self.outcome.borrow().clone()
    }

    pub(in crate::search) fn blocking_error(&self) -> Option<CoreError> {
        match self.outcome() {
            Some(SearchCrawlerRetirementOutcome::Failed(error)) => Some(error.into()),
            Some(SearchCrawlerRetirementOutcome::Stopped) => None,
            None if self.outcome.has_changed().is_err() => {
                Some(SearchCrawlerError::RetirementMonitorStopped.into())
            }
            None => None,
        }
    }

    pub(in crate::search) async fn wait(&self) -> Result<()> {
        let mut outcome = self.outcome.clone();
        loop {
            if let Some(outcome) = outcome.borrow_and_update().clone() {
                return outcome.into_result();
            }
            if outcome.changed().await.is_err() {
                return Err(SearchCrawlerError::RetirementMonitorStopped.into());
            }
        }
    }
}

#[derive(Clone)]
pub(in crate::search) enum SearchCrawlerRetirementOutcome {
    Stopped,
    Failed(SearchCrawlerError),
}

impl SearchCrawlerRetirementOutcome {
    pub(in crate::search) fn from_error(error: CoreError) -> Self {
        match error {
            CoreError::SearchCrawler(error) => Self::Failed(error),
            error => Self::failed(error),
        }
    }

    pub(in crate::search) fn failed(error: impl std::fmt::Display) -> Self {
        Self::Failed(SearchCrawlerError::RetirementFailed {
            message: Arc::from(error.to_string()),
        })
    }

    fn into_result(self) -> Result<()> {
        match self {
            Self::Stopped => Ok(()),
            Self::Failed(error) => Err(error.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::SearchCrawlerRetirement;
    use crate::error::{CoreError, SearchCrawlerError};

    #[tokio::test]
    async fn closed_retirement_monitor_preserves_the_public_failure() {
        let (retirement, outcome_sender) = SearchCrawlerRetirement::pending();
        drop(outcome_sender);

        let blocking_error = retirement
            .blocking_error()
            .expect("closed monitor should fail blocking callers");
        assert!(matches!(
            &blocking_error,
            CoreError::SearchCrawler(SearchCrawlerError::RetirementMonitorStopped)
        ));
        assert_eq!(
            blocking_error.to_string(),
            "Search crawler retirement monitor stopped before reporting completion"
        );

        let async_error = retirement
            .wait()
            .await
            .expect_err("closed monitor should fail async callers");
        assert!(matches!(
            &async_error,
            CoreError::SearchCrawler(SearchCrawlerError::RetirementMonitorStopped)
        ));
        assert_eq!(
            async_error.to_string(),
            "Search crawler retirement monitor stopped before reporting completion"
        );
    }
}
