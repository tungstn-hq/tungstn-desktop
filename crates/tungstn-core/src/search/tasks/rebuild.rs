use std::{sync::Arc, time::Duration};

use matrix_sdk::Client as MatrixClient;
use tokio::sync::oneshot;

use crate::{
    client::AuthenticatedClient,
    error::{Result, SearchRebuildError},
    search::{
        CRAWLER_SHUTDOWN_TIMEOUT, SearchIndexJob, SearchIndexJobState, SearchIndexService,
        SearchRoomInfo, encrypted_rebuild_room_ids,
    },
};

mod driver;
mod lifecycle;
mod owner;
mod sequencer;
mod worker;

pub(in crate::search) use lifecycle::SearchRebuildRegistry;
pub(in crate::search) use sequencer::SearchRebuildSequencer;

use driver::{SearchRebuildExecution, SearchRebuildInput};
use lifecycle::SearchIndexJobRecord;
use owner::{SearchRebuildCancellation, SearchRebuildCompletion, SearchRebuildTask};
use worker::SearchRebuildWorker;

const REBUILD_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

impl SearchIndexService {
    /// Rebuild search state for one exact authenticated runtime generation.
    pub fn rebuild_index_for_client(
        &self,
        client: &AuthenticatedClient,
        requested_room_ids: Option<Vec<String>>,
        rooms: Vec<SearchRoomInfo>,
    ) -> Result<SearchIndexJob> {
        self.rebuild_index(
            client.matrix_client(),
            client.client_id().to_owned(),
            requested_room_ids,
            rooms,
        )
    }

    /// Extend one room's index without deleting already indexed messages.
    pub fn index_older_history_for_client(
        &self,
        client: &AuthenticatedClient,
        room_id: String,
        rooms: Vec<SearchRoomInfo>,
    ) -> Result<SearchIndexJob> {
        self.rebuild_index_with_execution(
            client.matrix_client(),
            client.client_id().to_owned(),
            Some(vec![room_id]),
            rooms,
            CRAWLER_SHUTDOWN_TIMEOUT,
            SearchRebuildExecution::OlderHistory,
        )
    }

    pub(crate) fn rebuild_index(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        requested_room_ids: Option<Vec<String>>,
        rooms: Vec<SearchRoomInfo>,
    ) -> Result<SearchIndexJob> {
        self.rebuild_index_with_crawler_shutdown_timeout(
            matrix_client,
            client_id,
            requested_room_ids,
            rooms,
            CRAWLER_SHUTDOWN_TIMEOUT,
        )
    }

    pub(in crate::search) fn rebuild_index_with_crawler_shutdown_timeout(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        requested_room_ids: Option<Vec<String>>,
        rooms: Vec<SearchRoomInfo>,
        crawler_shutdown_timeout: Duration,
    ) -> Result<SearchIndexJob> {
        self.rebuild_index_with_execution(
            matrix_client,
            client_id,
            requested_room_ids,
            rooms,
            crawler_shutdown_timeout,
            SearchRebuildExecution::Normal,
        )
    }

    fn rebuild_index_with_execution(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        requested_room_ids: Option<Vec<String>>,
        rooms: Vec<SearchRoomInfo>,
        crawler_shutdown_timeout: Duration,
        execution: SearchRebuildExecution,
    ) -> Result<SearchIndexJob> {
        let job_id = uuid::Uuid::new_v4().to_string();
        let crawler_reservation = self.reserve_search_crawler_for_rebuild_with_timeout(
            client_id.clone(),
            job_id.clone(),
            crawler_shutdown_timeout,
        );
        let clear_all = requested_room_ids.is_none()
            && !matches!(execution, SearchRebuildExecution::OlderHistory);
        let target_room_ids = encrypted_rebuild_room_ids(&rooms, requested_room_ids.as_deref())?;
        let total_rooms = target_room_ids.len() as u64;
        let job = SearchIndexJob {
            job_id,
            state: SearchIndexJobState::Queued,
            room_ids: requested_room_ids,
            processed_rooms: 0,
            total_rooms,
        };
        let cancellation = Arc::new(SearchRebuildCancellation::new());
        let completion = SearchRebuildCompletion::pending();
        let rebuild_turn = self.rebuild_sequencer.reserve(&client_id);
        let worker = SearchRebuildWorker::new(
            self.repository.clone(),
            self.rebuilds.downgrade(),
            self.requests.clone(),
        );
        let input = SearchRebuildInput {
            matrix_client,
            client_id: client_id.clone(),
            clear_all,
            room_ids: target_room_ids.clone(),
            execution,
        };
        let task_job_id = job.job_id.clone();
        let task_cancellation = cancellation.clone();
        let task_completion = completion.clone();
        let (start_sender, start_receiver) = oneshot::channel();
        let driver = tokio::spawn(async move {
            if start_receiver.await.is_err() {
                return;
            }
            worker
                .run_driver(
                    task_job_id,
                    rebuild_turn,
                    crawler_reservation,
                    input,
                    task_cancellation,
                    task_completion,
                )
                .await;
        });
        let task = SearchRebuildTask::new(cancellation, completion, driver);
        self.rebuilds.insert(SearchIndexJobRecord::new(
            client_id.clone(),
            job.clone(),
            task,
        ));

        tracing::info!(
            client_id = %client_id,
            job_id = %job.job_id,
            room_count = target_room_ids.len(),
            clear_all,
            requested_room_count = job.room_ids.as_ref().map_or(0, Vec::len),
            "Search index rebuild queued"
        );

        if start_sender.send(()).is_err() {
            self.rebuilds.remove(&job.job_id);
            return Err(SearchRebuildError::OwnerStoppedBeforeStart.into());
        }
        Ok(job)
    }

    #[cfg(test)]
    fn rebuild_index_with_test_panic(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
    ) -> Result<SearchIndexJob> {
        self.rebuild_index_with_execution(
            matrix_client,
            client_id,
            None,
            Vec::new(),
            CRAWLER_SHUTDOWN_TIMEOUT,
            SearchRebuildExecution::Panic,
        )
    }

    pub async fn cancel_job(&self, client_id: &str, job_id: &str) -> Result<()> {
        self.cancel_job_with_shutdown_timeout(client_id, job_id, REBUILD_SHUTDOWN_TIMEOUT)
            .await
    }

    pub(in crate::search) async fn cancel_job_with_shutdown_timeout(
        &self,
        client_id: &str,
        job_id: &str,
        shutdown_timeout: Duration,
    ) -> Result<()> {
        let request = self.rebuilds.request_cancellation(client_id, job_id)?;
        if request.newly_requested {
            tracing::info!(
                client_id = %client_id,
                job_id = %job_id,
                "Search index job cancellation requested"
            );
        }
        request
            .task
            .wait_for_shutdown(client_id, job_id, shutdown_timeout, request.signal)
            .await
    }
}

#[cfg(test)]
mod rebuild_tests;
