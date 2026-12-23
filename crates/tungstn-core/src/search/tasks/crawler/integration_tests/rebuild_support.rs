use std::{path::Path, time::Duration};

use matrix_sdk::Client as MatrixClient;
use rusqlite::Connection;
use tokio::sync::watch;

use super::super::*;
use crate::search::{SearchIndexJobState, SearchIndexService};

pub(super) async fn matrix_client() -> MatrixClient {
    MatrixClient::builder()
        .homeserver_url("http://localhost")
        .build()
        .await
        .expect("build matrix client")
}

pub(super) fn install_rebuild_retirement_gate(
    service: &SearchIndexService,
) -> watch::Sender<Option<SearchCrawlerRetirementOutcome>> {
    let (retirement, outcome_sender) = SearchCrawlerRetirement::pending();
    service.crawlers.owner().write().insert(
        "client".to_owned(),
        SearchCrawlerEntry::Blocked(SearchCrawlerBlock::new(Some(retirement), [])),
    );
    outcome_sender
}

pub(super) fn block_index_writes(path: &Path) -> Connection {
    let connection = Connection::open(path).expect("open write gate");
    connection
        .busy_timeout(Duration::from_secs(5))
        .expect("configure write gate");
    connection
        .execute_batch("BEGIN IMMEDIATE")
        .expect("acquire index write gate");
    connection
}

pub(super) fn job_state(service: &SearchIndexService, job_id: &str) -> SearchIndexJobState {
    service
        .rebuilds
        .owner()
        .read()
        .get(job_id)
        .expect("job record")
        .job
        .state
        .clone()
}

pub(super) async fn wait_for_rebuild_reservations_to_release(service: &SearchIndexService) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let released = {
                let entries = service.crawlers.owner().read();
                matches!(
                    entries.get("client"),
                    Some(SearchCrawlerEntry::Blocked(block))
                        if block.active_rebuild_jobs.is_empty()
                )
            };
            if released {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("rebuild reservations should be released");
}
