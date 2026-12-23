use std::{sync::Arc, time::Instant};

use matrix_sdk::Client as MatrixClient;
use tokio::task::{JoinError, JoinHandle};

use super::{
    owner::{SearchRebuildCancellation, SearchRebuildCompletion, SearchRebuildTaskOutcome},
    sequencer::SearchRebuildTurn,
    worker::SearchRebuildWorker,
};
use crate::{
    error::{CoreError, Result},
    search::tasks::crawler::SearchCrawlerRebuildReservation,
};

pub(super) struct SearchRebuildInput {
    pub(super) matrix_client: MatrixClient,
    pub(super) client_id: String,
    pub(super) clear_all: bool,
    pub(super) room_ids: Vec<String>,
    pub(super) execution: SearchRebuildExecution,
}

pub(super) enum SearchRebuildExecution {
    Normal,
    OlderHistory,
    #[cfg(test)]
    Panic,
}

impl SearchRebuildExecution {
    pub(super) fn enter(self) {
        match self {
            Self::Normal | Self::OlderHistory => {}
            #[cfg(test)]
            Self::Panic => panic!("injected search rebuild panic"),
        }
    }
}

impl SearchRebuildWorker {
    pub(super) async fn run_driver(
        self,
        job_id: String,
        mut turn: SearchRebuildTurn,
        crawler_reservation: SearchCrawlerRebuildReservation,
        input: SearchRebuildInput,
        cancellation: Arc<SearchRebuildCancellation>,
        completion: Arc<SearchRebuildCompletion>,
    ) {
        let started = Instant::now();
        let client_id = input.client_id.clone();
        let (outcome, owns_client_status) = tokio::select! {
            biased;
            () = cancellation.cancelled() => (SearchRebuildRunOutcome::Cancelled, false),
            () = turn.wait() => {
                (
                    self.run_after_turn(
                        &job_id,
                        &client_id,
                        crawler_reservation.wait_for_retirement(),
                        input,
                        cancellation.clone(),
                    )
                    .await,
                    true,
                )
            }
        };

        self.finalize(&client_id, &job_id, started, &outcome, owns_client_status)
            .await;
        drop(crawler_reservation);
        drop(turn);
        completion.complete(outcome.task_outcome());
    }

    async fn run_after_turn(
        &self,
        job_id: &str,
        client_id: &str,
        crawler_retirement: impl Future<Output = Result<()>>,
        input: SearchRebuildInput,
        cancellation: Arc<SearchRebuildCancellation>,
    ) -> SearchRebuildRunOutcome {
        let retirement = tokio::select! {
            biased;
            () = cancellation.cancelled() => return SearchRebuildRunOutcome::Cancelled,
            result = crawler_retirement => result,
        };
        if let Err(error) = retirement {
            return SearchRebuildRunOutcome::Failed {
                error,
                stage: SearchRebuildFailureStage::CrawlerRetirement,
            };
        }
        if !self.try_start_job(job_id) {
            return SearchRebuildRunOutcome::Cancelled;
        }

        tracing::info!(
            client_id = %client_id,
            job_id = %job_id,
            "Search index rebuild started"
        );
        let worker = self.clone();
        let work_job_id = job_id.to_owned();
        let work_cancellation = cancellation.clone();
        let work = SearchRebuildWorkTask::spawn(async move {
            worker.run_job(&work_job_id, input, work_cancellation).await
        });
        let result = work.join().await;
        if cancellation.is_cancelled() {
            return SearchRebuildRunOutcome::Cancelled;
        }
        match result {
            Ok(()) => SearchRebuildRunOutcome::Completed,
            Err(SearchRebuildWorkError::Failed(error)) => SearchRebuildRunOutcome::Failed {
                error,
                stage: SearchRebuildFailureStage::Indexing,
            },
            Err(SearchRebuildWorkError::Panicked(message)) => {
                SearchRebuildRunOutcome::Panicked(message)
            }
            Err(SearchRebuildWorkError::DriverFailed(message)) => {
                SearchRebuildRunOutcome::DriverFailed(message)
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SearchRebuildFailureStage {
    CrawlerRetirement,
    Indexing,
}

impl SearchRebuildFailureStage {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::CrawlerRetirement => "crawler_retirement",
            Self::Indexing => "indexing",
        }
    }
}

pub(super) enum SearchRebuildRunOutcome {
    Completed,
    Cancelled,
    Failed {
        error: CoreError,
        stage: SearchRebuildFailureStage,
    },
    Panicked(Arc<str>),
    DriverFailed(Arc<str>),
}

impl SearchRebuildRunOutcome {
    pub(super) fn job_state(&self) -> crate::search::SearchIndexJobState {
        use crate::search::SearchIndexJobState;

        match self {
            Self::Completed => SearchIndexJobState::Completed,
            Self::Cancelled => SearchIndexJobState::Cancelled,
            Self::Failed { .. } | Self::Panicked(_) | Self::DriverFailed(_) => {
                SearchIndexJobState::Failed
            }
        }
    }

    fn task_outcome(&self) -> SearchRebuildTaskOutcome {
        match self {
            Self::Completed => SearchRebuildTaskOutcome::Completed,
            Self::Cancelled => SearchRebuildTaskOutcome::Cancelled,
            Self::Failed { .. } => SearchRebuildTaskOutcome::Failed,
            Self::Panicked(_) => SearchRebuildTaskOutcome::Panicked,
            Self::DriverFailed(message) => SearchRebuildTaskOutcome::DriverFailed(message.clone()),
        }
    }
}

struct SearchRebuildWorkTask {
    task: JoinHandle<Result<()>>,
}

impl SearchRebuildWorkTask {
    fn spawn(future: impl Future<Output = Result<()>> + Send + 'static) -> Self {
        Self {
            task: tokio::spawn(future),
        }
    }

    async fn join(mut self) -> std::result::Result<(), SearchRebuildWorkError> {
        match (&mut self.task).await {
            Ok(result) => result.map_err(SearchRebuildWorkError::Failed),
            Err(error) if error.is_panic() => {
                Err(SearchRebuildWorkError::Panicked(join_error_message(error)))
            }
            Err(error) => Err(SearchRebuildWorkError::DriverFailed(Arc::from(
                error.to_string(),
            ))),
        }
    }
}

impl Drop for SearchRebuildWorkTask {
    fn drop(&mut self) {
        if !self.task.is_finished() {
            self.task.abort();
        }
    }
}

enum SearchRebuildWorkError {
    Failed(CoreError),
    Panicked(Arc<str>),
    DriverFailed(Arc<str>),
}

fn join_error_message(error: JoinError) -> Arc<str> {
    Arc::from(error.to_string())
}
