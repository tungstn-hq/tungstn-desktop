use std::{
    sync::{Arc, Weak},
    time::Instant,
};

use matrix_sdk::Client as MatrixClient;

use super::{
    driver::{
        SearchRebuildExecution, SearchRebuildFailureStage, SearchRebuildInput,
        SearchRebuildRunOutcome,
    },
    lifecycle::SearchRebuildEntries,
    owner::SearchRebuildCancellation,
};
use crate::{
    error::{CoreError, Result},
    search::{
        RoomCrawlPage, SearchIndexJobState, core_error_class, core_error_code, core_error_kind,
        core_error_summary, elapsed_ms, history::HistoryCrawler, repository::SearchRepository,
        request_budget::SearchRequestBudget,
    },
};

#[derive(Clone)]
pub(super) struct SearchRebuildWorker {
    repository: SearchRepository,
    rebuilds: Weak<SearchRebuildEntries>,
    requests: SearchRequestBudget,
}

impl SearchRebuildWorker {
    pub(super) fn new(
        repository: SearchRepository,
        rebuilds: Weak<SearchRebuildEntries>,
        requests: SearchRequestBudget,
    ) -> Self {
        Self {
            repository,
            rebuilds,
            requests,
        }
    }

    pub(super) async fn run_job(
        &self,
        job_id: &str,
        input: SearchRebuildInput,
        cancellation: Arc<SearchRebuildCancellation>,
    ) -> Result<()> {
        let include_older = matches!(input.execution, SearchRebuildExecution::OlderHistory);
        input.execution.enter();
        if input.clear_all {
            self.repository.clear_client_index(&input.client_id).await?;
        }
        if input.room_ids.is_empty() {
            return Ok(());
        }

        for room_id in input.room_ids {
            if cancellation.is_cancelled() {
                return Ok(());
            }
            self.repository
                .set_current_room(&input.client_id, Some(room_id.clone()))
                .await?;
            if !input.clear_all && !include_older {
                self.repository
                    .clear_room_index(&input.client_id, &room_id)
                    .await?;
            }
            let processed = self
                .rebuild_room_recent_history(
                    &input.matrix_client,
                    &input.client_id,
                    &room_id,
                    cancellation.clone(),
                    include_older,
                )
                .await?;
            if !processed {
                return Ok(());
            }
            self.record_processed_room(job_id);
        }

        Ok(())
    }

    async fn rebuild_room_recent_history(
        &self,
        matrix_client: &MatrixClient,
        client_id: &str,
        room_id: &str,
        cancellation: Arc<SearchRebuildCancellation>,
        include_older: bool,
    ) -> Result<bool> {
        let crawler = HistoryCrawler {
            repository: self.repository.clone(),
            requests: self.requests.clone(),
        };
        loop {
            if cancellation.is_cancelled() {
                return Ok(false);
            }
            let result = crawler
                .crawl_page(
                    matrix_client,
                    client_id,
                    room_id,
                    include_older,
                    cancellation.cancelled(),
                )
                .await?;
            if cancellation.is_cancelled() {
                return Ok(false);
            }
            if result == RoomCrawlPage::Complete {
                return Ok(true);
            }
        }
    }

    pub(super) async fn finalize(
        &self,
        client_id: &str,
        job_id: &str,
        started: Instant,
        outcome: &SearchRebuildRunOutcome,
        owns_client_status: bool,
    ) {
        let published = self.try_finish_job(job_id, outcome.job_state());
        self.report_outcome(client_id, job_id, started, outcome, published)
            .await;

        if !owns_client_status {
            return;
        }
        if let Err(error) = self.repository.clear_current_room(client_id).await {
            tracing::warn!(
                client_id = %client_id,
                job_id = %job_id,
                error_class = core_error_class(&error),
                error_kind = core_error_kind(&error),
                error_code = core_error_code(&error),
                "Failed to clear search job current room"
            );
        }
    }

