use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};

use matrix_sdk::Client as MatrixClient;
use tokio::sync::oneshot;

use super::{
    CRAWLER_IDLE_DELAY, PendingSearchCrawlerStart, SearchCrawlerBlock, SearchCrawlerCancellation,
    SearchCrawlerEntries, SearchCrawlerEntry, SearchCrawlerQueue, SearchCrawlerRetirement,
    SearchCrawlerRetirementOutcome, SearchCrawlerTask,
};
use crate::{
    error::{CoreError, Result},
    search::{
        RoomCrawlPage, SearchIndexService, core_error_class, core_error_code, core_error_kind,
        core_error_summary, history::HistoryCrawler, repository::SearchRepository,
        request_budget::SearchRequestBudget,
    },
};

#[derive(Clone)]
pub(super) struct SearchCrawlerWorker {
    repository: SearchRepository,
    crawlers: Weak<SearchCrawlerEntries>,
    requests: SearchRequestBudget,
}

impl SearchIndexService {
    pub(super) fn crawler_worker(&self) -> SearchCrawlerWorker {
        SearchCrawlerWorker {
            repository: self.repository.clone(),
            crawlers: self.crawlers.downgrade(),
            requests: self.requests.clone(),
        }
    }
}

impl SearchCrawlerWorker {
    pub(super) fn release_search_crawler_rebuild(&self, client_id: &str, job_id: &str) {
        let Some(entries) = self.crawlers.upgrade() else {
            return;
        };
        let mut entries = entries.write();
        let Some(entry) = entries.remove(client_id) else {
            return;
        };
        let SearchCrawlerEntry::Blocked(mut block) = entry else {
            entries.insert(client_id.to_owned(), entry);
            return;
        };
        block.active_rebuild_jobs.remove(job_id);
        let crawler_start =
            self.restore_crawler_entry_if_ready(&mut entries, client_id.to_owned(), block);
        drop(entries);
        if let Some(start) = crawler_start {
            let _ = start.send(());
        }
    }

