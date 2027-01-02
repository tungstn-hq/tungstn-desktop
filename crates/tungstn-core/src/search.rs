//! Message search indexing and local encrypted-room search.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use crate::{
    background_budget::HomeserverBackgroundBudget,
    error::{CoreError, Result},
    room::members,
    timeline::{EventContent, TimelineEventData, convert_timeline_event},
};
use matrix_sdk::{
    Client as MatrixClient, RoomState,
    ruma::{OwnedEventId, OwnedRoomId, events::room::message::OriginalSyncRoomMessageEvent},
};

mod client;
mod combined;
mod db;
mod handles;
mod history;
mod hydration;
mod indexing;
mod local;
mod logging;
mod message_content;
mod mutation;
mod persistence;
mod repository;
mod request_budget;
mod room_stats;
mod server;
mod tasks;
mod types;
use combined::{CombinedCursor, CombinedPage, LocalLegResult, ServerLegResult};
use handles::{SearchHandleKind, SearchHandleMap, SearchHandleState, lock_continuation};
pub use hydration::hydrate_search_results;
pub(crate) use indexing::SearchTimelineRow;
use local::{LocalSearchPage, LocalSearchPageRequest, build_fts_query};
use logging::*;
#[cfg(test)]
use mutation::SearchIndexMutation;
use repository::SearchRepository;
use server::{ServerSearchPageRequest, query_server_page};
use tasks::*;
pub use types::*;

const MAX_SEARCH_LIMIT: usize = 100;
const HANDLE_TTL_MS: u64 = 15 * 60 * 1000;
const DEFERRED_RETRY_LIMIT: usize = 25;
const DEFERRED_RETRY_BASE_MS: u64 = 30_000;
const DEFERRED_RETRY_MAX_MS: u64 = 10 * 60 * 1000;

/// Local message search index backed by SQLite FTS5.
#[derive(Clone)]
pub struct SearchIndexService {
    repository: SearchRepository,
    handles: Arc<SearchHandleMap>,
    rebuilds: SearchRebuildRegistry,
    rebuild_sequencer: SearchRebuildSequencer,
    crawlers: SearchCrawlerRegistry,
    requests: request_budget::SearchRequestBudget,
}

impl SearchIndexService {
    pub fn open(db_path: impl Into<PathBuf>) -> Result<Self> {
        Self::open_with_budget(db_path, Arc::new(HomeserverBackgroundBudget::default()))
    }

    pub fn open_with_budget(
        db_path: impl Into<PathBuf>,
        background_budget: Arc<HomeserverBackgroundBudget>,
    ) -> Result<Self> {
        Ok(Self {
            repository: SearchRepository::open(db_path)?,
            handles: Arc::new(SearchHandleMap::default()),
            rebuilds: SearchRebuildRegistry::new(),
            rebuild_sequencer: SearchRebuildSequencer::default(),
            crawlers: SearchCrawlerRegistry::new(),
            requests: request_budget::SearchRequestBudget::new(background_budget),
        })
    }

    /// Borrow the shared homeserver background request budget.
    pub fn background_budget(&self) -> &Arc<HomeserverBackgroundBudget> {
        self.requests.shared()
    }

