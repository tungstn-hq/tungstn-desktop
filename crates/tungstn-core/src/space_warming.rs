//! Bounded space-context proactive room warming coordinator (Stage 3).
//!
//! Each authenticated `crate::client::ClientRuntime` generation owns at most
//! one [`SpaceWarmCoordinator`]. On space switches the coordinator:
//! 1. Immediately updates Tier 0 sliding-sync subscriptions (active room + up
//!    to `6` space text rooms, hard total cap `7`).
//! 2. Returns up to `24` distinct locally cached `mxc://` sender avatar URLs
//!    from the top `2–3` text candidates without performing network I/O.
//! 3. Runs a single cancellable background worker (`concurrency = 1`) with
//!    strict foreground preemption:
//!    - **Tier 1 (`K_cache <= 8`, `120s` idle TTL):** subscribes and retains
//!      bounded `RoomEventCache` guards, runs at most 1 conditional viewport
//!      back-pagination (`limit = 30`, `2s` timeout) when `0 < visible < 15`
//!      and `!hit_start`, and runs gated `sync_members()` only when
//!      `!are_members_synced() && joined_members_count <= 250`, all budgeted
//!      through [`HomeserverBackgroundBudget`].
//!    - **Tier 2 (top `2` eligible text rooms):** pre-builds detached live
//!      `Timeline` handles into `WarmTimelinePool`'s Space-Predictive lane.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use futures_util::{StreamExt, stream::BoxStream};
use matrix_sdk::{
    Room as MatrixRoom, RoomState,
    event_cache::{
        EventCacheDropHandles, PaginationStatus, RoomEventCache, RoomEventCacheUpdate, Subscriber,
    },
    ruma::{
        OwnedRoomId, OwnedUserId, RoomId,
        events::{AnySyncStateEvent, AnySyncTimelineEvent, relation::RelationType},
        room_version_rules::RoomVersionRules,
    },
};
use matrix_sdk_base::{event_cache::Event, serde_helpers::extract_relation};
use tokio::{
    sync::broadcast,
    task::JoinHandle,
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::{
    RoomListStatus, SetWarmingContextResult, SyncLifecycle, WarmingCandidate, WarmingCandidateKind,
};

use crate::{
    background_budget::{BackgroundLane, BudgetDenied, HomeserverBackgroundBudget},
    client::ClientSession,
    event_bus::{AppEvent, EventBus},
    room::RoomHandle,
    sync::SyncService,
    timeline_manager::{TimelineManager, WarmHitTier, timeline_event_filter},
};

/// Defensive maximum number of ranked candidates accepted per IPC request.
pub const MAX_WARMING_CANDIDATES: usize = 12;
/// Maximum space text rooms included in Tier 0 sliding-sync subscriptions
/// (plus up to 1 active room = 7 total hard cap).
pub const MAX_TIER0_SPACE_ROOMS: usize = 6;
/// Maximum rooms retained in Tier 1 `EventCache` subscriber guards.
pub const MAX_TIER1_EVENT_CACHE_ROOMS: usize = 8;
/// Idle TTL after which retained Tier 1 `EventCache` guards are released.
pub const TIER1_IDLE_TTL: Duration = Duration::from_secs(120);
/// Minimum visible non-threaded chat events before running a 1-page viewport top-up.
pub const TIER1_MIN_VISIBLE_EVENTS: usize = 15;
/// Maximum batch size for the conditional 1-page Tier 1 viewport top-up.
pub const TIER1_BACK_PAGINATION_LIMIT: u16 = 30;
/// Short timeout wrapping Tier 1 back-pagination so missing `prev_token` rooms
/// never stall the worker for 3 seconds.
pub const TIER1_BACK_PAGINATION_TIMEOUT: Duration = Duration::from_secs(2);
/// Bounded timeout wrapping speculative Tier 1 `sync_members()` so a slow
/// `/members` endpoint cannot hold the shared origin `BudgetPermit` indefinitely.
pub const TIER1_MEMBER_SYNC_TIMEOUT: Duration = Duration::from_secs(10);
/// Maximum room size eligible for speculative Tier 1 `sync_members()`.
pub const TIER1_MAX_MEMBER_SYNC_ROOM_SIZE: u64 = 250;
/// Maximum number of top eligible text rooms pre-built into Tier 2 predictive lane.
pub const MAX_TIER2_PREDICTIVE_ROOMS: usize = 2;
/// Number of top text candidates scanned locally for immediate sender avatar preloading.
pub const MAX_AVATAR_SCAN_ROOMS: usize = 3;
/// Maximum distinct `mxc://` sender avatar URLs returned per context update.
pub const MAX_WARMING_SENDER_AVATARS: usize = 24;

const AVATAR_SCAN_EVENTS_PER_ROOM: usize = 15;
const VOIP_ROOM_TYPE: &str = "org.matrix.msc3417.call";

struct Tier1Guard {
    _subscriber: Subscriber<RoomEventCacheUpdate>,
    _drop_handles: Arc<EventCacheDropHandles>,
}

#[derive(Default)]
struct CoordinatorState {
    closed: bool,
    last_context_seq: Option<u64>,
    last_scope_key: Option<String>,
    cycle_id: u64,
    cycle_cancel: Option<CancellationToken>,
    worker_task: Option<JoinHandle<()>>,
    retired_workers: Vec<JoinHandle<()>>,
    tier1_guards: HashMap<OwnedRoomId, Tier1Guard>,
    warmed_rooms: HashSet<OwnedRoomId>,
    visited_warmed_rooms: HashSet<OwnedRoomId>,
}

#[derive(Clone, Debug)]
struct TextCandidate {
    room_id: OwnedRoomId,
    allow_network: bool,
}

enum CycleInterrupt {
    Cancelled,
    InvalidateAll,
}

/// Lifecycle-owned space-context warming coordinator bound to one
/// authenticated `ClientRuntime` generation.
pub struct SpaceWarmCoordinator {
    session: Arc<ClientSession>,
    events: Arc<EventBus>,
    background_budget: Arc<HomeserverBackgroundBudget>,
    timelines: Arc<TimelineManager>,
    tier1_idle_ttl: Duration,
    tier1_member_sync_timeout: Duration,
    state: parking_lot::Mutex<CoordinatorState>,
    rooms_warmed: AtomicU64,
    warmed_rooms_visited: AtomicU64,
}

impl Drop for SpaceWarmCoordinator {
    fn drop(&mut self) {
        let (cancel, worker, retired_workers, guards) = {
            let state = self.state.get_mut();
            state.closed = true;
            state.warmed_rooms.clear();
            state.visited_warmed_rooms.clear();
            (
                state.cycle_cancel.take(),
                state.worker_task.take(),
                std::mem::take(&mut state.retired_workers),
                std::mem::take(&mut state.tier1_guards),
            )
        };
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
        if let Some(worker) = worker {
            worker.abort();
        }
        for retired in retired_workers {
            retired.abort();
        }
        drop(guards);
    }
}

impl SpaceWarmCoordinator {
    pub(crate) fn new(
        session: Arc<ClientSession>,
        events: Arc<EventBus>,
        background_budget: Arc<HomeserverBackgroundBudget>,
        timelines: Arc<TimelineManager>,
    ) -> Self {
        Self::with_idle_ttl(
            session,
            events,
            background_budget,
            timelines,
            TIER1_IDLE_TTL,
        )
    }

    pub(crate) fn with_idle_ttl(
        session: Arc<ClientSession>,
        events: Arc<EventBus>,
        background_budget: Arc<HomeserverBackgroundBudget>,
        timelines: Arc<TimelineManager>,
        tier1_idle_ttl: Duration,
    ) -> Self {
        Self {
            session,
            events,
            background_budget,
            timelines,
            tier1_idle_ttl,
            tier1_member_sync_timeout: TIER1_MEMBER_SYNC_TIMEOUT,
            state: parking_lot::Mutex::new(CoordinatorState::default()),
            rooms_warmed: AtomicU64::new(0),
            warmed_rooms_visited: AtomicU64::new(0),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_member_sync_timeout_for_test(
        session: Arc<ClientSession>,
        events: Arc<EventBus>,
        background_budget: Arc<HomeserverBackgroundBudget>,
        timelines: Arc<TimelineManager>,
        tier1_member_sync_timeout: Duration,
    ) -> Self {
        Self {
            session,
            events,
            background_budget,
            timelines,
            tier1_idle_ttl: TIER1_IDLE_TTL,
            tier1_member_sync_timeout,
            state: parking_lot::Mutex::new(CoordinatorState::default()),
            rooms_warmed: AtomicU64::new(0),
            warmed_rooms_visited: AtomicU64::new(0),
        }
    }

    /// Total distinct room-cycle warms executed by this coordinator.
    pub fn rooms_warmed(&self) -> u64 {
        self.rooms_warmed.load(Ordering::Relaxed)
    }

    /// Total space-warmed rooms subsequently opened by the user.
    pub fn warmed_rooms_visited(&self) -> u64 {
        self.warmed_rooms_visited.load(Ordering::Relaxed)
    }

    /// Shared per-app `429 M_LIMIT_EXCEEDED` counter on the background budget.
    pub fn rate_limit_429_count(&self) -> u64 {
        self.background_budget.rate_limit_429_count()
    }

    /// Whether `room_id` currently has a retained Tier 1 `EventCache` guard.
    pub fn has_tier1_room(&self, room_id: &RoomId) -> bool {
        self.state.lock().tier1_guards.contains_key(room_id)
    }

    /// Number of currently retained Tier 1 `EventCache` subscriber guards.
    pub fn tier1_guard_count(&self) -> usize {
        self.state.lock().tier1_guards.len()
    }

    /// Record that `room_id` was opened by the user, incrementing
    /// [`Self::warmed_rooms_visited`] at most once per warmed room in the
    /// current space cycle.
    pub fn record_room_opened(&self, room_id: &RoomId, warm_hit_tier: WarmHitTier) {
        let should_count = {
            let mut state = self.state.lock();
            if state.closed {
                false
            } else if state.warmed_rooms.contains(room_id) {
                state.visited_warmed_rooms.insert(room_id.to_owned())
            } else if warm_hit_tier == WarmHitTier::Tier2Predictive {
                state.warmed_rooms.insert(room_id.to_owned());
                self.rooms_warmed.fetch_add(1, Ordering::Relaxed);
                state.visited_warmed_rooms.insert(room_id.to_owned())
            } else {
                false
            }
        };
        if should_count {
            self.warmed_rooms_visited.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Synchronously retire the coordinator during runtime observer teardown:
    /// cancels the active worker, drops all retained Tier 1 guards immediately,
    /// and evicts Space-Predictive timelines while keeping the worker handle
    /// joinable by [`Self::close`].
    pub(crate) fn retire(&self) {
        let (cancel, guards) = {
            let mut state = self.state.lock();
            state.closed = true;
            state.cycle_id = state.cycle_id.saturating_add(1);
            state.warmed_rooms.clear();
            state.visited_warmed_rooms.clear();
            if let Some(worker) = state.worker_task.as_ref() {
                worker.abort();
            }
            (
                state.cycle_cancel.take(),
                std::mem::take(&mut state.tier1_guards),
            )
        };
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
        drop(guards);
        self.timelines.evict_predictive_for_client(&self.session.id);
    }

    /// Cancel, abort, and join the background worker task and drop all retained
    /// Tier 1 guards and Space-Predictive timelines.
    pub async fn close(&self) {
        let (cancel, worker, retired_workers, guards) = {
            let mut state = self.state.lock();
            state.closed = true;
            state.cycle_id = state.cycle_id.saturating_add(1);
            state.warmed_rooms.clear();
            state.visited_warmed_rooms.clear();
            (
                state.cycle_cancel.take(),
                state.worker_task.take(),
                std::mem::take(&mut state.retired_workers),
                std::mem::take(&mut state.tier1_guards),
            )
        };
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
        if let Some(worker) = worker {
            worker.abort();
            let _ = worker.await;
        }
        for retired in retired_workers {
            retired.abort();
            let _ = retired.await;
        }
        drop(guards);
        self.timelines.evict_predictive_for_client(&self.session.id);
    }

    /// Clear all Tier 1 guards, cancel any running warming cycle, and evict
    /// Space-Predictive timelines for this client (used on client switch,
    /// `ResyncNeeded`, `IgnoreUserList` change, or `force_refresh`).
    pub fn invalidate_all(&self) {
        let (cancel, guards) = {
            let mut state = self.state.lock();
            state.cycle_id = state.cycle_id.saturating_add(1);
            state.last_scope_key = None;
            state.warmed_rooms.clear();
            state.visited_warmed_rooms.clear();
            state.retired_workers.retain(|handle| !handle.is_finished());
            if let Some(worker) = state.worker_task.take() {
                worker.abort();
                if !worker.is_finished() {
                    state.retired_workers.push(worker);
                }
            }
            (
                state.cycle_cancel.take(),
                std::mem::take(&mut state.tier1_guards),
            )
        };
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
        drop(guards);
        self.timelines.evict_predictive_for_client(&self.session.id);
    }

    /// Drop any Tier 1 guard and warm timeline for a single room (used on
    /// leave/kick/ban/hidden-vault removal).
    pub fn invalidate_room(&self, room_id: &RoomId) {
        let removed_guard = {
            let mut state = self.state.lock();
            state.warmed_rooms.remove(room_id);
            state.visited_warmed_rooms.remove(room_id);
            state.tier1_guards.remove(room_id)
        };
        drop(removed_guard);
        self.timelines
            .evict_room(&self.session.id, room_id.as_str());
    }

    /// Coalescing update for the active space warming context.
    ///
    /// Always returns [`SetWarmingContextResult`] (never an error): rejects
    /// stale `context_seq`, skips when sync is not `Running` + `Loaded`, updates
    /// Tier 0 immediately, returns up to 24 locally cached sender avatar URLs,
    /// and schedules the single sequential background worker for Tier 1 + Tier 2.
    pub async fn set_warming_context(
        self: &Arc<Self>,
        sync_service: Option<Arc<SyncService>>,
        context_seq: u64,
        scope_key: String,
        active_room_id: Option<String>,
        candidates: Vec<WarmingCandidate>,
    ) -> SetWarmingContextResult {
        let explicit_deactivate = scope_key == "__inactive__";
        let sync_ready = !explicit_deactivate
            && sync_service.as_ref().is_some_and(|sync| {
                let status = sync.client_sync_status();
                status.lifecycle == SyncLifecycle::Running
                    && matches!(status.room_list, RoomListStatus::Loaded { .. })
            });

        let (cycle_id, scope_changed, prev_cancel, prev_worker, dropped_guards) = {
            let mut state = self.state.lock();
            if state.closed {
                return SetWarmingContextResult::skipped();
            }
            if state
                .last_context_seq
                .is_some_and(|last| context_seq <= last)
            {
                return SetWarmingContextResult::skipped();
            }
            state.last_context_seq = Some(context_seq);
            state.cycle_id = state.cycle_id.saturating_add(1);
            let cycle_id = state.cycle_id;
            let scope_changed = state.last_scope_key.as_deref() != Some(scope_key.as_str());
            let prev_cancel = state.cycle_cancel.take();
            let prev_worker = state.worker_task.take();

            let dropped_guards = if !sync_ready || scope_changed {
                state.warmed_rooms.clear();
                state.visited_warmed_rooms.clear();
                std::mem::take(&mut state.tier1_guards)
            } else {
                HashMap::new()
            };
            if sync_ready {
                state.last_scope_key = Some(scope_key.clone());
            } else {
                state.last_scope_key = None;
            }
            (
                cycle_id,
                scope_changed,
                prev_cancel,
                prev_worker,
                dropped_guards,
            )
        };

        if let Some(cancel) = prev_cancel {
            cancel.cancel();
        }
        if let Some(worker) = prev_worker {
            worker.abort();
            let _ = worker.await;
        }
        drop(dropped_guards);

        if !sync_ready {
            if self.is_current_cycle(cycle_id) {
                self.timelines.evict_predictive_for_client(&self.session.id);
            }
            if explicit_deactivate
                && self.is_current_cycle(cycle_id)
                && let Some(sync_service) = sync_service
            {
                let _ = sync_service
                    .set_space_working_set(context_seq, None, &[])
                    .await;
            }
            return SetWarmingContextResult::skipped();
        }

        if scope_changed {
            self.timelines.evict_predictive_for_client(&self.session.id);
            self.background_budget.notify_space_switch();
        }

        // Abort if a newer `set_warming_context` or teardown superseded us while
        // awaiting the previous worker's cancellation.
        if !self.is_current_cycle(cycle_id) {
            return SetWarmingContextResult::skipped();
        }

        let active_room_id = active_room_id
            .as_deref()
            .and_then(|raw| OwnedRoomId::try_from(raw).ok());
        let text_candidates = extract_text_candidates(candidates, active_room_id.as_deref());

        // Filter candidates to currently joined, non-space, non-VoIP, non-hidden rooms.
        let eligible_text: Vec<TextCandidate> = text_candidates
            .into_iter()
            .filter(|candidate| {
                self.resolve_eligible_room(&candidate.room_id, active_room_id.as_deref())
                    .is_some()
            })
            .collect();

        // Prune any retained Tier 1 guards from the same scope that are no longer
        // in the top `K_cache` candidates (or that just became the active room).
        let tier1_ids: HashSet<OwnedRoomId> = eligible_text
            .iter()
            .take(MAX_TIER1_EVENT_CACHE_ROOMS)
            .map(|c| c.room_id.clone())
            .collect();
        let pruned_guards = {
            let mut state = self.state.lock();
            if state.closed || state.cycle_id != cycle_id {
                return SetWarmingContextResult::skipped();
            }
            state
                .tier1_guards
                .extract_if(|room_id, _| !tier1_ids.contains(room_id))
                .collect::<Vec<_>>()
        };
        drop(pruned_guards);

        // Tier 0: immediately update sliding-sync space working set (<= 6 space rooms, cap 7).
        let tier0_rooms: Vec<OwnedRoomId> = eligible_text
            .iter()
            .take(MAX_TIER0_SPACE_ROOMS)
            .map(|candidate| candidate.room_id.clone())
            .collect();
        if let Some(sync_service) = sync_service {
            let _ = sync_service
                .set_space_working_set(context_seq, active_room_id.as_deref(), &tier0_rooms)
                .await;
            for room_id in &tier0_rooms {
                self.mark_room_warmed(cycle_id, room_id);
            }
        }

        if !self.is_current_cycle(cycle_id) {
            return SetWarmingContextResult::skipped();
        }

        // Collect up to 24 distinct locally cached sender avatar URLs across the
        // top 2-3 text candidates without blocking on network or competing with
        // foreground SQLite reads.
        let sender_avatar_urls = if self
            .background_budget
            .foreground_gate()
            .is_foreground_busy()
        {
            Vec::new()
        } else {
            Box::pin(self.collect_local_sender_avatars(&eligible_text)).await
        };

        if !self.is_current_cycle(cycle_id) {
            return SetWarmingContextResult::skipped();
        }

        // Subscribe to EventBus before spawning the worker so invalidations
        // arriving right as the cycle starts cannot be missed.
        let events_rx = self.events.subscribe();
        let cancel = CancellationToken::new();
        let worker_cancel = cancel.clone();
        let worker_coordinator = Arc::clone(self);
        let worker_candidates: Vec<TextCandidate> = eligible_text
            .into_iter()
            .take(MAX_TIER1_EVENT_CACHE_ROOMS)
            .collect();

        {
            let mut state = self.state.lock();
            if state.closed || state.cycle_id != cycle_id {
                return SetWarmingContextResult::skipped();
            }
            if !worker_candidates.is_empty() || !state.tier1_guards.is_empty() {
                state.cycle_cancel = Some(cancel);
                let handle = tokio::spawn(Box::pin(async move {
                    worker_coordinator
                        .run_warming_cycle(
                            cycle_id,
                            worker_cancel,
                            active_room_id,
                            worker_candidates,
                            events_rx,
                        )
                        .await;
                }));
                state.worker_task = Some(handle);
            }
        }

        tracing::debug!(
            client_id = %self.session.id,
            context_seq,
            scope_key = %scope_key,
            scope_changed,
            tier0_count = tier0_rooms.len(),
            avatar_count = sender_avatar_urls.len(),
            "Accepted space warming context"
        );

        SetWarmingContextResult {
            accepted: true,
            sender_avatar_urls,
        }
    }

    fn is_current_cycle(&self, cycle_id: u64) -> bool {
        let state = self.state.lock();
        !state.closed && state.cycle_id == cycle_id
    }

    fn mark_room_warmed(&self, cycle_id: u64, room_id: &RoomId) {
        let inserted = {
            let mut state = self.state.lock();
            if state.closed || state.cycle_id != cycle_id {
                false
            } else {
                state.warmed_rooms.insert(room_id.to_owned())
            }
        };
        if inserted {
            self.rooms_warmed.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn resolve_eligible_room(
        &self,
        room_id: &RoomId,
        active_room_id: Option<&RoomId>,
    ) -> Option<MatrixRoom> {
        if active_room_id.is_some_and(|active| active == room_id) {
            return None;
        }
        if self.session.is_hidden_vault_room(room_id) {
            return None;
        }
        let room = self.session.known_room(room_id)?;
        if room.state() != RoomState::Joined
            || room.is_space()
            || room.room_type().as_ref().map(|rt| rt.as_str()) == Some(VOIP_ROOM_TYPE)
        {
            return None;
        }
        Some(room)
    }

    fn resolve_tier1_or_tier2_room(
        &self,
        room_id: &RoomId,
        active_room_id: Option<&RoomId>,
    ) -> Option<MatrixRoom> {
        let room = self.resolve_eligible_room(room_id, active_room_id)?;
        if room.encryption_state().is_unknown() {
            return None;
        }
        Some(room)
    }

    async fn collect_local_sender_avatars(&self, candidates: &[TextCandidate]) -> Vec<String> {
        let mut seen = HashSet::with_capacity(MAX_WARMING_SENDER_AVATARS);
        let mut urls = Vec::with_capacity(MAX_WARMING_SENDER_AVATARS);

        for candidate in candidates.iter().take(MAX_AVATAR_SCAN_ROOMS) {
            if urls.len() >= MAX_WARMING_SENDER_AVATARS {
                break;
            }
            let remaining = MAX_WARMING_SENDER_AVATARS - urls.len();
            let warm_avatars = self
                .timelines
                .warm_timeline_sender_avatars(
                    &self.session.id,
                    candidate.room_id.as_str(),
                    remaining,
                )
                .await;
            if !warm_avatars.is_empty() {
                for url in warm_avatars {
                    if seen.insert(url.clone()) {
                        urls.push(url);
                        if urls.len() >= MAX_WARMING_SENDER_AVATARS {
                            break;
                        }
                    }
                }
                continue;
            }

            let Some(room) = self.session.known_room(&candidate.room_id) else {
                continue;
            };
            collect_event_cache_sender_avatars(&room, &mut seen, &mut urls).await;
        }

        urls
    }

    async fn run_warming_cycle(
        self: Arc<Self>,
        cycle_id: u64,
        cancel: CancellationToken,
        active_room_id: Option<OwnedRoomId>,
        candidates: Vec<TextCandidate>,
        mut events_rx: broadcast::Receiver<AppEvent>,
    ) {
        let mut ignored_users: BoxStream<'static, Vec<OwnedUserId>> = self
            .session
            .client
            .subscribe_to_ignore_user_list_changes()
            .boxed();
        let mut ignored_stream_open = true;
        let origin = HomeserverBackgroundBudget::origin_for_client(&self.session.client);
        let mut network_enabled = !self.background_budget.is_space_warm_circuit_open(&origin);

        // Tier 1: bounded EventCache guard retention, conditional 1-page viewport
        // top-up, and gated member sync sequentially (concurrency = 1).
        let mut tier2_candidates: Vec<OwnedRoomId> = Vec::with_capacity(MAX_TIER2_PREDICTIVE_ROOMS);
        for candidate in &candidates {
            if let Err(interrupt) = self
                .wait_before_step(
                    cycle_id,
                    &cancel,
                    &mut events_rx,
                    &mut ignored_users,
                    &mut ignored_stream_open,
                )
                .await
            {
                self.finish_on_interrupt(cycle_id, interrupt);
                return;
            }

            let Some(room) =
                self.resolve_tier1_or_tier2_room(&candidate.room_id, active_room_id.as_deref())
            else {
                continue;
            };

            let step_ok = Box::pin(self.run_tier1_for_room(
                cycle_id,
                &room,
                candidate,
                &cancel,
                &mut events_rx,
                &mut ignored_users,
                &mut ignored_stream_open,
                &mut network_enabled,
            ))
            .await;
            if !step_ok {
                return;
            }

            if tier2_candidates.len() < MAX_TIER2_PREDICTIVE_ROOMS
                && !self
                    .timelines
                    .is_open(&self.session.id, room.room_id().as_str())
                && !self
                    .timelines
                    .has_warm_timeline(&self.session.id, room.room_id().as_str())
            {
                tier2_candidates.push(candidate.room_id.clone());
            }
        }

        // Tier 2: pre-build detached live timelines for the top 2 eligible rooms.
        for room_id in tier2_candidates {
            if let Err(interrupt) = self
                .wait_before_step(
                    cycle_id,
                    &cancel,
                    &mut events_rx,
                    &mut ignored_users,
                    &mut ignored_stream_open,
                )
                .await
            {
                self.finish_on_interrupt(cycle_id, interrupt);
                return;
            }

            let Some(room) = self.resolve_tier1_or_tier2_room(&room_id, active_room_id.as_deref())
            else {
                continue;
            };
            let room_handle = RoomHandle::from_matrix_room(&self.session.id, room);
            let parked = Box::pin(self.timelines.prewarm_live_timeline(
                &self.session.id,
                room_handle,
                cancel.clone(),
            ))
            .await;
            if parked {
                self.mark_room_warmed(cycle_id, &room_id);
            }
        }

        // Retain Tier 1 guards until idle TTL expires, a space switch cancels us,
        // or an invalidation event arrives.
        let idle_deadline = Instant::now() + self.tier1_idle_ttl;
        self.watch_idle_and_invalidations(
            cycle_id,
            &cancel,
            &mut events_rx,
            &mut ignored_users,
            &mut ignored_stream_open,
            idle_deadline,
        )
        .await;
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "Tier 1 room warming passes cycle-scoped cancellation, event watchers, and circuit state explicitly without interior allocation"
    )]
    async fn run_tier1_for_room(
        &self,
        cycle_id: u64,
        room: &MatrixRoom,
        candidate: &TextCandidate,
        cancel: &CancellationToken,
        events_rx: &mut broadcast::Receiver<AppEvent>,
        ignored_users: &mut BoxStream<'static, Vec<OwnedUserId>>,
        ignored_stream_open: &mut bool,
        network_enabled: &mut bool,
    ) -> bool {
        let Some(event_cache) = self.session.client.event_cache() else {
            return true;
        };

        let room_cache_res = tokio::select! {
            biased;
            () = cancel.cancelled() => return false,
            res = event_cache.room(room.room_id()) => res,
        };
        let Ok((room_event_cache, drop_handles)) = room_cache_res else {
            return true;
        };

        let already_guarded = self.has_tier1_room(room.room_id());
        let events = if already_guarded {
            let events_res = tokio::select! {
                biased;
                () = cancel.cancelled() => return false,
                res = room_event_cache.events() => res,
            };
            let Ok(events) = events_res else {
                return true;
            };
            events
        } else {
            let sub_res = tokio::select! {
                biased;
                () = cancel.cancelled() => return false,
                res = room_event_cache.subscribe() => res,
            };
            let Ok((events, subscriber)) = sub_res else {
                return true;
            };
            if !self.store_tier1_guard(
                cycle_id,
                room.room_id().to_owned(),
                Tier1Guard {
                    _subscriber: subscriber,
                    _drop_handles: drop_handles,
                },
            ) {
                return false;
            }
            events
        };

        self.mark_room_warmed(cycle_id, room.room_id());

        // Conditional 1-page viewport top-up.
        if *network_enabled && candidate.allow_network {
            let rules = room.clone_info().room_version_rules_or_default();
            let visible_count = count_visible_non_threaded_chat_events(&events, &rules);
            let hit_start = matches!(
                room_event_cache.pagination().status().get(),
                PaginationStatus::Idle {
                    hit_timeline_start: true,
                }
            ) || events.iter().any(is_room_create_event);

            if visible_count > 0 && visible_count < TIER1_MIN_VISIBLE_EVENTS && !hit_start {
                if let Err(interrupt) = self
                    .wait_before_step(
                        cycle_id,
                        cancel,
                        events_rx,
                        ignored_users,
                        ignored_stream_open,
                    )
                    .await
                {
                    self.finish_on_interrupt(cycle_id, interrupt);
                    return false;
                }
                if !Box::pin(self.run_tier1_viewport_top_up(
                    room,
                    &room_event_cache,
                    cancel,
                    network_enabled,
                ))
                .await
                {
                    return false;
                }
            }
        }

        // Gated member sync for small/medium rooms only.
        if *network_enabled
            && candidate.allow_network
            && !room.are_members_synced()
            && room.joined_members_count() <= TIER1_MAX_MEMBER_SYNC_ROOM_SIZE
        {
            if let Err(interrupt) = self
                .wait_before_step(
                    cycle_id,
                    cancel,
                    events_rx,
                    ignored_users,
                    ignored_stream_open,
                )
                .await
            {
                self.finish_on_interrupt(cycle_id, interrupt);
                return false;
            }
            if !Box::pin(self.run_tier1_member_sync(room, cancel, network_enabled)).await {
                return false;
            }
        }

        true
    }

    async fn run_tier1_viewport_top_up(
        &self,
        room: &MatrixRoom,
        room_event_cache: &RoomEventCache,
        cancel: &CancellationToken,
        network_enabled: &mut bool,
    ) -> bool {
        let permit_res = tokio::select! {
            biased;
            () = cancel.cancelled() => return false,
            res = self
                .background_budget
                .acquire_for_client(&self.session.client, BackgroundLane::SpaceWarm) => res,
        };
        let mut permit = match permit_res {
            Ok(permit) => permit,
            Err(BudgetDenied::CircuitOpen { .. }) => {
                *network_enabled = false;
                return true;
            }
        };

        let pagination = room_event_cache.pagination();
        let pagination_res = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                drop(permit);
                return false;
            }
            res = timeout(
                TIER1_BACK_PAGINATION_TIMEOUT,
                pagination.run_backwards_once(TIER1_BACK_PAGINATION_LIMIT),
            ) => res,
        };

        match pagination_res {
            Ok(Ok(_outcome)) => permit.record_success(),
            Ok(Err(error)) => {
                let outcome = permit.record_event_cache_error(&error);
                if outcome.is_rate_limited || outcome.circuit_open_until.is_some() {
                    *network_enabled = false;
                }
            }
            Err(_elapsed) => {
                tracing::debug!(
                    client_id = %self.session.id,
                    room_id = %room.room_id(),
                    "Timed out waiting on Tier 1 viewport top-up"
                );
            }
        }
        drop(permit);
        true
    }

    async fn run_tier1_member_sync(
        &self,
        room: &MatrixRoom,
        cancel: &CancellationToken,
        network_enabled: &mut bool,
    ) -> bool {
        let permit_res = tokio::select! {
            biased;
            () = cancel.cancelled() => return false,
            res = self
                .background_budget
                .acquire_for_client(&self.session.client, BackgroundLane::SpaceWarm) => res,
        };
        let mut permit = match permit_res {
            Ok(permit) => permit,
            Err(BudgetDenied::CircuitOpen { .. }) => {
                *network_enabled = false;
                return true;
            }
        };

        let sync_res = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                drop(permit);
                return false;
            }
            res = timeout(self.tier1_member_sync_timeout, room.sync_members()) => res,
        };

        match sync_res {
            Ok(Ok(())) => permit.record_success(),
            Ok(Err(error)) => {
                let outcome = permit.record_sdk_error(&error);
                if outcome.is_rate_limited || outcome.circuit_open_until.is_some() {
                    *network_enabled = false;
                }
            }
            Err(_elapsed) => {
                tracing::debug!(
                    client_id = %self.session.id,
                    room_id = %room.room_id(),
                    "Timed out waiting on Tier 1 member sync"
                );
            }
        }
        drop(permit);
        true
    }

    fn store_tier1_guard(&self, cycle_id: u64, room_id: OwnedRoomId, guard: Tier1Guard) -> bool {
        let (stored, displaced) = {
            let mut state = self.state.lock();
            if state.closed || state.cycle_id != cycle_id {
                (false, Some(guard))
            } else if !state.tier1_guards.contains_key(&room_id)
                && state.tier1_guards.len() >= MAX_TIER1_EVENT_CACHE_ROOMS
            {
                (true, Some(guard))
            } else {
                let old = state.tier1_guards.insert(room_id, guard);
                (true, old)
            }
        };
        drop(displaced);
        stored
    }

    fn clear_cycle_guards_only(&self, cycle_id: u64) {
        let dropped = {
            let mut state = self.state.lock();
            if state.cycle_id != cycle_id {
                HashMap::new()
            } else {
                std::mem::take(&mut state.tier1_guards)
            }
        };
        drop(dropped);
    }

    fn finish_on_interrupt(&self, cycle_id: u64, interrupt: CycleInterrupt) {
        match interrupt {
            CycleInterrupt::Cancelled => {}
            CycleInterrupt::InvalidateAll => {
                let (matched, dropped) = {
                    let mut state = self.state.lock();
                    if state.cycle_id != cycle_id {
                        (false, HashMap::new())
                    } else {
                        state.warmed_rooms.clear();
                        state.visited_warmed_rooms.clear();
                        (true, std::mem::take(&mut state.tier1_guards))
                    }
                };
                drop(dropped);
                if matched {
                    self.timelines.evict_predictive_for_client(&self.session.id);
                }
            }
        }
    }

    fn process_bus_event(
        &self,
        cycle_id: u64,
        event: std::result::Result<AppEvent, broadcast::error::RecvError>,
    ) -> std::result::Result<(), CycleInterrupt> {
        match event {
            Ok(AppEvent::ResyncNeeded { .. }) | Err(broadcast::error::RecvError::Lagged(_)) => {
                Err(CycleInterrupt::InvalidateAll)
            }
            Ok(AppEvent::IgnoredUsersChanged { client_id, .. }) if client_id == self.session.id => {
                Err(CycleInterrupt::InvalidateAll)
            }
            Ok(AppEvent::ClientSyncStatusChanged { status })
                if status.client_id == self.session.id
                    && (status.lifecycle != SyncLifecycle::Running
                        || !matches!(status.room_list, RoomListStatus::Loaded { .. })) =>
            {
                Err(CycleInterrupt::InvalidateAll)
            }
            Ok(AppEvent::RoomListEntryRemoved { client_id, room_id })
                if client_id == self.session.id =>
            {
                if let Ok(parsed) = OwnedRoomId::try_from(room_id) {
                    let removed = {
                        let mut state = self.state.lock();
                        if state.cycle_id == cycle_id {
                            state.warmed_rooms.remove(&parsed);
                            state.visited_warmed_rooms.remove(&parsed);
                            state.tier1_guards.remove(&parsed)
                        } else {
                            None
                        }
                    };
                    drop(removed);
                    self.timelines.evict_room(&self.session.id, parsed.as_str());
                }
                Ok(())
            }
            Err(broadcast::error::RecvError::Closed) => Err(CycleInterrupt::Cancelled),
            Ok(_) => Ok(()),
        }
    }

    async fn wait_before_step(
        &self,
        cycle_id: u64,
        cancel: &CancellationToken,
        events_rx: &mut broadcast::Receiver<AppEvent>,
        ignored_users: &mut BoxStream<'static, Vec<OwnedUserId>>,
        ignored_stream_open: &mut bool,
    ) -> std::result::Result<(), CycleInterrupt> {
        if cancel.is_cancelled() || !self.is_current_cycle(cycle_id) {
            return Err(CycleInterrupt::Cancelled);
        }

        // Drain any pending invalidations before touching SQLite or network.
        loop {
            match events_rx.try_recv() {
                Ok(event) => self.process_bus_event(cycle_id, Ok(event))?,
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(broadcast::error::TryRecvError::Lagged(n)) => {
                    self.process_bus_event(cycle_id, Err(broadcast::error::RecvError::Lagged(n)))?;
                }
                Err(broadcast::error::TryRecvError::Closed) => {
                    return Err(CycleInterrupt::Cancelled);
                }
            }
        }

        let foreground_gate = self.background_budget.foreground_gate();
        while foreground_gate.is_foreground_busy() {
            tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(CycleInterrupt::Cancelled),
                () = foreground_gate.wait_until_idle() => {}
                maybe_ignored = ignored_users.next(), if *ignored_stream_open => {
                    if maybe_ignored.is_some() {
                        return Err(CycleInterrupt::InvalidateAll);
                    }
                    *ignored_stream_open = false;
                }
                event = events_rx.recv() => {
                    self.process_bus_event(cycle_id, event)?;
                }
            }
        }

        if cancel.is_cancelled() || !self.is_current_cycle(cycle_id) {
            return Err(CycleInterrupt::Cancelled);
        }
        Ok(())
    }

    async fn watch_idle_and_invalidations(
        &self,
        cycle_id: u64,
        cancel: &CancellationToken,
        events_rx: &mut broadcast::Receiver<AppEvent>,
        ignored_users: &mut BoxStream<'static, Vec<OwnedUserId>>,
        ignored_stream_open: &mut bool,
        idle_deadline: Instant,
    ) {
        loop {
            let (is_active, has_tier1_guards) = {
                let state = self.state.lock();
                (
                    !state.closed && state.cycle_id == cycle_id,
                    !state.tier1_guards.is_empty(),
                )
            };
            if !is_active || cancel.is_cancelled() {
                return;
            }
            let has_state =
                has_tier1_guards || self.timelines.has_predictive_for_client(&self.session.id);
            if !has_state {
                return;
            }

            tokio::select! {
                biased;
                () = cancel.cancelled() => return,
                () = tokio::time::sleep_until(idle_deadline) => {
                    self.clear_cycle_guards_only(cycle_id);
                    return;
                }
                maybe_ignored = ignored_users.next(), if *ignored_stream_open => {
                    if maybe_ignored.is_some() {
                        self.finish_on_interrupt(cycle_id, CycleInterrupt::InvalidateAll);
                        return;
                    }
                    *ignored_stream_open = false;
                }
                event = events_rx.recv() => {
                    if let Err(interrupt) = self.process_bus_event(cycle_id, event) {
                        self.finish_on_interrupt(cycle_id, interrupt);
                        return;
                    }
                }
            }
        }
    }
}

fn extract_text_candidates(
    mut candidates: Vec<WarmingCandidate>,
    active_room_id: Option<&RoomId>,
) -> Vec<TextCandidate> {
    candidates.truncate(MAX_WARMING_CANDIDATES);
    let mut seen = HashSet::with_capacity(candidates.len());
    let mut out = Vec::new();
    for candidate in candidates {
        if candidate.kind != WarmingCandidateKind::Text {
            continue;
        }
        let Ok(room_id) = OwnedRoomId::try_from(candidate.room_id.as_str()) else {
            continue;
        };
        if active_room_id.is_some_and(|active| active == room_id.as_str()) {
            continue;
        }
        if seen.insert(room_id.clone()) {
            out.push(TextCandidate {
                room_id,
                allow_network: candidate.score >= 0.0,
            });
        }
    }
    out
}

async fn collect_event_cache_sender_avatars(
    room: &MatrixRoom,
    seen: &mut HashSet<String>,
    out: &mut Vec<String>,
) {
    let client = room.client();
    let Some(event_cache) = client.event_cache() else {
        return;
    };
    let Ok((room_cache, _handles)) = event_cache.room(room.room_id()).await else {
        return;
    };
    let Ok(events) = room_cache.events().await else {
        return;
    };

    let mut seen_senders = HashSet::new();
    for event in events.iter().rev().take(AVATAR_SCAN_EVENTS_PER_ROOM) {
        if out.len() >= MAX_WARMING_SENDER_AVATARS {
            break;
        }
        let Ok(Some(sender)) = event.raw().get_field::<OwnedUserId>("sender") else {
            continue;
        };
        if !seen_senders.insert(sender.clone()) {
            continue;
        }
        let Ok(Some(member)) = room.get_member_no_sync(&sender).await else {
            continue;
        };
        if let Some(url) = member
            .avatar_url()
            .and_then(|url| crate::media::validated_mxc(url.as_str()))
            && seen.insert(url.to_owned())
        {
            out.push(url.to_owned());
        }
    }
}

fn is_room_create_event(event: &Event) -> bool {
    matches!(
        event.raw().deserialize(),
        Ok(AnySyncTimelineEvent::State(AnySyncStateEvent::RoomCreate(
            _
        )))
    )
}

fn is_visible_non_threaded_chat_event(event: &Event, rules: &RoomVersionRules) -> bool {
    let Ok(sync_event) = event.raw().deserialize() else {
        return false;
    };
    if !timeline_event_filter(&sync_event, rules) {
        return false;
    }
    let AnySyncTimelineEvent::MessageLike(msg) = sync_event else {
        return false;
    };
    if msg.original_content().is_none() {
        return false;
    }
    !matches!(
        extract_relation(event.raw()),
        Some((
            RelationType::Thread | RelationType::Annotation | RelationType::Replacement,
            _
        ))
    )
}

fn count_visible_non_threaded_chat_events(events: &[Event], rules: &RoomVersionRules) -> usize {
    events
        .iter()
        .filter(|event| is_visible_non_threaded_chat_event(event, rules))
        .count()
}

#[cfg(test)]
mod tests;
