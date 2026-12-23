use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use matrix_sdk::Client as MatrixClient;
use tokio::sync::oneshot;

use super::{
    CRAWLER_SHUTDOWN_TIMEOUT, PendingSearchCrawlerStart, SearchCrawlerBlock, SearchCrawlerEntry,
    SearchCrawlerRetirement, SearchCrawlerRetirementDriver, SearchCrawlerRetirementOutcome,
    SearchCrawlerTask, worker::SearchCrawlerWorker,
};
use crate::{
    error::Result,
    search::{SearchIndexService, SearchRoomInfo, encrypted_rebuild_room_ids},
};

pub(in crate::search) struct SearchCrawlerRebuildReservation {
    worker: SearchCrawlerWorker,
    client_id: String,
    job_id: String,
    retirement: Option<Arc<SearchCrawlerRetirement>>,
    active: bool,
}

impl SearchCrawlerRebuildReservation {
    pub(in crate::search) async fn wait_for_retirement(&self) -> Result<()> {
        match self.retirement.as_ref() {
            Some(retirement) => retirement.wait().await,
            None => Ok(()),
        }
    }
}

impl Drop for SearchCrawlerRebuildReservation {
    fn drop(&mut self) {
        if self.active {
            self.worker
                .release_search_crawler_rebuild(&self.client_id, &self.job_id);
            self.active = false;
        }
    }
}

fn retirement_outcome(
    shutdown_result: Result<()>,
    cleanup_result: Result<()>,
) -> SearchCrawlerRetirementOutcome {
    match (shutdown_result, cleanup_result) {
        (Ok(()), Ok(())) => SearchCrawlerRetirementOutcome::Stopped,
        (Err(shutdown_error), Ok(())) => SearchCrawlerRetirementOutcome::from_error(shutdown_error),
        (Ok(()), Err(cleanup_error)) => SearchCrawlerRetirementOutcome::from_error(cleanup_error),
        (Err(shutdown_error), Err(cleanup_error)) => {
            SearchCrawlerRetirementOutcome::failed(format!(
                "Search crawler shutdown failed: {shutdown_error}; status cleanup failed: {cleanup_error}"
            ))
        }
    }
}

impl SearchIndexService {
    pub fn start_background_crawler(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        rooms: Vec<SearchRoomInfo>,
    ) -> Result<()> {
        let room_ids = encrypted_rebuild_room_ids(&rooms, None)?;
        if room_ids.is_empty() {
            tracing::debug!(
                client_id = %client_id,
                encrypted_room_count = 0,
                "Search crawler not started because there are no encrypted rooms"
            );
            return Ok(());
        }
        let room_count = room_ids.len();

        let crawlers = self.crawlers.owner();
        let mut crawlers = crawlers.write();
        let existing = crawlers.remove(&client_id);
        let mut crawler_start = None;
        let mut retirement_start = None;
        match existing {
            Some(SearchCrawlerEntry::Running(crawler)) if !crawler.is_finished() => {
                crawler.enqueue(room_ids);
                tracing::info!(
                    client_id = %client_id,
                    encrypted_room_count = room_count,
                    queued_room_count = crawler.queued_room_count(),
                    "Search crawler queue extended"
                );
                crawlers.insert(client_id, SearchCrawlerEntry::Running(crawler));
                return Ok(());
            }
            Some(SearchCrawlerEntry::Running(crawler)) => {
                let pending_start = PendingSearchCrawlerStart::new(matrix_client, room_ids);
                let (retirement, driver, start) = self.prepare_crawler_retirement(
                    client_id.clone(),
                    Some(crawler),
                    CRAWLER_SHUTDOWN_TIMEOUT,
                );
                let mut block = SearchCrawlerBlock::new(Some(retirement), []);
                block.retirement_driver = Some(driver);
                block.pending_start = Some(pending_start);
                crawlers.insert(client_id, SearchCrawlerEntry::Blocked(block));
                retirement_start = Some(start);
            }
            Some(SearchCrawlerEntry::Blocked(mut block)) => {
                if let Some(error) = block
                    .retirement
                    .as_ref()
                    .and_then(|retirement| retirement.blocking_error())
                {
                    crawlers.insert(client_id, SearchCrawlerEntry::Blocked(block));
                    return Err(error);
                }
                match block.pending_start.as_ref() {
                    Some(pending_start) => pending_start.enqueue(room_ids),
                    None => {
                        block.pending_start =
                            Some(PendingSearchCrawlerStart::new(matrix_client, room_ids));
                    }
                }
                let queued_room_count = block
                    .pending_start
                    .as_ref()
                    .map_or(0, PendingSearchCrawlerStart::queued_room_count);
                tracing::info!(
                    client_id = %client_id,
                    encrypted_room_count = room_count,
                    queued_room_count,
                    active_rebuild_jobs = block.active_rebuild_jobs.len(),
                    "Search crawler start deferred until lifecycle handoff completes"
                );
                crawlers.insert(client_id, SearchCrawlerEntry::Blocked(block));
                return Ok(());
            }
            None => {
                let pending_start = PendingSearchCrawlerStart::new(matrix_client, room_ids);
                let (crawler, start) = self
                    .crawler_worker()
                    .prepare_search_crawler(client_id.clone(), pending_start);
                crawlers.insert(client_id, SearchCrawlerEntry::Running(crawler));
                crawler_start = Some(start);
            }
        }
        drop(crawlers);
        if let Some(start) = retirement_start {
            let _ = start.send(());
        }
        if let Some(start) = crawler_start {
            let _ = start.send(());
        }

        Ok(())
    }

