use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use tokio::sync::Mutex as AsyncMutex;

use super::{
    DeferredRetryUpdate, DeferredSearchEvent, RoomCrawlCheckpoint, SearchIndexRoomKind,
    SearchIndexStatus,
    db::{bootstrap_schema, open_connection},
    local::{self, LocalSearchJoinResult, LocalSearchPageRequest},
    mutation::SearchIndexMutation,
    persistence,
};
use crate::error::Result;

#[derive(Clone)]
pub(in crate::search) struct SearchRepository {
    db_path: PathBuf,
    mutation_lock: Arc<AsyncMutex<()>>,
}

impl SearchRepository {
    pub(in crate::search) fn open(db_path: impl Into<PathBuf>) -> Result<Self> {
        let db_path = db_path.into();
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut conn = open_connection(&db_path)?;
        bootstrap_schema(&mut conn)?;
        Ok(Self {
            db_path,
            mutation_lock: Arc::new(AsyncMutex::new(())),
        })
    }

    pub(in crate::search) fn path(&self) -> &Path {
        &self.db_path
    }

    pub(in crate::search) async fn clear_client_index(&self, client_id: &str) -> Result<()> {
        persistence::clear_client_index(self.path(), client_id).await
    }

    pub(in crate::search) async fn clear_room_index(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<()> {
        persistence::clear_room_index(self.path(), client_id, room_id).await
    }

    pub(in crate::search) async fn set_current_room(
        &self,
        client_id: &str,
        room_id: Option<String>,
    ) -> Result<()> {
        persistence::set_current_room(self.path(), client_id, room_id).await
    }

    pub(in crate::search) async fn clear_current_room(&self, client_id: &str) -> Result<()> {
        persistence::clear_current_room(self.path(), client_id).await
    }

    pub(in crate::search) async fn record_error(
        &self,
        client_id: &str,
        error: String,
    ) -> Result<()> {
        persistence::record_error(self.path(), client_id, error).await
    }

    pub(in crate::search) async fn status(
        &self,
        client_id: String,
        total_encrypted_rooms: u64,
        kinds: HashMap<String, SearchIndexRoomKind>,
    ) -> Result<SearchIndexStatus> {
        persistence::status(self.path(), client_id, total_encrypted_rooms, kinds).await
    }

    pub(in crate::search) async fn load_checkpoint(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<RoomCrawlCheckpoint> {
        persistence::load_checkpoint(self.path(), client_id, room_id).await
    }

    #[cfg(test)]
    pub(in crate::search) async fn store_checkpoint(
        &self,
        client_id: &str,
        room_id: &str,
        token: Option<&str>,
        full_crawl: bool,
    ) -> Result<()> {
        persistence::store_checkpoint(self.path(), client_id, room_id, token, full_crawl).await
    }

    pub(in crate::search) async fn load_due_deferred_events(
        &self,
        client_id: &str,
        due_at_ms: u64,
        limit: usize,
    ) -> Result<Vec<DeferredSearchEvent>> {
        persistence::deferred::load_due_deferred_events(self.path(), client_id, due_at_ms, limit)
            .await
    }

    pub(in crate::search) async fn update_deferred_event_retry(
        &self,
        update: DeferredRetryUpdate<'_>,
    ) -> Result<()> {
        persistence::deferred::update_deferred_event_retry(self.path(), update).await
    }

    pub(in crate::search) async fn query_local_page(
        &self,
        request: LocalSearchPageRequest,
    ) -> LocalSearchJoinResult {
        local::query_local_page(self.path(), request).await
    }

    pub(in crate::search) async fn claim_legacy_projection(
        &self,
        client: &str,
        room: &str,
        displayed: Vec<(String, String)>,
    ) -> Result<Option<persistence::legacy::LegacyProjectionClaim>> {
        let _mutation_guard = self.mutation_lock.lock().await;
        persistence::legacy::claim_changed(self.path(), client, room, displayed).await
    }

    pub(in crate::search) async fn apply_mutations(
        &self,
        mutations: Vec<SearchIndexMutation>,
    ) -> Result<()> {
        persistence::apply_mutations(self.path(), self.mutation_lock.as_ref(), mutations).await
    }

    pub(in crate::search) async fn remove_deferred_event(
        &self,
        client_id: &str,
        room_id: &str,
        event_id: &str,
    ) -> Result<()> {
        self.apply_mutations(vec![SearchIndexMutation::RemoveDeferred {
            client_id: client_id.to_owned(),
            room_id: room_id.to_owned(),
            event_id: event_id.to_owned(),
        }])
        .await
    }
}

#[cfg(test)]
mod repository_tests;