    async fn report_outcome(
        &self,
        client_id: &str,
        job_id: &str,
        started: Instant,
        outcome: &SearchRebuildRunOutcome,
        published: bool,
    ) {
        match outcome {
            SearchRebuildRunOutcome::Completed => {
                report_completed(client_id, job_id, started, published);
            }
            SearchRebuildRunOutcome::Cancelled => {
                report_cancelled(client_id, job_id, started);
            }
            SearchRebuildRunOutcome::Failed { error, stage } => {
                self.report_failure(client_id, job_id, started, error, *stage, published)
                    .await;
            }
            SearchRebuildRunOutcome::Panicked(message) => {
                self.report_panic(client_id, job_id, started, message, published)
                    .await;
            }
            SearchRebuildRunOutcome::DriverFailed(message) => {
                self.report_driver_failure(client_id, job_id, started, message, published)
                    .await;
            }
        }
    }

    async fn report_failure(
        &self,
        client_id: &str,
        job_id: &str,
        started: Instant,
        error: &CoreError,
        stage: SearchRebuildFailureStage,
        published: bool,
    ) {
        if !published {
            return;
        }
        tracing::warn!(
            client_id = %client_id,
            job_id = %job_id,
            duration_ms = elapsed_ms(started),
            error_class = core_error_class(error),
            error_kind = core_error_kind(error),
            error_code = core_error_code(error),
            failure_stage = stage.label(),
            "Search index rebuild failed"
        );
        if stage == SearchRebuildFailureStage::Indexing {
            self.record_error(client_id, job_id, core_error_summary(error))
                .await;
        }
    }

    async fn report_panic(
        &self,
        client_id: &str,
        job_id: &str,
        started: Instant,
        message: &str,
        published: bool,
    ) {
        if !published {
            return;
        }
        tracing::error!(
            client_id = %client_id,
            job_id = %job_id,
            duration_ms = elapsed_ms(started),
            panic = %message,
            "Search index rebuild panicked"
        );
        self.record_error(
            client_id,
            job_id,
            format!("Search index rebuild panicked: {message}"),
        )
        .await;
    }

    async fn report_driver_failure(
        &self,
        client_id: &str,
        job_id: &str,
        started: Instant,
        message: &str,
        published: bool,
    ) {
        if !published {
            return;
        }
        tracing::error!(
            client_id = %client_id,
            job_id = %job_id,
            duration_ms = elapsed_ms(started),
            error = %message,
            "Search index rebuild work task failed"
        );
        self.record_error(client_id, job_id, message.to_owned())
            .await;
    }

    async fn record_error(&self, client_id: &str, job_id: &str, error: String) {
        if let Err(status_error) = self.repository.record_error(client_id, error).await {
            tracing::warn!(
                client_id = %client_id,
                job_id = %job_id,
                error_class = core_error_class(&status_error),
                error_kind = core_error_kind(&status_error),
                error_code = core_error_code(&status_error),
                "Failed to record search rebuild error"
            );
        }
    }

    pub(super) fn try_start_job(&self, job_id: &str) -> bool {
        self.rebuilds
            .upgrade()
            .and_then(|entries| entries.write().get_mut(job_id).map(|job| job.try_start()))
            .unwrap_or(false)
    }

    fn record_processed_room(&self, job_id: &str) {
        if let Some(entries) = self.rebuilds.upgrade()
            && let Some(job) = entries.write().get_mut(job_id)
        {
            job.record_processed_room();
        }
    }

    fn try_finish_job(&self, job_id: &str, state: SearchIndexJobState) -> bool {
        self.rebuilds
            .upgrade()
            .and_then(|entries| {
                entries
                    .write()
                    .get_mut(job_id)
                    .map(|job| job.try_finish(state))
            })
            .unwrap_or(false)
    }
}

fn report_completed(client_id: &str, job_id: &str, started: Instant, published: bool) {
    if published {
        tracing::info!(
            client_id = %client_id,
            job_id = %job_id,
            duration_ms = elapsed_ms(started),
            "Search index rebuild completed"
        );
    }
}

fn report_cancelled(client_id: &str, job_id: &str, started: Instant) {
    tracing::info!(
        client_id = %client_id,
        job_id = %job_id,
        duration_ms = elapsed_ms(started),
        "Search index rebuild cancelled"
    );
}