    pub(crate) fn stored_account_ids(&self) -> Result<HashSet<String>> {
        let conn = db::open_connection(self.path())?;
        let mut query = conn.prepare("SELECT client_id FROM indexed_events UNION SELECT client_id FROM search_message_versions
            UNION SELECT client_id FROM crawler_checkpoints
            UNION SELECT client_id FROM crawler_limits UNION SELECT client_id FROM deferred_events
            UNION SELECT substr(key,8,instr(substr(key,8),':')-1) FROM search_meta WHERE key GLOB 'client:*:*'")?;
        Ok(query
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) async fn stop_account_work(&self, client_id: &str) {
        if self.stop_background_crawler(client_id).await.is_err() {
            tracing::warn!("Retiring search crawler cleanup incomplete");
        }
        for job in self.rebuilds.active_job_ids(client_id) {
            if self.cancel_job(client_id, &job).await.is_err() {
                tracing::warn!("Retiring search rebuild cleanup incomplete");
            }
        }
    }

    pub(crate) fn retire_account(&self, client_id: &str) -> Result<()> {
        self.rebuilds.forget_client(client_id);
        self.handles
            .write()
            .retain(|_, handle| handle.client_id != client_id);
        persistence::erase_client_index(self.path(), client_id, true)
    }

    pub(crate) fn allow_account(&self, client_id: &str) -> Result<()> {
        db::open_connection(self.path())?.execute(
            "DELETE FROM retired_search_accounts WHERE client_id = ?1",
            [client_id],
        )?;
        Ok(())
    }

    pub fn path(&self) -> &Path {
        self.repository.path()
    }

    pub async fn search(
        &self,
        client_id: String,
        query: String,
        scope: SearchScope,
        limit: usize,
    ) -> Result<SearchResponse> {
        let limit = limit.clamp(1, MAX_SEARCH_LIMIT);
        let Some(fts_query) = build_fts_query(&query) else {
            return Ok(SearchResponse {
                handle: None,
                results: Vec::new(),
                has_more: false,
                estimated_total: Some(0),
                index_incomplete: true,
                warnings: Vec::new(),
            });
        };

        self.prune_expired_handles();
        let page = self
            .query_local_page(client_id.clone(), fts_query, scope.clone(), limit, 0)
            .await?;
        let handle = if page.has_more {
            let handle = uuid::Uuid::new_v4().to_string();
            self.handles.write().insert(
                handle.clone(),
                SearchHandleState::new(
                    client_id,
                    query,
                    scope,
                    limit,
                    SearchHandleKind::Local { offset: limit },
                ),
            );
            Some(handle)
        } else {
            None
        };

        Ok(SearchResponse {
            handle,
            results: page.results,
            has_more: page.has_more,
            estimated_total: Some(page.estimated_total),
            index_incomplete: true,
            warnings: Vec::new(),
        })
    }

    pub async fn search_next(&self, client_id: String, handle: String) -> Result<SearchResponse> {
        self.prune_expired_handles();
        let (state, _continuation_guard) =
            lock_continuation(&self.handles, &handle, &client_id).await?;
        self.search_local_next_locked(handle, &state).await
    }

    async fn search_local_next_locked(
        &self,
        handle: String,
        state: &SearchHandleState,
    ) -> Result<SearchResponse> {
        let SearchHandleKind::Local { offset } = &state.kind else {
            return Err(CoreError::msg("Search handle is not a local search"));
        };
        let offset = *offset;

        let Some(fts_query) = build_fts_query(&state.query) else {
            self.handles.write().remove(&handle);
            return Ok(types::empty_search_response(true));
        };
        let page = self
            .query_local_page(
                state.client_id.clone(),
                fts_query,
                state.scope.clone(),
                state.limit,
                offset,
            )
            .await?;

        if page.has_more {
            if let Some(next) = self.handles.write().get_mut(&handle) {
                next.kind = SearchHandleKind::Local {
                    offset: offset.saturating_add(state.limit),
                };
                next.created_at_ms = now_ms();
            }
        } else {
            self.handles.write().remove(&handle);
        }

        Ok(SearchResponse {
            handle: page.has_more.then_some(handle),
            results: page.results,
            has_more: page.has_more,
            estimated_total: Some(page.estimated_total),
            index_incomplete: true,
            warnings: Vec::new(),
        })
    }

    pub(crate) async fn search_messages(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        query: String,
        scope: SearchScope,
        limit: usize,
        rooms: Vec<SearchRoomInfo>,
    ) -> Result<SearchResponse> {
        let started = Instant::now();
        let limit = limit.clamp(1, MAX_SEARCH_LIMIT);
        let query_len = query.chars().count();
        let room_count = rooms.len();
        let encrypted_room_count = rooms
            .iter()
            .filter(|room| room.encryption == SearchRoomEncryption::Encrypted)
            .count();
        let unknown_room_count = rooms
            .iter()
            .filter(|room| room.encryption == SearchRoomEncryption::Unknown)
            .count();
        let route_plan = plan_search_route(&scope, &rooms)?;
        let server_room_count = route_plan.server_rooms.len();
        if query.trim().is_empty() {
            let response = types::empty_search_response(route_plan.index_incomplete);
            log_search_response(
                &client_id,
                "empty",
                &scope,
                query_len,
                limit,
                room_count,
                encrypted_room_count,
                unknown_room_count,
                server_room_count,
                started,
                &response,
            );
            return Ok(response);
        }

        let route = search_route_label(route_plan.kind);
        let result = match route_plan.kind {
            SearchRouteKind::None => Ok(types::empty_search_response(route_plan.index_incomplete)),
            SearchRouteKind::LocalOnly => self
                .search(client_id.clone(), query.clone(), scope.clone(), limit)
                .await
                .map(|mut response| {
                    response.index_incomplete = route_plan.index_incomplete;
                    response
                }),
            SearchRouteKind::ServerOnly => {
                self.search_server_only(
                    matrix_client,
                    client_id.clone(),
                    query.clone(),
                    scope.clone(),
                    limit,
                    route_plan.server_rooms.clone(),
                )
                .await
            }
            SearchRouteKind::Combined => {
                self.search_combined(
                    matrix_client,
                    client_id.clone(),
                    query.clone(),
                    limit,
                    route_plan.server_rooms.clone(),
                    route_plan.index_incomplete,
                )
                .await
            }
        };

        match &result {
            Ok(response) => log_search_response(
                &client_id,
                route,
                &scope,
                query_len,
                limit,
                room_count,
                encrypted_room_count,
                unknown_room_count,
                server_room_count,
                started,
                response,
            ),
            Err(error) => tracing::warn!(
                client_id = %client_id,
                route,
                scope = search_scope_label(&scope),
                query_len,
                limit,
                room_count,
                encrypted_room_count,
                unknown_room_count,
                server_room_count,
                duration_ms = elapsed_ms(started),
                error_class = core_error_class(error),
                error_kind = core_error_kind(error),
                error_code = core_error_code(error),
                "Search messages failed"
            ),
        }
        result
    }

    pub(crate) async fn search_messages_next(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        handle: String,
    ) -> Result<SearchResponse> {
        let started = Instant::now();
        self.prune_expired_handles();
        let (state, _continuation_guard) =
            lock_continuation(&self.handles, &handle, &client_id).await?;

        let log_client_id = state.client_id.clone();
        let log_query_len = state.query.chars().count();
        let route: &'static str;
        let server_room_count: usize;
        let result = match state.kind.clone() {
            SearchHandleKind::Local { .. } => {
                route = "local_e2ee_next";
                server_room_count = 0;
                self.search_local_next_locked(handle, &state).await
            }
            SearchHandleKind::Server { next_batch, rooms } => {
                route = "server_next";
                server_room_count = rooms.len();
                let page = query_server_page(
                    matrix_client,
                    ServerSearchPageRequest {
                        query: &state.query,
                        rooms: &rooms,
                        limit: state.limit,
                        next_batch: Some(next_batch),
                    },
                )
                .await?;
                let has_more = page.next_batch.is_some();
                if let Some(next_batch) = page.next_batch.clone() {
                    if let Some(next) = self.handles.write().get_mut(&handle) {
                        next.kind = SearchHandleKind::Server { next_batch, rooms };
                        next.created_at_ms = now_ms();
                    }
                } else {
                    self.handles.write().remove(&handle);
                }

                Ok(SearchResponse {
                    handle: has_more.then_some(handle),
                    results: page.results,
                    has_more,
                    estimated_total: page.estimated_total,
                    index_incomplete: false,
                    warnings: Vec::new(),
                })
            }
            SearchHandleKind::Combined(cursor) => {
                route = "combined_next";
                server_room_count = cursor.server_room_count();
                self.search_combined_next(
                    matrix_client,
                    handle,
                    state.client_id.clone(),
                    state.query.clone(),
                    state.limit,
                    cursor,
                )
                .await
            }
        };

        match &result {
            Ok(response) => log_search_response(
                &log_client_id,
                route,
                &state.scope,
                log_query_len,
                state.limit,
                0,
                0,
                0,
                server_room_count,
                started,
                response,
            ),
            Err(error) => tracing::warn!(
                client_id = %log_client_id,
                route,
                scope = search_scope_label(&state.scope),
                query_len = log_query_len,
                limit = state.limit,
                server_room_count,
                duration_ms = elapsed_ms(started),
                error_class = core_error_class(error),
                error_kind = core_error_kind(error),
                error_code = core_error_code(error),
                "Search messages page failed"
            ),
        }
        result
    }

    async fn search_server_only(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        query: String,
        scope: SearchScope,
        limit: usize,
        rooms: Vec<String>,
    ) -> Result<SearchResponse> {
        let page = query_server_page(
            matrix_client,
            ServerSearchPageRequest {
                query: &query,
                rooms: &rooms,
                limit,
                next_batch: None,
            },
        )
        .await?;
        let handle = if let Some(next_batch) = page.next_batch.clone() {
            let handle = uuid::Uuid::new_v4().to_string();
            self.handles.write().insert(
                handle.clone(),
                SearchHandleState::new(
                    client_id,
                    query,
                    scope,
                    limit,
                    SearchHandleKind::Server { next_batch, rooms },
                ),
            );
            Some(handle)
        } else {
            None
        };

        Ok(SearchResponse {
            handle,
            results: page.results,
            has_more: page.next_batch.is_some(),
            estimated_total: page.estimated_total,
            index_incomplete: false,
            warnings: Vec::new(),
        })
    }

    async fn search_combined(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
        query: String,
        limit: usize,
        server_rooms: Vec<String>,
        index_incomplete: bool,
    ) -> Result<SearchResponse> {
        let fetch_limit = combined::fetch_limit(limit);
        let fts_query = build_fts_query(&query);
        let local_search = async {
            match fts_query {
                Some(fts_query) => LocalLegResult::from_result(
                    self.query_local_page(
                        client_id.clone(),
                        fts_query,
                        SearchScope::All,
                        fetch_limit,
                        0,
                    )
                    .await,
                ),
                None => LocalLegResult::SkippedUnsupportedQuery,
            }
        };
        let server_search = query_server_page(
            matrix_client,
            ServerSearchPageRequest {
                query: &query,
                rooms: &server_rooms,
                limit: fetch_limit,
                next_batch: None,
            },
        );
        let (local_leg, server_leg) = tokio::join!(local_search, server_search);
        let CombinedPage {
            results,
            estimated_total,
            warnings,
            next_cursor,
        } = combined::resolve_initial_page(
            limit,
            server_rooms,
            local_leg,
            ServerLegResult::from_result(server_leg),
        )?;
        let has_more = next_cursor.is_some();

        let handle = if let Some(cursor) = next_cursor {
            let handle = uuid::Uuid::new_v4().to_string();
            self.handles.write().insert(
                handle.clone(),
                SearchHandleState::new(
                    client_id,
                    query,
                    SearchScope::All,
                    limit,
                    SearchHandleKind::Combined(cursor),
                ),
            );
            Some(handle)
        } else {
            None
        };

        Ok(SearchResponse {
            handle,
            results,
            has_more,
            estimated_total,
            index_incomplete,
            warnings,
        })
    }

    async fn search_combined_next(
        &self,
        matrix_client: MatrixClient,
        handle: String,
        client_id: String,
        query: String,
        limit: usize,
        cursor: CombinedCursor,
    ) -> Result<SearchResponse> {
        let fetch_limit = combined::fetch_limit(limit);
        let local_offset = cursor.local_offset();
        let server_next_batch = cursor.server_next_batch().map(str::to_owned);
        let server_rooms = cursor.server_rooms();
        let fts_query = build_fts_query(&query);
        let local_search = async {
            match (local_offset, fts_query) {
                (None, _) => LocalLegResult::NotRequested,
                (Some(offset), Some(fts_query)) => LocalLegResult::from_result(
                    self.query_local_page(
                        client_id.clone(),
                        fts_query,
                        SearchScope::All,
                        fetch_limit,
                        offset,
                    )
                    .await,
                ),
                (Some(_), None) => LocalLegResult::SkippedUnsupportedQuery,
            }
        };
        let server_search = async {
            match server_next_batch {
                Some(next_batch) => ServerLegResult::from_result(
                    query_server_page(
                        matrix_client,
                        ServerSearchPageRequest {
                            query: &query,
                            rooms: server_rooms,
                            limit: fetch_limit,
                            next_batch: Some(next_batch),
                        },
                    )
                    .await,
                ),
                None => ServerLegResult::NotRequested,
            }
        };
        let (local_leg, server_leg) = tokio::join!(local_search, server_search);
        let CombinedPage {
            results,
            estimated_total,
            warnings,
            next_cursor,
        } = combined::resolve_next_page(limit, cursor, local_leg, server_leg)?;
        let has_more = next_cursor.is_some();

        if let Some(cursor) = next_cursor {
            if let Some(next) = self.handles.write().get_mut(&handle) {
                next.kind = SearchHandleKind::Combined(cursor);
                next.created_at_ms = now_ms();
            }
        } else {
            self.handles.write().remove(&handle);
        }

        Ok(SearchResponse {
            handle: has_more.then_some(handle),
            results,
            has_more,
            estimated_total,
            index_incomplete: true,
            warnings,
        })
    }

    pub async fn retry_deferred_events(
        &self,
        matrix_client: MatrixClient,
        client_id: String,
    ) -> Result<usize> {
        let started = Instant::now();
        let deferred_events = self.load_due_deferred_events(&client_id).await?;
        if deferred_events.is_empty() {
            tracing::debug!(
                client_id = %client_id,
                due_deferred_events = 0,
                duration_ms = elapsed_ms(started),
                "No deferred search events due for retry"
            );
            return Ok(0);
        }

        let due_count = deferred_events.len();
        let mut resolved = 0usize;
        let mut still_deferred = 0usize;
        let mut failed = 0usize;
        for deferred in deferred_events {
            match self
                .retry_deferred_event(&matrix_client, &client_id, deferred.clone())
                .await
            {
                Ok(true) => resolved = resolved.saturating_add(1),
                Ok(false) => still_deferred = still_deferred.saturating_add(1),
                Err(error) => {
                    failed = failed.saturating_add(1);
                    tracing::warn!(
                        client_id = %client_id,
                        room_id = %deferred.room_id,
                        event_id = %deferred.event_id,
                        error_class = core_error_class(&error),
                        error_kind = core_error_kind(&error),
                        error_code = core_error_code(&error),
                        "Failed to retry deferred search event"
                    );
                    self.bump_deferred_event_retry(
                        &client_id,
                        &deferred.room_id,
                        &deferred.event_id,
                        deferred.attempts.saturating_add(1),
                    )
                    .await?;
                }
            }
        }

        tracing::info!(
            client_id = %client_id,
            due_deferred_events = due_count,
            resolved_deferred_events = resolved,
            still_deferred_events = still_deferred,
            failed_deferred_events = failed,
            duration_ms = elapsed_ms(started),
            "Deferred search event retry completed"
        );
        Ok(resolved)
    }

    async fn retry_deferred_event(
        &self,
        matrix_client: &MatrixClient,
        client_id: &str,
        deferred: DeferredSearchEvent,
    ) -> Result<bool> {
        let room_id: OwnedRoomId = deferred.room_id.parse()?;
        let event_id: OwnedEventId = deferred.event_id.parse()?;
        let Some(room) = matrix_client.get_room(&room_id) else {
            self.remove_deferred_event(client_id, &deferred.room_id, &deferred.event_id)
                .await?;
            return Ok(true);
        };

        if room.state() != RoomState::Joined {
            tracing::debug!(
                client_id,
                room_id = %deferred.room_id,
                room_state = ?room.state(),
                "Removing search index data for non-joined room during deferred retry"
            );
            self.clear_room_index(client_id, &deferred.room_id).await?;
            return Ok(true);
        }

        let needs_member_sync = !room.are_members_synced();
        let (event, member_map) = match self
            .requests
            .run(matrix_client, async {
                let event = room.event(&event_id, None).await?;
                let member_map = if needs_member_sync {
                    Some(members::build_member_map_for_room(&room).await)
                } else {
                    None
                };
                Ok((event, member_map))
            })
            .await
        {
            Ok((event, member_map)) => {
                let member_map = match member_map {
                    Some(map) => map,
                    None => members::build_member_map_for_room(&room).await,
                };
                (event, member_map)
            }
            Err(error) => {
                let error = CoreError::from(error);
                if is_matrix_not_found(&error) {
                    self.remove_deferred_event(client_id, &deferred.room_id, &deferred.event_id)
                        .await?;
                    return Ok(true);
                }
                return Err(error);
            }
        };
        let Some(mut timeline_event) = convert_timeline_event(&event) else {
            self.remove_deferred_event(client_id, &deferred.room_id, &deferred.event_id)
                .await?;
            return Ok(true);
        };

        if matches!(timeline_event.content, EventContent::Encrypted { .. }) {
            self.bump_deferred_event_retry(
                client_id,
                &deferred.room_id,
                &deferred.event_id,
                deferred.attempts.saturating_add(1),
            )
            .await?;
            return Ok(false);
        }

        indexing::enrich_search_events_with_members(
            std::slice::from_mut(&mut timeline_event),
            &member_map,
        );
        let raw_json = serde_json::from_str(event.raw().json().get()).ok();
        let indexed = self
            .apply_search_rows(
                client_id,
                &deferred.room_id,
                &[SearchTimelineRow::with_raw_json(timeline_event, raw_json)],
            )
            .await?;
        if indexed == 0 {
            self.remove_deferred_event(client_id, &deferred.room_id, &deferred.event_id)
                .await?;
        }

        Ok(true)
    }

    async fn clear_room_index(&self, client_id: &str, room_id: &str) -> Result<()> {
        self.repository.clear_room_index(client_id, room_id).await
    }

    async fn load_due_deferred_events(&self, client_id: &str) -> Result<Vec<DeferredSearchEvent>> {
        self.load_due_deferred_events_at(client_id, now_ms()).await
    }

    async fn load_due_deferred_events_at(
        &self,
        client_id: &str,
        due_at_ms: u64,
    ) -> Result<Vec<DeferredSearchEvent>> {
        self.repository
            .load_due_deferred_events(client_id, due_at_ms, DEFERRED_RETRY_LIMIT)
            .await
    }

    async fn bump_deferred_event_retry(
        &self,
        client_id: &str,
        room_id: &str,
        event_id: &str,
        attempts: u64,
    ) -> Result<()> {
        self.bump_deferred_event_retry_at(client_id, room_id, event_id, attempts, now_ms())
            .await
    }

    async fn bump_deferred_event_retry_at(
        &self,
        client_id: &str,
        room_id: &str,
        event_id: &str,
        attempts: u64,
        updated_at_ms: u64,
    ) -> Result<()> {
        let retry_after_ms = updated_at_ms.saturating_add(deferred_retry_delay_ms(attempts));
        self.repository
            .update_deferred_event_retry(DeferredRetryUpdate {
                client_id,
                room_id,
                event_id,
                attempts,
                retry_after_ms,
                updated_at_ms,
            })
            .await
    }

    async fn remove_deferred_event(
        &self,
        client_id: &str,
        room_id: &str,
        event_id: &str,
    ) -> Result<()> {
        self.repository
            .remove_deferred_event(client_id, room_id, event_id)
            .await
    }

    #[cfg(test)]
    async fn load_checkpoint(&self, client_id: &str, room_id: &str) -> Result<RoomCrawlCheckpoint> {
        self.repository.load_checkpoint(client_id, room_id).await
    }

    pub async fn status(
        &self,
        client_id: String,
        total_encrypted_rooms: u64,
    ) -> Result<SearchIndexStatus> {
        self.status_with_room_kinds(client_id, total_encrypted_rooms, Default::default())
            .await
    }

    pub async fn status_for_client(
        &self,
        client: &crate::client::AuthenticatedClient,
        total_encrypted_rooms: u64,
    ) -> Result<SearchIndexStatus> {
        let kinds = room_stats::room_kinds(&client.matrix_client()).await;
        self.status_with_room_kinds(client.client_id().to_owned(), total_encrypted_rooms, kinds)
            .await
    }

    async fn status_with_room_kinds(
        &self,
        client_id: String,
        total_encrypted_rooms: u64,
        kinds: std::collections::HashMap<String, SearchIndexRoomKind>,
    ) -> Result<SearchIndexStatus> {
        let mut status = self
            .repository
            .status(client_id.clone(), total_encrypted_rooms, kinds)
            .await?;
        status.crawler_running = self.crawlers.is_running(&client_id);
        status.rebuild_job = self.rebuilds.status_job(&client_id);
        Ok(status)
    }

    pub(crate) async fn apply_search_rows_for_room(
        &self,
        client_id: &str,
        room: &matrix_sdk::Room,
        rows: &[SearchTimelineRow],
    ) -> Result<usize> {
        indexing::apply_for_room(&self.repository, client_id, room, rows).await
    }

    pub(crate) async fn apply_search_rows(
        &self,
        client_id: &str,
        room_id: &str,
        rows: &[SearchTimelineRow],
    ) -> Result<usize> {
        indexing::apply_search_rows(&self.repository, client_id, room_id, rows).await
    }

    pub async fn apply_timeline_events(
        &self,
        client_id: &str,
        room_id: &str,
        events: &[TimelineEventData],
    ) -> Result<usize> {
        let rows: Vec<_> = events
            .iter()
            .cloned()
            .map(SearchTimelineRow::from)
            .collect();
        self.apply_search_rows(client_id, room_id, &rows).await
    }

    pub async fn index_sync_room_message(
        &self,
        client_id: &str,
        room: &matrix_sdk::Room,
        event: &OriginalSyncRoomMessageEvent,
    ) -> Result<bool> {
        indexing::index_sync_room_message(&self.repository, client_id, room, event).await
    }

    /// Tombstones already recorded by the room's encrypted sync handler.
    pub(crate) async fn redacted_event_ids(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<HashSet<String>> {
        persistence::redacted_event_ids(self.repository.path(), client_id, room_id).await
    }

    pub(crate) async fn redact_events(
        &self,
        client_id: &str,
        room_id: &str,
        event_ids: Vec<String>,
    ) -> Result<()> {
        self.repository
            .apply_mutations(
                event_ids
                    .into_iter()
                    .map(|event_id| mutation::SearchIndexMutation::Redact {
                        client_id: client_id.to_owned(),
                        room_id: room_id.to_owned(),
                        event_id,
                    })
                    .collect(),
            )
            .await
    }

    pub async fn redact_event(&self, client_id: &str, room_id: &str, event_id: &str) -> Result<()> {
        indexing::redact_event(&self.repository, client_id, room_id, event_id).await
    }

    #[cfg(test)]
    async fn apply_mutations(&self, mutations: Vec<SearchIndexMutation>) -> Result<()> {
        self.repository.apply_mutations(mutations).await
    }

    async fn query_local_page(
        &self,
        client_id: String,
        fts_query: String,
        scope: SearchScope,
        limit: usize,
        offset: usize,
    ) -> Result<LocalSearchPage> {
        let started = Instant::now();
        let scope_for_log = scope.clone();
        let result = self
            .repository
            .query_local_page(LocalSearchPageRequest {
                client_id,
                fts_query,
                scope,
                limit,
                offset,
            })
            .await
            .map_err(join_error)?;

        match &result {
            Ok(page) => tracing::debug!(
                route = "local_e2ee",
                scope = search_scope_label(&scope_for_log),
                limit,
                offset,
                result_count = page.results.len(),
                has_more = page.has_more,
                estimated_total = page.estimated_total,
                duration_ms = elapsed_ms(started),
                "Local search page completed"
            ),
            Err(error) => tracing::warn!(
                route = "local_e2ee",
                scope = search_scope_label(&scope_for_log),
                limit,
                offset,
                duration_ms = elapsed_ms(started),
                error_class = core_error_class(error),
                error_kind = core_error_kind(error),
                error_code = core_error_code(error),
                "Local search page failed"
            ),
        }
        result
    }

    fn prune_expired_handles(&self) {
        let now = now_ms();
        self.handles.write().retain(|_, state| {
            now.saturating_sub(state.created_at_ms) <= HANDLE_TTL_MS
                || state.is_continuation_reserved()
        });
    }
}

#[derive(Debug, Clone)]
struct DeferredSearchEvent {
    room_id: String,
    event_id: String,
    attempts: u64,
}

#[derive(Debug, Clone, Copy)]
struct DeferredRetryUpdate<'a> {
    client_id: &'a str,
    room_id: &'a str,
    event_id: &'a str,
    attempts: u64,
    retry_after_ms: u64,
    updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RoomCrawlCheckpoint {
    Start,
    From(String),
    Complete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RoomCrawlPage {
    More,
    Complete,
}

pub fn plan_search_route(scope: &SearchScope, rooms: &[SearchRoomInfo]) -> Result<SearchRoutePlan> {
    let mut local_rooms = Vec::new();
    let mut server_rooms = Vec::new();
    let mut privacy_fallback_used = false;

    match scope {
        SearchScope::Room { room_id } => {
            let room = rooms
                .iter()
                .find(|room| room.room_id == *room_id)
                .ok_or_else(|| CoreError::RoomNotFound(room_id.clone()))?;
            match room.encryption {
                SearchRoomEncryption::Encrypted => local_rooms.push(room.room_id.clone()),
                SearchRoomEncryption::Unencrypted => server_rooms.push(room.room_id.clone()),
                SearchRoomEncryption::Unknown => {
                    privacy_fallback_used = true;
                    local_rooms.push(room.room_id.clone());
                }
            }
        }
        SearchScope::All => {
            let mut seen_local = HashSet::new();
            let mut seen_server = HashSet::new();
            for room in rooms {
                match room.encryption {
                    SearchRoomEncryption::Encrypted => {
                        if seen_local.insert(room.room_id.clone()) {
                            local_rooms.push(room.room_id.clone());
                        }
                    }
                    SearchRoomEncryption::Unencrypted => {
                        if seen_server.insert(room.room_id.clone()) {
                            server_rooms.push(room.room_id.clone());
                        }
                    }
                    SearchRoomEncryption::Unknown => {
                        privacy_fallback_used = true;
                        if seen_local.insert(room.room_id.clone()) {
                            local_rooms.push(room.room_id.clone());
                        }
                    }
                }
            }
        }
    }

    let kind = match (local_rooms.is_empty(), server_rooms.is_empty()) {
        (true, true) => SearchRouteKind::None,
        (false, true) => SearchRouteKind::LocalOnly,
        (true, false) => SearchRouteKind::ServerOnly,
        (false, false) => SearchRouteKind::Combined,
    };

    Ok(SearchRoutePlan {
        local_rooms,
        server_rooms,
        kind,
        privacy_fallback_used,
        index_incomplete: !matches!(kind, SearchRouteKind::ServerOnly | SearchRouteKind::None)
            || privacy_fallback_used,
    })
}

fn encrypted_rebuild_room_ids(
    rooms: &[SearchRoomInfo],
    requested_room_ids: Option<&[String]>,
) -> Result<Vec<String>> {
    let mut seen = HashSet::new();
    let mut room_ids = Vec::new();

    match requested_room_ids {
        Some(requested_room_ids) => {
            for room_id in requested_room_ids {
                if !seen.insert(room_id.clone()) {
                    continue;
                }
                let room = rooms
                    .iter()
                    .find(|room| room.room_id == *room_id)
                    .ok_or_else(|| CoreError::RoomNotFound(room_id.clone()))?;
                if room.encryption != SearchRoomEncryption::Encrypted {
                    return Err(CoreError::msg(format!(
                        "Search index rebuild is only supported for encrypted rooms: {room_id}"
                    )));
                }
                room_ids.push(room_id.clone());
            }
        }
        None => {
            for room in rooms {
                if room.encryption == SearchRoomEncryption::Encrypted
                    && seen.insert(room.room_id.clone())
                {
                    room_ids.push(room.room_id.clone());
                }
            }
        }
    }

    Ok(room_ids)
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn deferred_retry_delay_ms(attempts: u64) -> u64 {
    let shift = attempts.min(5) as u32;
    DEFERRED_RETRY_BASE_MS
        .saturating_mul(1_u64 << shift)
        .min(DEFERRED_RETRY_MAX_MS)
}

fn is_matrix_not_found(error: &CoreError) -> bool {
    match error {
        CoreError::MatrixApi { kind, code, .. } => {
            kind == "M_NOT_FOUND" || code.as_deref() == Some("404")
        }
        _ => false,
    }
}

fn join_error(error: tokio::task::JoinError) -> CoreError {
    CoreError::Other(anyhow::Error::new(error))
}

#[cfg(test)]
mod tests {
    use super::db::open_connection;
    use super::*;

    fn temp_db_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "tungstn-search-{name}-{}.sqlite3",
            uuid::Uuid::new_v4()
        ))
    }

    fn indexed_event(
        client_id: &str,
        room_id: &str,
        event_id: &str,
        body: &str,
    ) -> SearchIndexEvent {
        indexed_event_at(client_id, room_id, event_id, body, 1_700_000_000)
    }

    fn indexed_event_at(
        client_id: &str,
        room_id: &str,
        event_id: &str,
        body: &str,
        origin_server_ts: u64,
    ) -> SearchIndexEvent {
        SearchIndexEvent {
            client_id: client_id.to_owned(),
            room_id: room_id.to_owned(),
            event_id: event_id.to_owned(),
            sender_id: "@alice:example.org".to_owned(),
            origin_server_ts,
            event_type: "m.room.message".to_owned(),
            msgtype: Some("m.text".to_owned()),
            body: body.to_owned(),
            sender_display_name: Some("Alice".to_owned()),
            sender_avatar_url: None,
        }
    }

    fn timeline_text_event(event_id: &str, body: &str) -> TimelineEventData {
        TimelineEventData {
            timeline_item_id: event_id.to_owned(),
            event_or_transaction_id: event_id.to_owned(),
            remote_event_id: Some(event_id.to_owned()),
            transaction_id: None,
            is_remote: true,
            local_send_state: None,
            sender_id: "@alice:example.org".to_owned(),
            sender_name: "Alice".to_owned(),
            sender_avatar_url: None,
            timestamp: 1_700_000_000,
            content: EventContent::Text {
                body: body.to_owned(),
                formatted_body: None,
                format: None,
            },
            status: crate::timeline::EventStatus::Synced,
            is_edited: false,
            reactions: Vec::new(),
            reply_to_event_id: None,
            thread_root_event_id: None,
            thread_reply_count: None,
            latest_thread_reply: None,
            reply_details: None,
            is_redacted: false,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
            remote_transaction_id: None,
            is_replacement: false,
            rtc_raw_type: None,
        }
    }

    fn timeline_encrypted_event(event_id: &str) -> TimelineEventData {
        let mut event = timeline_text_event(event_id, "");
        event.content = EventContent::Encrypted {
            cause: Default::default(),
            reason: "Waiting for encryption keys".to_owned(),
        };
        event
    }

    fn search_room(room_id: &str, encryption: SearchRoomEncryption) -> SearchRoomInfo {
        SearchRoomInfo {
            room_id: room_id.to_owned(),
            encryption,
        }
    }

    #[test]
    fn route_planner_routes_unknown_room_local_only() {
        let plan = plan_search_route(
            &SearchScope::Room {
                room_id: "!unknown:example.org".to_owned(),
            },
            &[search_room(
                "!unknown:example.org",
                SearchRoomEncryption::Unknown,
            )],
        )
        .expect("plan route");

        assert_eq!(plan.kind, SearchRouteKind::LocalOnly);
        assert_eq!(plan.local_rooms, vec!["!unknown:example.org".to_owned()]);
        assert!(plan.server_rooms.is_empty());
        assert!(plan.privacy_fallback_used);
        assert!(plan.index_incomplete);
    }

    #[test]
    fn route_planner_routes_only_confirmed_unencrypted_rooms_to_server() {
        let plan = plan_search_route(
            &SearchScope::All,
            &[
                search_room("!encrypted:example.org", SearchRoomEncryption::Encrypted),
                search_room("!unknown:example.org", SearchRoomEncryption::Unknown),
                search_room("!public:example.org", SearchRoomEncryption::Unencrypted),
            ],
        )
        .expect("plan route");

        assert_eq!(plan.kind, SearchRouteKind::Combined);
        assert_eq!(
            plan.local_rooms,
            vec![
                "!encrypted:example.org".to_owned(),
                "!unknown:example.org".to_owned()
            ]
        );
        assert_eq!(plan.server_rooms, vec!["!public:example.org".to_owned()]);
        assert!(plan.privacy_fallback_used);
        assert!(plan.index_incomplete);
    }

    #[tokio::test]
    async fn local_search_returns_indexed_events() {
        let service = SearchIndexService::open(temp_db_path("basic")).expect("open index");
        service
            .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!room:example.org",
                "$event",
                "needle in the haystack",
            ))])
            .await
            .expect("index event");

        let response = service
            .search(
                "client".to_owned(),
                "needle".to_owned(),
                SearchScope::Room {
                    room_id: "!room:example.org".to_owned(),
                },
                10,
            )
            .await
            .expect("search");

        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].event_id, "$event");
        assert_eq!(response.results[0].source, SearchResultSource::LocalE2ee);
    }

    #[tokio::test]
    async fn local_search_returns_adjacent_indexed_context() {
        let service = SearchIndexService::open(temp_db_path("context")).expect("open index");
        service
            .apply_mutations(vec![
                SearchIndexMutation::Upsert(indexed_event_at(
                    "client",
                    "!room:example.org",
                    "$before",
                    "before context",
                    1000,
                )),
                SearchIndexMutation::Upsert(indexed_event_at(
                    "client",
                    "!room:example.org",
                    "$hit",
                    "needle in the middle",
                    2000,
                )),
                SearchIndexMutation::Upsert(indexed_event_at(
                    "client",
                    "!room:example.org",
                    "$after",
                    "after context",
                    3000,
                )),
            ])
            .await
            .expect("index events");

        let response = service
            .search(
                "client".to_owned(),
                "needle".to_owned(),
                SearchScope::Room {
                    room_id: "!room:example.org".to_owned(),
                },
                10,
            )
            .await
            .expect("search");

        let result = response.results.first().expect("result");
        assert!(!result.context_partial);
        assert_eq!(result.context_before[0].event_id, "$before");
        assert_eq!(result.context_after[0].event_id, "$after");
    }

    #[tokio::test]
    async fn local_search_context_skips_redacted_neighbors() {
        let service =
            SearchIndexService::open(temp_db_path("redacted-context")).expect("open index");
        service
            .apply_mutations(vec![
                SearchIndexMutation::Upsert(indexed_event_at(
                    "client",
                    "!room:example.org",
                    "$before",
                    "before context",
                    1000,
                )),
                SearchIndexMutation::Upsert(indexed_event_at(
                    "client",
                    "!room:example.org",
                    "$hit",
                    "needle in the middle",
                    2000,
                )),
                SearchIndexMutation::Upsert(indexed_event_at(
                    "client",
                    "!room:example.org",
                    "$after",
                    "after context",
                    3000,
                )),
            ])
            .await
            .expect("index events");
        service
            .redact_event("client", "!room:example.org", "$before")
            .await
            .expect("redact before");

        let response = service
            .search(
                "client".to_owned(),
                "needle".to_owned(),
                SearchScope::Room {
                    room_id: "!room:example.org".to_owned(),
                },
                10,
            )
            .await
            .expect("search");

        let result = response.results.first().expect("result");
        assert!(!result.context_partial);
        assert!(result.context_before.is_empty());
        assert_eq!(result.context_after[0].event_id, "$after");
    }

    #[tokio::test]
    async fn redacted_events_disappear_and_drop_body() {
        let service = SearchIndexService::open(temp_db_path("redact")).expect("open index");
        service
            .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!room:example.org",
                "$event",
                "classified needle",
            ))])
            .await
            .expect("index event");
        service
            .redact_event("client", "!room:example.org", "$event")
            .await
            .expect("redact");
        service
            .redact_event("client", "!room:example.org", "$event")
            .await
            .expect("duplicate redact");

        let response = service
            .search(
                "client".to_owned(),
                "needle".to_owned(),
                SearchScope::All,
                10,
            )
            .await
            .expect("search");

        assert!(response.results.is_empty());

        let conn = open_connection(service.path()).expect("open db");
        let body: String = conn
            .query_row(
                "SELECT body FROM indexed_events WHERE event_id = '$event'",
                [],
                |row| row.get(0),
            )
            .expect("body");
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn redaction_tombstone_prevents_late_reindex() {
        let service =
            SearchIndexService::open(temp_db_path("redact-before-index")).expect("open index");
        service
            .redact_event("client", "!room:example.org", "$event")
            .await
            .expect("redact missing event");
        service
            .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!room:example.org",
                "$event",
                "late decrypted needle",
            ))])
            .await
            .expect("late upsert");

        let response = service
            .search(
                "client".to_owned(),
                "needle".to_owned(),
                SearchScope::All,
                10,
            )
            .await
            .expect("search");

        assert!(response.results.is_empty());
    }

    #[tokio::test]
    async fn punctuation_queries_do_not_error() {
        let service = SearchIndexService::open(temp_db_path("punctuation")).expect("open index");
        service
            .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!room:example.org",
                "$event",
                "hello world",
            ))])
            .await
            .expect("index event");

        let response = service
            .search(
                "client".to_owned(),
                "hello: world?".to_owned(),
                SearchScope::All,
                10,
            )
            .await
            .expect("search");
        assert_eq!(response.results.len(), 1);
    }

    #[tokio::test]
    async fn utd_timeline_events_are_deferred_until_late_decryption() {
        let service = SearchIndexService::open(temp_db_path("deferred")).expect("open index");
        service
            .apply_timeline_events(
                "client",
                "!room:example.org",
                &[timeline_encrypted_event("$event")],
            )
            .await
            .expect("defer event");

        let status = service
            .status("client".to_owned(), 1)
            .await
            .expect("status");
        assert_eq!(status.deferred_events, 1);

        service
            .apply_timeline_events(
                "client",
                "!room:example.org",
                &[timeline_text_event("$event", "late decrypted needle")],
            )
            .await
            .expect("index decrypted event");

        let status = service
            .status("client".to_owned(), 1)
            .await
            .expect("status");
        assert_eq!(status.deferred_events, 0);

        let response = service
            .search(
                "client".to_owned(),
                "needle".to_owned(),
                SearchScope::All,
                10,
            )
            .await
            .expect("search");
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].event_id, "$event");
    }

    #[test]
    fn matrix_not_found_errors_are_terminal_deferred_retries() {
        assert!(is_matrix_not_found(&CoreError::MatrixApi {
            kind: "M_NOT_FOUND".to_owned(),
            code: Some("404".to_owned()),
            msg: "event not found".to_owned(),
        }));
        assert!(is_matrix_not_found(&CoreError::MatrixApi {
            kind: "M_UNKNOWN".to_owned(),
            code: Some("404".to_owned()),
            msg: "not found".to_owned(),
        }));
        assert!(!is_matrix_not_found(&CoreError::MatrixApi {
            kind: "M_FORBIDDEN".to_owned(),
            code: Some("403".to_owned()),
            msg: "forbidden".to_owned(),
        }));
    }

    #[tokio::test]
    async fn clear_room_index_removes_stale_room_search_state() {
        let service =
            SearchIndexService::open(temp_db_path("clear-stale-room")).expect("open index");
        service
            .apply_mutations(vec![
                SearchIndexMutation::Upsert(indexed_event(
                    "client",
                    "!stale:example.org",
                    "$stale",
                    "stale needle",
                )),
                SearchIndexMutation::Upsert(indexed_event(
                    "client",
                    "!active:example.org",
                    "$active",
                    "active needle",
                )),
            ])
            .await
            .expect("index events");
        service
            .apply_timeline_events(
                "client",
                "!stale:example.org",
                &[timeline_encrypted_event("$deferred")],
            )
            .await
            .expect("defer stale event");
        persistence::store_checkpoint(
            service.path(),
            "client",
            "!stale:example.org",
            Some("next-token"),
            false,
        )
        .await
        .expect("store stale checkpoint");

        service
            .clear_room_index("client", "!stale:example.org")
            .await
            .expect("clear stale room");

        let response = service
            .search(
                "client".to_owned(),
                "needle".to_owned(),
                SearchScope::All,
                10,
            )
            .await
            .expect("search");
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].event_id, "$active");

        let status = service
            .status("client".to_owned(), 1)
            .await
            .expect("status");
        assert_eq!(status.deferred_events, 0);
        assert_eq!(status.pending_checkpoints, 0);
    }

    #[tokio::test]
    async fn crawler_status_counts_only_pending_checkpoints() {
        let service = SearchIndexService::open(temp_db_path("checkpoint")).expect("open index");
        persistence::store_checkpoint(
            service.path(),
            "client",
            "!room:example.org",
            Some("next-token"),
            false,
        )
        .await
        .expect("store pending checkpoint");

        let status = service
            .status("client".to_owned(), 1)
            .await
            .expect("pending status");
        assert_eq!(status.pending_checkpoints, 1);
        assert_eq!(
            service
                .load_checkpoint("client", "!room:example.org")
                .await
                .expect("load pending checkpoint"),
            RoomCrawlCheckpoint::From("next-token".to_owned())
        );

        persistence::store_checkpoint(service.path(), "client", "!room:example.org", None, true)
            .await
            .expect("store complete checkpoint");

        let status = service
            .status("client".to_owned(), 1)
            .await
            .expect("complete status");
        assert_eq!(status.pending_checkpoints, 0);
        assert_eq!(
            service
                .load_checkpoint("client", "!room:example.org")
                .await
                .expect("load complete checkpoint"),
            RoomCrawlCheckpoint::Complete
        );
    }

    #[tokio::test]
    async fn cancelling_queued_full_rebuild_preserves_existing_index() {
        let matrix_client = MatrixClient::builder()
            .homeserver_url("http://localhost")
            .build()
            .await
            .expect("build matrix client");
        let service =
            SearchIndexService::open(temp_db_path("cancel-queued-rebuild")).expect("open index");
        service
            .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!room:example.org",
                "$event",
                "preserved needle",
            ))])
            .await
            .expect("index event");

        let job = service
            .rebuild_index(matrix_client, "client".to_owned(), None, Vec::new())
            .expect("queue rebuild");
        service
            .cancel_job("client", &job.job_id)
            .await
            .expect("cancel queued rebuild");

        assert_eq!(
            service
                .rebuilds
                .owner()
                .read()
                .get(&job.job_id)
                .expect("job record")
                .job
                .state,
            SearchIndexJobState::Cancelled
        );
        let response = service
            .search(
                "client".to_owned(),
                "needle".to_owned(),
                SearchScope::All,
                10,
            )
            .await
            .expect("search");
        assert_eq!(
            response
                .results
                .iter()
                .map(|result| result.event_id.as_str())
                .collect::<Vec<_>>(),
            ["$event"]
        );
    }
}
