use std::{sync::Arc, time::Duration};

use tokio::{
    runtime::Handle,
    sync::{Mutex as AsyncMutex, watch},
    task::JoinHandle,
};

use crate::error::{CoreError, Result, SearchRebuildError};

#[derive(Debug)]
pub(super) struct SearchRebuildCancellation {
    cancelled: watch::Sender<bool>,
}

impl SearchRebuildCancellation {
    pub(super) fn new() -> Self {
        let (cancelled, _) = watch::channel(false);
        Self { cancelled }
    }

    pub(super) fn cancel(&self) {
        self.cancelled.send_if_modified(|cancelled| {
            if *cancelled {
                return false;
            }
            *cancelled = true;
            true
        });
    }

    pub(super) fn is_cancelled(&self) -> bool {
        *self.cancelled.borrow()
    }

    pub(super) async fn cancelled(&self) {
        let mut cancelled = self.cancelled.subscribe();
        while !*cancelled.borrow_and_update() {
            cancelled
                .changed()
                .await
                .expect("search rebuild cancellation sender is retained by its owner");
        }
    }
}

#[derive(Clone, Debug)]
pub(super) enum SearchRebuildTaskOutcome {
    Completed,
    Cancelled,
    Failed,
    Panicked,
    DriverFailed(Arc<str>),
}

impl SearchRebuildTaskOutcome {
    fn cancellation_result(&self) -> Result<()> {
        match self {
            Self::DriverFailed(message) => Err(SearchRebuildError::DriverFailed {
                message: message.clone(),
            }
            .into()),
            Self::Completed | Self::Cancelled | Self::Failed | Self::Panicked => Ok(()),
        }
    }
}

pub(super) struct SearchRebuildCompletion {
    outcome: watch::Sender<Option<SearchRebuildTaskOutcome>>,
}

impl SearchRebuildCompletion {
    pub(super) fn pending() -> Arc<Self> {
        let (outcome, _) = watch::channel(None);
        Arc::new(Self { outcome })
    }

    pub(super) fn outcome(&self) -> Option<SearchRebuildTaskOutcome> {
        self.outcome.borrow().clone()
    }

    pub(super) fn complete(&self, next: SearchRebuildTaskOutcome) -> SearchRebuildTaskOutcome {
        self.outcome.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(next.clone());
            true
        });
        self.outcome()
            .expect("search rebuild completion must contain an outcome")
    }
}

struct SearchRebuildJoinState {
    cancellation: Arc<SearchRebuildCancellation>,
    completion: Arc<SearchRebuildCompletion>,
    runtime: Handle,
    task: Option<JoinHandle<()>>,
}

impl Drop for SearchRebuildJoinState {
    fn drop(&mut self) {
        self.cancellation.cancel();
        let Some(task) = self.task.take() else {
            return;
        };
        let completion = self.completion.clone();
        self.runtime.spawn(async move {
            reconcile_driver_outcome(&completion, task.await);
        });
    }
}

#[derive(Clone)]
pub(super) struct SearchRebuildTask {
    cancellation: Arc<SearchRebuildCancellation>,
    completion: Arc<SearchRebuildCompletion>,
    driver: Arc<AsyncMutex<SearchRebuildJoinState>>,
}

impl SearchRebuildTask {
    pub(super) fn new(
        cancellation: Arc<SearchRebuildCancellation>,
        completion: Arc<SearchRebuildCompletion>,
        task: JoinHandle<()>,
    ) -> Self {
        Self {
            cancellation: cancellation.clone(),
            completion: completion.clone(),
            driver: Arc::new(AsyncMutex::new(SearchRebuildJoinState {
                cancellation,
                completion,
                runtime: Handle::current(),
                task: Some(task),
            })),
        }
    }

    pub(super) fn cancel(&self) {
        self.cancellation.cancel();
    }

    pub(super) fn cancellation(&self) -> &Arc<SearchRebuildCancellation> {
        &self.cancellation
    }

    pub(super) async fn wait_for_shutdown(
        &self,
        client_id: &str,
        job_id: &str,
        timeout: Duration,
        signal_cancellation: bool,
    ) -> Result<()> {
        if signal_cancellation {
            self.cancel();
        }
        match tokio::time::timeout(timeout, self.join_driver()).await {
            Ok(result) => result,
            Err(_) => {
                tracing::warn!(
                    client_id = %client_id,
                    job_id = %job_id,
                    timeout_ms = timeout.as_millis(),
                    "Search index rebuild did not stop cleanly; retaining it until quiescent"
                );
                Err(shutdown_timeout_error(timeout))
            }
        }
    }

    async fn join_driver(&self) -> Result<()> {
        let mut driver = self.driver.lock().await;
        let join_result = match driver.task.as_mut() {
            Some(task) => (&mut *task).await,
            None => {
                return self
                    .completion
                    .outcome()
                    .unwrap_or_else(|| self.completion.complete(driver_stopped_without_outcome()))
                    .cancellation_result();
            }
        };
        let outcome = reconcile_driver_outcome(&self.completion, join_result);
        driver.task = None;
        outcome.cancellation_result()
    }
}

fn reconcile_driver_outcome(
    completion: &SearchRebuildCompletion,
    join_result: std::result::Result<(), tokio::task::JoinError>,
) -> SearchRebuildTaskOutcome {
    if let Some(outcome) = completion.outcome() {
        return outcome;
    }
    let outcome = match join_result {
        Ok(()) => driver_stopped_without_outcome(),
        Err(error) => SearchRebuildTaskOutcome::DriverFailed(Arc::from(format!(
            "Search index rebuild driver failed: {error}"
        ))),
    };
    completion.complete(outcome)
}

fn driver_stopped_without_outcome() -> SearchRebuildTaskOutcome {
    SearchRebuildTaskOutcome::DriverFailed(Arc::from(
        "Search index rebuild stopped without reporting completion",
    ))
}

fn shutdown_timeout_error(timeout: Duration) -> CoreError {
    SearchRebuildError::ShutdownTimeout {
        timeout_ms: timeout.as_millis(),
    }
    .into()
}