    pub(super) fn complete_crawler_retirement(
        &self,
        client_id: &str,
        retirement: &Arc<SearchCrawlerRetirement>,
        outcome: &SearchCrawlerRetirementOutcome,
    ) {
        let Some(entries) = self.crawlers.upgrade() else {
            return;
        };
        let mut entries = entries.write();
        let Some(entry) = entries.remove(client_id) else {
            return;
        };
        let SearchCrawlerEntry::Blocked(mut block) = entry else {
            entries.insert(client_id.to_owned(), entry);
            return;
        };
        if !block
            .retirement
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, retirement))
        {
            entries.insert(client_id.to_owned(), SearchCrawlerEntry::Blocked(block));
            return;
        }

        block.retirement_driver = None;
        match outcome {
            SearchCrawlerRetirementOutcome::Stopped => block.retirement = None,
            SearchCrawlerRetirementOutcome::Failed(_) => block.pending_start = None,
        }
        let crawler_start =
            self.restore_crawler_entry_if_ready(&mut entries, client_id.to_owned(), block);
        drop(entries);
        if let Some(start) = crawler_start {
            let _ = start.send(());
        }
    }

    pub(super) fn restore_crawler_entry_if_ready(
        &self,
        entries: &mut HashMap<String, SearchCrawlerEntry>,
        client_id: String,
        mut block: SearchCrawlerBlock,
    ) -> Option<oneshot::Sender<()>> {
        if block.retirement.is_some() || !block.active_rebuild_jobs.is_empty() {
            entries.insert(client_id, SearchCrawlerEntry::Blocked(block));
            return None;
        }
        let pending_start = block.pending_start.take()?;
        let (crawler, start) = self.prepare_search_crawler(client_id.clone(), pending_start);
        entries.insert(client_id, SearchCrawlerEntry::Running(crawler));
        Some(start)
    }

    pub(super) fn prepare_search_crawler(
        &self,
        client_id: String,
        pending_start: PendingSearchCrawlerStart,
    ) -> (SearchCrawlerTask, oneshot::Sender<()>) {
        let (matrix_client, queue) = pending_start.into_parts();
        let cancellation = Arc::new(SearchCrawlerCancellation::new());
        tracing::info!(
            client_id = %client_id,
            queued_room_count = queue.len(),
            "Search crawler started"
        );

        let worker = self.clone();
        let task_cancellation = cancellation.clone();
        let task_queue = queue.clone();
        let task_client_id = client_id;
        let (start_sender, start_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            if start_receiver.await.is_err() {
                return;
            }
            if let Err(error) = worker
                .run_background_crawler(
                    matrix_client,
                    task_client_id.clone(),
                    task_queue,
                    task_cancellation.clone(),
                )
                .await
            {
                tracing::warn!(
                    client_id = %task_client_id,
                    error_class = core_error_class(&error),
                    error_kind = core_error_kind(&error),
                    error_code = core_error_code(&error),
                    "Search crawler stopped with error"
                );
                if let Err(status_error) = worker
                    .record_error(&task_client_id, core_error_summary(&error))
                    .await
                {
                    tracing::warn!(
                        client_id = %task_client_id,
                        error_class = core_error_class(&status_error),
                        error_kind = core_error_kind(&status_error),
                        error_code = core_error_code(&status_error),
                        "Failed to record search crawler error"
                    );
                }
            }

            if worker.is_crawler_current(&task_client_id, &task_cancellation)
                && let Err(error) = worker.clear_current_room(&task_client_id).await
            {
                tracing::warn!(
                    client_id = %task_client_id,
                    error_class = core_error_class(&error),
                    error_kind = core_error_kind(&error),
                    error_code = core_error_code(&error),
                    "Failed to clear search crawler current room"
                );
            }
            tracing::info!(
                client_id = %task_client_id,
                "Search crawler stopped"
            );
        });
        (
            SearchCrawlerTask::new(cancellation, queue, task),
            start_sender,
        )
    }

    fn is_crawler_current(
        &self,
        client_id: &str,
        cancellation: &Arc<SearchCrawlerCancellation>,
    ) -> bool {
        self.crawlers.upgrade().is_some_and(|crawlers| {
            crawlers.read().get(client_id).is_some_and(|entry| {
                matches!(
                    entry,
                    SearchCrawlerEntry::Running(crawler)
                        if Arc::ptr_eq(crawler.cancellation(), cancellation)
                )
            })
        })
    }

    async fn run_background_crawler(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        queue: Arc<SearchCrawlerQueue>,
        cancellation: Arc<SearchCrawlerCancellation>,
    ) -> Result<()> {
        let mut idle = false;
        loop {
            if cancellation.is_cancelled() {
                tracing::info!(
                    client_id = %client_id,
                    "Search crawler observed cancellation"
                );
                return Ok(());
            }

            let Some(room_id) = queue.pop_front() else {
                if !idle {
                    self.clear_current_room(&client_id).await?;
                    idle = true;
                    tracing::debug!(
                        client_id = %client_id,
                        "Search crawler idle"
                    );
                }
                tokio::select! {
                    () = cancellation.cancelled() => {}
                    () = tokio::time::sleep(CRAWLER_IDLE_DELAY) => continue,
                }
                continue;
            };
            idle = false;

            self.set_current_room(&client_id, Some(room_id.clone()))
                .await?;
            match self
                .crawl_room_background_page(
                    &matrix_client,
                    &client_id,
                    &room_id,
                    cancellation.clone(),
                )
                .await
            {
                Ok(RoomCrawlPage::More) => {
                    queue.enqueue_back([room_id]);
                    tracing::debug!(
                        client_id = %client_id,
                        queued_room_count = queue.len(),
                        "Search crawler requeued room"
                    );
                }
                Ok(RoomCrawlPage::Complete) => {}
                Err(error) => {
                    tracing::warn!(
                        client_id = %client_id,
                        room_id = %room_id,
                        error_class = core_error_class(&error),
                        error_kind = core_error_kind(&error),
                        error_code = core_error_code(&error),
                        "Search crawler failed to index room page"
                    );
                    self.record_error(&client_id, core_error_summary(&error))
                        .await?;
                    if should_retry_crawl(&error) {
                        queue.enqueue_back([room_id]);
                    }
                }
            }
        }
    }

    async fn crawl_room_background_page(
        &self,
        matrix_client: &MatrixClient,
        client_id: &str,
        room_id: &str,
        cancellation: Arc<SearchCrawlerCancellation>,
    ) -> Result<RoomCrawlPage> {
        if cancellation.is_cancelled() {
            return Ok(RoomCrawlPage::Complete);
        }

        HistoryCrawler {
            repository: self.repository.clone(),
            requests: self.requests.clone(),
        }
        .crawl_page(
            matrix_client,
            client_id,
            room_id,
            false,
            cancellation.cancelled(),
        )
        .await
    }

    async fn set_current_room(&self, client_id: &str, room_id: Option<String>) -> Result<()> {
        self.repository.set_current_room(client_id, room_id).await
    }

    pub(super) async fn clear_current_room(&self, client_id: &str) -> Result<()> {
        self.repository.clear_current_room(client_id).await
    }

    async fn record_error(&self, client_id: &str, error: String) -> Result<()> {
        self.repository.record_error(client_id, error).await
    }
}

fn should_retry_crawl(error: &CoreError) -> bool {
    match error {
        CoreError::Network(_) | CoreError::MatrixRateLimited { .. } => true,
        CoreError::MatrixApi { kind, code, .. } => {
            kind == "M_LIMIT_EXCEEDED"
                || matches!(
                    code.as_deref().and_then(|code| code.parse::<u16>().ok()),
                    Some(408 | 429 | 500..=599)
                )
        }
        _ => false,
    }
}

#[cfg(test)]
mod retry_tests {
    use super::*;

    #[test]
    fn transient_failures_retry_but_permission_and_cursor_errors_do_not() {
        assert!(should_retry_crawl(&CoreError::Network("offline".into())));
        for code in ["408", "429", "500", "503"] {
            assert!(should_retry_crawl(&CoreError::MatrixApi {
                kind: "M_UNKNOWN".into(),
                code: Some(code.into()),
                msg: "temporary".into(),
            }));
        }
        for code in ["400", "401", "403", "404"] {
            assert!(!should_retry_crawl(&CoreError::MatrixApi {
                kind: "M_FORBIDDEN".into(),
                code: Some(code.into()),
                msg: "permanent".into(),
            }));
        }
    }
}