    pub async fn stop_background_crawler(&self, client_id: &str) -> Result<()> {
        tracing::info!(
            client_id = %client_id,
            "Search crawler cancellation requested"
        );
        let retirement = self.block_search_crawler(client_id, None, true, CRAWLER_SHUTDOWN_TIMEOUT);
        match retirement {
            Some(retirement) => retirement.wait().await,
            None => Ok(()),
        }
    }

    pub(in crate::search) fn reserve_search_crawler_for_rebuild_with_timeout(
        &self,
        client_id: String,
        job_id: String,
        shutdown_timeout: Duration,
    ) -> SearchCrawlerRebuildReservation {
        let retirement =
            self.block_search_crawler(&client_id, Some(&job_id), false, shutdown_timeout);
        SearchCrawlerRebuildReservation {
            worker: self.crawler_worker(),
            client_id,
            job_id,
            retirement,
            active: true,
        }
    }

    #[cfg(test)]
    pub(in crate::search) fn has_current_crawler(&self, client_id: &str) -> bool {
        matches!(
            self.crawlers.owner().read().get(client_id),
            Some(SearchCrawlerEntry::Running(_))
        )
    }

    pub(super) fn block_search_crawler(
        &self,
        client_id: &str,
        rebuild_job_id: Option<&str>,
        discard_pending_start: bool,
        shutdown_timeout: Duration,
    ) -> Option<Arc<SearchCrawlerRetirement>> {
        let mut entries = self.crawlers.owner().write();
        let existing = entries.remove(client_id);
        let mut retirement_start = None;
        let mut retirement = None;
        let entry = match existing {
            Some(SearchCrawlerEntry::Running(crawler)) => {
                let (next_retirement, driver, start) = self.prepare_crawler_retirement(
                    client_id.to_owned(),
                    Some(crawler),
                    shutdown_timeout,
                );
                let mut block = SearchCrawlerBlock::new(
                    Some(next_retirement.clone()),
                    rebuild_job_id.into_iter().map(ToOwned::to_owned),
                );
                block.retirement_driver = Some(driver);
                retirement = Some(next_retirement);
                retirement_start = Some(start);
                SearchCrawlerEntry::Blocked(block)
            }
            Some(SearchCrawlerEntry::Blocked(mut block)) => {
                if let Some(job_id) = rebuild_job_id {
                    block.active_rebuild_jobs.insert(job_id.to_owned());
                }
                if discard_pending_start {
                    block.pending_start = None;
                }
                retirement.clone_from(&block.retirement);
                SearchCrawlerEntry::Blocked(block)
            }
            None => {
                let (next_retirement, driver, start) =
                    self.prepare_crawler_retirement(client_id.to_owned(), None, shutdown_timeout);
                let mut block = SearchCrawlerBlock::new(
                    Some(next_retirement.clone()),
                    rebuild_job_id.into_iter().map(ToOwned::to_owned),
                );
                block.retirement_driver = Some(driver);
                retirement = Some(next_retirement);
                retirement_start = Some(start);
                SearchCrawlerEntry::Blocked(block)
            }
        };
        entries.insert(client_id.to_owned(), entry);
        drop(entries);
        if let Some(start) = retirement_start {
            let _ = start.send(());
        }
        retirement
    }

    fn prepare_crawler_retirement(
        &self,
        client_id: String,
        crawler: Option<SearchCrawlerTask>,
        shutdown_timeout: Duration,
    ) -> (
        Arc<SearchCrawlerRetirement>,
        SearchCrawlerRetirementDriver,
        oneshot::Sender<()>,
    ) {
        if let Some(crawler) = crawler.as_ref() {
            crawler.cancel();
        }
        let (retirement, outcome_sender) = SearchCrawlerRetirement::pending();
        let retirement_for_task = retirement.clone();
        let service = self.crawler_worker();
        let finished = Arc::new(AtomicBool::new(false));
        let task_finished = finished.clone();
        let (start_sender, start_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            if start_receiver.await.is_err() {
                return;
            }
            let shutdown_result = match crawler {
                Some(crawler) => crawler.shutdown(&client_id, shutdown_timeout).await,
                None => Ok(()),
            };
            let cleanup_result = service.clear_current_room(&client_id).await;
            let outcome = retirement_outcome(shutdown_result, cleanup_result);
            if let SearchCrawlerRetirementOutcome::Failed(error) = &outcome {
                tracing::warn!(
                    client_id = %client_id,
                    error = %error,
                    "Search crawler retirement failed"
                );
            }

            task_finished.store(true, Ordering::Release);
            service.complete_crawler_retirement(&client_id, &retirement_for_task, &outcome);
            outcome_sender.send_replace(Some(outcome));
        });
        (
            retirement,
            SearchCrawlerRetirementDriver::new(task, finished),
            start_sender,
        )
    }
}
