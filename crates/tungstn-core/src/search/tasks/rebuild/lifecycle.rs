use std::{
    collections::HashMap,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
};

use parking_lot::RwLock;

use super::owner::SearchRebuildTask;
use crate::{
    error::{CoreError, Result, SearchRebuildError},
    search::{SearchIndexJob, SearchIndexJobState},
};

pub(in crate::search) type SearchRebuildEntries = RwLock<HashMap<String, SearchIndexJobRecord>>;

#[derive(Clone)]
pub(in crate::search) struct SearchRebuildRegistry {
    entries: Arc<SearchRebuildEntries>,
    next_sequence: Arc<AtomicU64>,
}

impl SearchRebuildRegistry {
    pub(in crate::search) fn new() -> Self {
        Self {
            entries: Arc::new(RwLock::new(HashMap::new())),
            next_sequence: Arc::new(AtomicU64::new(0)),
        }
    }

    #[cfg(test)]
    pub(in crate::search) fn owner(&self) -> &Arc<SearchRebuildEntries> {
        &self.entries
    }

    pub(in crate::search) fn downgrade(&self) -> Weak<SearchRebuildEntries> {
        Arc::downgrade(&self.entries)
    }

    pub(super) fn insert(&self, mut job: SearchIndexJobRecord) {
        job.sequence = self.next_sequence.fetch_add(1, Ordering::Relaxed);
        let job_id = job.job.job_id.clone();
        self.entries.write().insert(job_id, job);
    }

    pub(super) fn remove(&self, job_id: &str) {
        self.entries.write().remove(job_id);
    }

    pub(in crate::search) fn active_job_ids(&self, client_id: &str) -> Vec<String> {
        self.entries
            .read()
            .values()
            .filter(|record| {
                record.client_id == client_id
                    && matches!(
                        record.job.state,
                        SearchIndexJobState::Queued | SearchIndexJobState::Running
                    )
            })
            .map(|record| record.job.job_id.clone())
            .collect()
    }

    pub(in crate::search) fn forget_client(&self, client_id: &str) {
        self.entries
            .write()
            .retain(|_, record| record.client_id != client_id);
    }

    pub(in crate::search) fn status_job(&self, client_id: &str) -> Option<SearchIndexJob> {
        let entries = self.entries.read();
        let client_jobs = || {
            entries
                .values()
                .filter(|record| record.client_id == client_id)
        };
        client_jobs()
            .filter(|record| {
                matches!(
                    record.job.state,
                    SearchIndexJobState::Queued | SearchIndexJobState::Running
                )
            })
            .min_by_key(|record| record.sequence)
            .or_else(|| client_jobs().max_by_key(|record| record.sequence))
            .map(|record| record.job.clone())
    }

    pub(super) fn request_cancellation(
        &self,
        client_id: &str,
        job_id: &str,
    ) -> Result<SearchRebuildCancellationRequest> {
        let mut entries = self.entries.write();
        let Some(record) = entries.get_mut(job_id) else {
            return Err(job_not_found());
        };
        if record.client_id != client_id {
            return Err(job_not_found());
        }

        match record.job.state {
            SearchIndexJobState::Queued | SearchIndexJobState::Running => {
                record.job.state = SearchIndexJobState::Cancelled;
                Ok(SearchRebuildCancellationRequest {
                    task: record.task.clone(),
                    signal: true,
                    newly_requested: true,
                })
            }
            SearchIndexJobState::Cancelled => Ok(SearchRebuildCancellationRequest {
                task: record.task.clone(),
                signal: true,
                newly_requested: false,
            }),
            SearchIndexJobState::Completed | SearchIndexJobState::Failed => {
                Ok(SearchRebuildCancellationRequest {
                    task: record.task.clone(),
                    signal: false,
                    newly_requested: false,
                })
            }
        }
    }
}

pub(super) struct SearchRebuildCancellationRequest {
    pub(super) task: SearchRebuildTask,
    pub(super) signal: bool,
    pub(super) newly_requested: bool,
}

pub(in crate::search) struct SearchIndexJobRecord {
    pub(in crate::search) client_id: String,
    pub(in crate::search) job: SearchIndexJob,
    pub(super) task: SearchRebuildTask,
    sequence: u64,
}

impl SearchIndexJobRecord {
    pub(super) fn new(client_id: String, job: SearchIndexJob, task: SearchRebuildTask) -> Self {
        Self {
            client_id,
            job,
            task,
            sequence: 0,
        }
    }

    pub(super) fn try_start(&mut self) -> bool {
        if self.task.cancellation().is_cancelled() || self.job.state != SearchIndexJobState::Queued
        {
            return false;
        }
        self.job.state = SearchIndexJobState::Running;
        true
    }

    pub(super) fn try_finish(&mut self, state: SearchIndexJobState) -> bool {
        if !matches!(
            self.job.state,
            SearchIndexJobState::Queued | SearchIndexJobState::Running
        ) {
            return false;
        }
        self.job.state = state;
        true
    }

    pub(super) fn record_processed_room(&mut self) {
        self.job.processed_rooms = self
            .job
            .processed_rooms
            .saturating_add(1)
            .min(self.job.total_rooms);
    }
}

fn job_not_found() -> CoreError {
    SearchRebuildError::JobNotFound.into()
}
