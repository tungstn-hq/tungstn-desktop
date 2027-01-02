#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::{
    collections::{HashSet, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use eyeball_im::{Vector, VectorDiff};
use futures_util::{StreamExt, pin_mut};
use matrix_sdk::{
    Room, RoomState,
    event_handler::{EventHandlerDropGuard, EventHandlerHandle},
    ruma::{OwnedRoomId, RoomId},
};
use matrix_sdk_ui::room_list_service::{
    RoomListItem, RoomListLoadingState, RoomListService, State as NativeRoomListState, filters,
};
use tokio::sync::{Mutex as AsyncMutex, watch};

use crate::{
    client::ClientSession,
    error::Result,
    event_bus::{AppEvent, EventBus},
    room::RoomHandle,
    search::{SearchIndexService, SearchRoomEncryption, SearchRoomInfo},
    space::SpaceHandle,
};

use super::status::ClientSyncStatusStore;
use super::{ClientSyncStatus, RoomListStatus, SyncLifecycle};

mod event_handlers;
mod notifications;

const ROOM_LIST_OBSERVER_PAGE_SIZE: usize = 10_000;
pub(crate) const MAX_ACTIVE_ROOM_SUBSCRIPTIONS: usize = 7;
pub(crate) const MAX_SPACE_WORKING_SET_SUBSCRIPTIONS: usize = 6;
const VOIP_ROOM_TYPE: &str = "org.matrix.msc3417.call";
const DEFERRED_SEARCH_RETRY_COOLDOWN: Duration = Duration::from_secs(30);
const NOTIFICATION_MODES_DEBOUNCE: Duration = Duration::from_millis(120);

/// Result of updating the sticky sliding-sync subscription set for an active room.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActiveRoomSubscription {
    /// Room-list sync is not currently running (or the room is hidden); no subscription changed.
    Inactive,
    /// Room was already present in the sticky sliding-sync subscription set; its LRU recency was
    /// refreshed without issuing a new subscription update for it.
    AlreadySubscribed,
    /// Room was newly added to the sticky sliding-sync subscription set and pushed to the SDK.
    NewlySubscribed,
}

impl ActiveRoomSubscription {
    /// Whether the room is actively subscribed in sliding sync.
    pub fn is_subscribed(self) -> bool {
        !matches!(self, Self::Inactive)
    }

    /// Whether subscribing newly added the room to sliding sync and may benefit from a bounded
    /// sync wait when the room list is not yet loaded and no local events are cached.
    pub fn needs_sync(self) -> bool {
        matches!(self, Self::NewlySubscribed)
    }
}

#[derive(Default)]
struct StickyRoomSubscriptions {
    /// Currently active room pinned at slot 0 of the desired subscription set.
    active_room: Option<OwnedRoomId>,
    /// Most-recently-visited rooms first, capped at `MAX_ACTIVE_ROOM_SUBSCRIPTIONS`.
    visited_lru: VecDeque<OwnedRoomId>,
    /// Ranked joined non-hidden space text rooms from Tier 0 working-set updates,
    /// capped at `MAX_SPACE_WORKING_SET_SUBSCRIPTIONS`.
    space_working_set: Vec<OwnedRoomId>,
    /// Highest `context_seq` applied to `space_working_set`, preventing
    /// out-of-order concurrent `set_warming_context` IPC calls from overwriting
    /// newer Tier 0 working sets.
    last_space_working_set_seq: u64,
    /// Latest computed desired order (used for SDK updates and deterministic test checks).
    desired_order: Vec<OwnedRoomId>,
    /// Exact room set last pushed to `RoomListService::set_room_subscriptions`.
    applied: HashSet<OwnedRoomId>,
}

#[cfg(test)]
use notifications::{
    NotificationCatchUpGateDecision, NotificationCatchUpSuppression,
    notification_catch_up_gate_decision,
};
use notifications::{NotificationProcessor, current_unix_time_ms};

struct RoomListLoadState {
    is_loaded: bool,
    maximum_number_of_rooms: Option<u32>,
}

fn load_state_from_room_list_loading_state(state: RoomListLoadingState) -> RoomListLoadState {
    match state {
        RoomListLoadingState::NotLoaded => RoomListLoadState {
            is_loaded: false,
            maximum_number_of_rooms: None,
        },
        RoomListLoadingState::Loaded {
            maximum_number_of_rooms,
        } => RoomListLoadState {
            is_loaded: true,
            maximum_number_of_rooms,
        },
    }
}

fn visible_entry_count(count: usize) -> Option<u32> {
    Some(u32::try_from(count).unwrap_or(u32::MAX))
}

fn room_list_status_from_load_state(
    load_state: &RoomListLoadState,
    current_entry_count: usize,
) -> RoomListStatus {
    if load_state.is_loaded {
        RoomListStatus::Loaded {
            maximum_number_of_rooms: load_state.maximum_number_of_rooms,
            visible_entry_count: visible_entry_count(current_entry_count),
        }
    } else {
        RoomListStatus::NotLoaded
    }
}

#[cfg(test)]
fn room_list_status_from_room_list_loading_state(
    state: RoomListLoadingState,
    visible_entry_count: Option<u32>,
) -> RoomListStatus {
    match load_state_from_room_list_loading_state(state) {
        RoomListLoadState {
            is_loaded: true,
            maximum_number_of_rooms,
        } => RoomListStatus::Loaded {
            maximum_number_of_rooms,
            visible_entry_count,
        },
        _ => RoomListStatus::NotLoaded,
    }
}

pub(super) struct RoomListObserver {
    pub(super) session: Arc<ClientSession>,
    pub(super) client_id: String,
    pub(super) events: Arc<EventBus>,
    pub(super) search: Arc<SearchIndexService>,
    room_list: Arc<RoomListService>,
    notification_processor: NotificationProcessor,
    notifications_live: Arc<AtomicBool>,
    notification_live_since_ms: Arc<AtomicU64>,
    observing: AtomicBool,
    sticky_subscriptions: AsyncMutex<StickyRoomSubscriptions>,
    applied_subscriptions: parking_lot::RwLock<HashSet<OwnedRoomId>>,
    #[cfg(test)]
    set_room_subscriptions_calls: AtomicUsize,
    event_handlers: event_handlers::SyncEventHandlers,
    pub(super) status: ClientSyncStatusStore,
}

impl RoomListObserver {
    pub(super) async fn new(
        session: Arc<ClientSession>,
        client_id: String,
        events: Arc<EventBus>,
        search: Arc<SearchIndexService>,
        room_list: Arc<RoomListService>,
    ) -> Self {
        let notification_processor = NotificationProcessor::new(&session, &client_id).await;
        let status = ClientSyncStatusStore::new(client_id.clone());

        Self {
            session,
            client_id,
            events,
            search,
            room_list,
            notification_processor,
            notifications_live: Arc::new(AtomicBool::new(false)),
            notification_live_since_ms: Arc::new(AtomicU64::new(0)),
            observing: AtomicBool::new(false),
            sticky_subscriptions: AsyncMutex::new(StickyRoomSubscriptions::default()),
            applied_subscriptions: parking_lot::RwLock::new(HashSet::new()),
            #[cfg(test)]
            set_room_subscriptions_calls: AtomicUsize::new(0),
            event_handlers: event_handlers::SyncEventHandlers::new(),
            status,
        }
    }

    pub(super) fn client_sync_status(&self) -> ClientSyncStatus {
        self.status.snapshot()
    }

    pub(super) fn set_sync_lifecycle(&self, lifecycle: SyncLifecycle, last_error: Option<String>) {
        if let Some(status) = self.status.set_lifecycle(lifecycle, last_error) {
            self.emit_client_sync_status(status);
        }
    }

    fn set_room_list_status(&self, room_list: RoomListStatus) {
        if let Some(status) = self.status.set_room_list(room_list) {
            self.emit_client_sync_status(status);
        }
    }

    fn visible_room_list_entry_count(&self, entries: &Vector<RoomListItem>) -> usize {
        entries
            .iter()
            .filter(|item| !self.session.is_hidden_vault_room(item.room_id()))
            .count()
    }

    async fn reconcile_hidden_vault_rooms(&self, last_hidden_ids: &mut HashSet<OwnedRoomId>) {
        let current_hidden = self.session.hidden_vault_room_ids();
        let newly_hidden: Vec<OwnedRoomId> = current_hidden
            .difference(last_hidden_ids)
            .cloned()
            .collect();
        if !newly_hidden.is_empty() {
            self.evict_room_subscriptions(&newly_hidden).await;
            for room_id in &newly_hidden {
                self.events.emit(AppEvent::RoomListEntryRemoved {
                    client_id: self.client_id.clone(),
                    room_id: room_id.to_string(),
                });
            }
        }
        *last_hidden_ids = current_hidden;
    }

    fn emit_client_sync_status(&self, status: ClientSyncStatus) {
        self.events
            .emit(AppEvent::ClientSyncStatusChanged { status });
    }

    fn is_retainable_sticky_room(&self, room_id: &RoomId) -> bool {
        !self.session.is_hidden_vault_room(room_id)
            && self
                .session
                .client
                .get_room(room_id)
                .is_some_and(|room| room.state() == RoomState::Joined)
    }

    fn is_retainable_space_text_room(&self, room_id: &RoomId) -> bool {
        !self.session.is_hidden_vault_room(room_id)
            && self.session.client.get_room(room_id).is_some_and(|room| {
                room.state() == RoomState::Joined
                    && !room.is_space()
                    && room.room_type().as_ref().map(|rt| rt.as_str()) != Some(VOIP_ROOM_TYPE)
            })
    }

    fn build_desired_subscriptions(&self, sticky: &StickyRoomSubscriptions) -> Vec<OwnedRoomId> {
        let mut desired = Vec::with_capacity(MAX_ACTIVE_ROOM_SUBSCRIPTIONS);
        let mut seen = HashSet::with_capacity(MAX_ACTIVE_ROOM_SUBSCRIPTIONS);

        if let Some(active) = &sticky.active_room
            && !self.session.is_hidden_vault_room(active)
            && seen.insert(active.clone())
        {
            desired.push(active.clone());
        }

        let mut space_added = 0usize;
        for room_id in &sticky.space_working_set {
            if desired.len() >= MAX_ACTIVE_ROOM_SUBSCRIPTIONS
                || space_added >= MAX_SPACE_WORKING_SET_SUBSCRIPTIONS
            {
                break;
            }
            if self.is_retainable_space_text_room(room_id) && seen.insert(room_id.clone()) {
                desired.push(room_id.clone());
                space_added += 1;
            }
        }

        for room_id in &sticky.visited_lru {
            if desired.len() >= MAX_ACTIVE_ROOM_SUBSCRIPTIONS {
                break;
            }
            if self.is_retainable_sticky_room(room_id) && seen.insert(room_id.clone()) {
                desired.push(room_id.clone());
            }
        }

        desired
    }

    async fn sync_sticky_subscriptions(&self, sticky: &mut StickyRoomSubscriptions) -> bool {
        let desired = self.build_desired_subscriptions(sticky);
        let desired_set: HashSet<OwnedRoomId> = desired.iter().cloned().collect();
        sticky.desired_order = desired;
        if desired_set == sticky.applied {
            return false;
        }
        let desired_refs: Vec<&RoomId> = sticky
            .desired_order
            .iter()
            .map(OwnedRoomId::as_ref)
            .collect();
        self.room_list.set_room_subscriptions(&desired_refs).await;
        #[cfg(test)]
        self.set_room_subscriptions_calls
            .fetch_add(1, Ordering::Relaxed);
        sticky.applied = desired_set.clone();
        *self.applied_subscriptions.write() = desired_set;
        true
    }

    pub(super) fn is_room_subscribed(&self, room_id: &RoomId) -> bool {
        self.applied_subscriptions.read().contains(room_id)
    }

    pub(super) async fn set_space_working_set(
        &self,
        context_seq: u64,
        active_room_id: Option<&RoomId>,
        space_room_ids: &[OwnedRoomId],
    ) -> bool {
        if !self.observing.load(Ordering::Acquire) {
            return false;
        }

        let mut sticky = self.sticky_subscriptions.lock().await;
        if !self.observing.load(Ordering::Acquire) {
            return false;
        }

        if context_seq < sticky.last_space_working_set_seq {
            return false;
        }
        sticky.last_space_working_set_seq = context_seq;

        // `subscribe_to_active_room` is the authoritative owner of `sticky.active_room`.
        // Never overwrite an already-set active room (nor clear it with `None`) from an
        // in-flight speculative `set_warming_context` call; only seed when none is set yet.
        if sticky
            .active_room
            .as_deref()
            .is_some_and(|room_id| !self.is_retainable_sticky_room(room_id))
        {
            sticky.active_room = None;
        }
        if sticky.active_room.is_none()
            && let Some(retainable_active) = active_room_id
                .filter(|room_id| self.is_retainable_sticky_room(room_id))
                .map(ToOwned::to_owned)
        {
            sticky.active_room = Some(retainable_active.clone());
            sticky
                .visited_lru
                .retain(|existing| existing != &retainable_active);
            sticky.visited_lru.push_front(retainable_active);
            sticky.visited_lru.truncate(MAX_ACTIVE_ROOM_SUBSCRIPTIONS);
        }
        sticky
            .visited_lru
            .retain(|existing| self.is_retainable_sticky_room(existing));

        let mut next_space_rooms = Vec::with_capacity(MAX_SPACE_WORKING_SET_SUBSCRIPTIONS);
        let mut seen = HashSet::with_capacity(MAX_SPACE_WORKING_SET_SUBSCRIPTIONS);
        for room_id in space_room_ids {
            if next_space_rooms.len() >= MAX_SPACE_WORKING_SET_SUBSCRIPTIONS {
                break;
            }
            if sticky.active_room.as_deref() == Some(room_id.as_ref()) {
                continue;
            }
            if self.is_retainable_space_text_room(room_id) && seen.insert(room_id.clone()) {
                next_space_rooms.push(room_id.clone());
            }
        }
        sticky.space_working_set = next_space_rooms;

        let changed = self.sync_sticky_subscriptions(&mut sticky).await;
        let subscribed_count = sticky.applied.len();
        drop(sticky);

        tracing::debug!(
            client_id = %self.client_id,
            subscribed_count,
            changed,
            "Updated Tier 0 sliding-sync space working set"
        );
        changed
    }

    pub(super) async fn subscribe_to_active_room(
        &self,
        room_id: &RoomId,
    ) -> ActiveRoomSubscription {
        if !self.observing.load(Ordering::Acquire) || self.session.is_hidden_vault_room(room_id) {
            tracing::debug!(
                client_id = %self.client_id,
                room_id = %room_id,
                "Skipping active room subscription because room-list sync is not running or room is hidden"
            );
            return ActiveRoomSubscription::Inactive;
        }

        let mut sticky = self.sticky_subscriptions.lock().await;
        if !self.observing.load(Ordering::Acquire) || self.session.is_hidden_vault_room(room_id) {
            return ActiveRoomSubscription::Inactive;
        }

        let was_subscribed = sticky.applied.contains(room_id);
        sticky.active_room = Some(room_id.to_owned());
        sticky
            .visited_lru
            .retain(|existing| existing != room_id && self.is_retainable_sticky_room(existing));
        sticky.visited_lru.push_front(room_id.to_owned());
        sticky.visited_lru.truncate(MAX_ACTIVE_ROOM_SUBSCRIPTIONS);

        let changed = self.sync_sticky_subscriptions(&mut sticky).await;
        let subscribed_count = sticky.applied.len();
        drop(sticky);

        if was_subscribed {
            tracing::debug!(
                client_id = %self.client_id,
                room_id = %room_id,
                subscribed_count,
                changed,
                "Refreshed sticky sliding-sync recency for already-subscribed active room"
            );
            ActiveRoomSubscription::AlreadySubscribed
        } else {
            tracing::debug!(
                client_id = %self.client_id,
                room_id = %room_id,
                subscribed_count,
                "Subscribed active room in sticky sliding-sync working set"
            );
            ActiveRoomSubscription::NewlySubscribed
        }
    }

    pub(super) async fn evict_room_subscription(&self, room_id: &RoomId) {
        self.evict_room_subscriptions(&[room_id.to_owned()]).await;
    }

    async fn evict_room_subscriptions(&self, room_ids: &[OwnedRoomId]) {
        if room_ids.is_empty() {
            return;
        }
        let mut sticky = self.sticky_subscriptions.lock().await;
        let active_removed = sticky
            .active_room
            .as_ref()
            .is_some_and(|active| room_ids.iter().any(|evict| evict == active));
        if active_removed {
            sticky.active_room = None;
        }
        let before_lru_len = sticky.visited_lru.len();
        sticky
            .visited_lru
            .retain(|existing| !room_ids.iter().any(|evict| evict == existing));
        let before_space_len = sticky.space_working_set.len();
        sticky
            .space_working_set
            .retain(|existing| !room_ids.iter().any(|evict| evict == existing));
        if !active_removed
            && sticky.visited_lru.len() == before_lru_len
            && sticky.space_working_set.len() == before_space_len
            && !room_ids.iter().any(|evict| sticky.applied.contains(evict))
        {
            return;
        }
        let changed = self.sync_sticky_subscriptions(&mut sticky).await;
        let remaining = sticky.applied.len();
        drop(sticky);
        if changed {
            tracing::debug!(
                client_id = %self.client_id,
                evicted = room_ids.len(),
                remaining,
                "Evicted rooms from sticky sliding-sync subscriptions"
            );
        }
    }

    async fn prune_non_joined_subscriptions(&self) {
        let mut sticky = self.sticky_subscriptions.lock().await;
        if sticky
            .active_room
            .as_ref()
            .is_some_and(|active| !self.is_retainable_sticky_room(active))
        {
            sticky.active_room = None;
        }
        sticky
            .visited_lru
            .retain(|existing| self.is_retainable_sticky_room(existing));
        sticky
            .space_working_set
            .retain(|existing| self.is_retainable_space_text_room(existing));
        let changed = self.sync_sticky_subscriptions(&mut sticky).await;
        let remaining = sticky.applied.len();
        drop(sticky);
        if changed {
            tracing::debug!(
                client_id = %self.client_id,
                remaining,
                "Pruned non-joined rooms from sticky sliding-sync subscriptions"
            );
        }
    }

    #[cfg(test)]
    pub(super) fn set_observing(&self, observing: bool) {
        self.observing.store(observing, Ordering::Release);
    }

    #[cfg(test)]
    pub(super) async fn sticky_subscription_ids(&self) -> Vec<OwnedRoomId> {
        self.sticky_subscriptions.lock().await.desired_order.clone()
    }

    #[cfg(test)]
    pub(super) fn set_room_subscriptions_call_count(&self) -> usize {
        self.set_room_subscriptions_calls.load(Ordering::Relaxed)
    }

    fn register_redaction_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::events::room::redaction::OriginalSyncRoomRedactionEvent;

        let session = self.session.clone();
        let cid = self.client_id.clone();
        let events = self.events.clone();
        let search = self.search.clone();
        let handle = self.session.client.add_event_handler(
            move |event: OriginalSyncRoomRedactionEvent, room: matrix_sdk::Room| {
                let session = session.clone();
                let cid = cid.clone();
                let events = events.clone();
                let search = search.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id()) {
                        return;
                    }
                    let rules = room.clone_info().room_version_rules_or_default().redaction;
                    let redacted_event_id = event.redacts(&rules).to_string();
                    let room_id = room.room_id().to_string();

                    if room.state() == matrix_sdk::RoomState::Joined {
                        events.emit(AppEvent::RoomEventRedacted {
                            client_id: cid.clone(),
                            room_id: room_id.clone(),
                            event_id: redacted_event_id.clone(),
                        });
                    }
                    if !room.encryption_state().is_encrypted() {
                        return;
                    }
                    if let Err(error) = search
                        .redact_event(&cid, &room_id, &redacted_event_id)
                        .await
                    {
                        tracing::warn!(
                            client_id = %cid,
                            room_id = %room_id,
                            event_id = %redacted_event_id,
                            "Failed to apply search redaction: {error:#}"
                        );
                    }
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn event_handler_drop_guard(&self, handle: EventHandlerHandle) -> EventHandlerDropGuard {
        self.session.client.event_handler_drop_guard(handle)
    }

    pub(super) async fn stop_observing(&self) {
        self.observing.store(false, Ordering::Release);
        self.prune_non_joined_subscriptions().await;
        self.notifications_live.store(false, Ordering::Relaxed);
        self.notification_live_since_ms.store(0, Ordering::Relaxed);
        self.stop_event_handlers().await;
        if let Err(error) = self.search.stop_background_crawler(&self.client_id).await {
            tracing::warn!(
                client_id = %self.client_id,
                "Failed to stop search crawler: {error:#}"
            );
        }
    }

    pub(super) async fn suspend_product_observers(&self) {
        self.notifications_live.store(false, Ordering::Relaxed);
        self.notification_live_since_ms.store(0, Ordering::Relaxed);
        if let Err(error) = self.search.stop_background_crawler(&self.client_id).await {
            tracing::warn!(
                client_id = %self.client_id,
                "Failed to suspend search crawler while sync is unavailable: {error:#}"
            );
        }
    }

    pub(super) async fn observe(self: Arc<Self>, mut shutdown: watch::Receiver<bool>) {
        self.observing.store(true, Ordering::Release);
        if let Err(error) = self.observe_inner(&mut shutdown).await {
            tracing::warn!(
                client_id = %self.client_id,
                "Room-list product observer stopped unexpectedly: {error:#}"
            );
        }
        self.stop_observing().await;
    }

    async fn observe_inner(&self, shutdown: &mut watch::Receiver<bool>) -> Result<()> {
        let mut hidden_changed = self.session.subscribe_hidden_vault_rooms();
        let mut last_hidden_ids = self.session.hidden_vault_room_ids();
        self.prune_non_joined_subscriptions().await;
        let notification_settings = self.session.client.notification_settings().await;
        let mut notification_settings_changes = notification_settings.subscribe_to_changes();
        let notification_modes_debounce = tokio::time::sleep(Duration::ZERO);
        tokio::pin!(notification_modes_debounce);
        let mut notification_modes_dirty = false;
        let mut last_deferred_retry = None;
        let mut deferred_retries = tokio::task::JoinSet::new();
        let mut room_list_entries = Vector::new();
        let mut refreshed_spaces_after_initial_sync = false;
        self.notifications_live.store(false, Ordering::Relaxed);
        self.notification_live_since_ms.store(0, Ordering::Relaxed);

        if let Some(own_id) = self.session.client.user_id() {
            self.events.emit(AppEvent::PresenceChanged {
                client_id: self.client_id.clone(),
                user_id: own_id.to_string(),
                presence: crate::models::member::MemberPresence::Online,
            });
        }

        let all_rooms = self.room_list.all_rooms().await?;
        let mut loading_state = all_rooms.loading_state();
        let mut room_list_state = self.room_list.state();
        let _ = room_list_state.next_now();
        let mut room_list_load_state =
            load_state_from_room_list_loading_state(loading_state.next_now());
        self.set_room_list_status(room_list_status_from_load_state(
            &room_list_load_state,
            self.visible_room_list_entry_count(&room_list_entries),
        ));
        let (entries_stream, entries_controller) =
            all_rooms.entries_with_dynamic_adapters(ROOM_LIST_OBSERVER_PAGE_SIZE);
        if !entries_controller.set_filter(Box::new(filters::new_filter_all(vec![
            Box::new(|room: &RoomListItem| {
                matches!(room.state(), RoomState::Joined | RoomState::Invited)
            }),
            Box::new(filters::new_filter_deduplicate_versions()),
        ]))) {
            tracing::warn!("Room-list entries stream was dropped before filter configuration");
        }

        pin_mut!(entries_stream);

        loop {
            tokio::select! {
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        deferred_retries.shutdown().await;
                        return Ok(());
                    }
                }
                changed = hidden_changed.changed() => {
                    if changed.is_err() {
                        deferred_retries.shutdown().await;
                        return Ok(());
                    }
                    self.reconcile_hidden_vault_rooms(&mut last_hidden_ids).await;
                    self.set_room_list_status(room_list_status_from_load_state(
                        &room_list_load_state,
                        self.visible_room_list_entry_count(&room_list_entries),
                    ));
                }
                state = room_list_state.next() => {
                    let Some(state) = state else {
                        return Ok(());
                    };
                    match state {
                        NativeRoomListState::SettingUp | NativeRoomListState::Recovering => {
                            self.handle_successful_sync_cycle(
                                &room_list_entries,
                                &mut last_deferred_retry,
                                &mut deferred_retries,
                            );
                        }
                        NativeRoomListState::Running => {
                            self.handle_successful_sync_cycle(
                                &room_list_entries,
                                &mut last_deferred_retry,
                                &mut deferred_retries,
                            );

                            if !refreshed_spaces_after_initial_sync {
                                self.refresh_space_list_entries(&room_list_entries).await;
                                refreshed_spaces_after_initial_sync = true;
                            }
                        }
                        NativeRoomListState::Init
                        | NativeRoomListState::Error { .. }
                        | NativeRoomListState::Terminated { .. } => { deferred_retries.abort_all(); }
                    }
                }
                diffs = entries_stream.next() => {
                    let Some(diffs) = diffs else {
                        return Ok(());
                    };
                    self.handle_room_list_diffs(
                        diffs,
                        &mut room_list_entries,
                    )
                    .await;
                    self.set_room_list_status(room_list_status_from_load_state(
                        &room_list_load_state,
                        self.visible_room_list_entry_count(&room_list_entries),
                    ));
                }
                state = loading_state.next() => {
                    if let Some(state) = state {
                        room_list_load_state =
                            load_state_from_room_list_loading_state(state);
                        self.set_room_list_status(room_list_status_from_load_state(
                            &room_list_load_state,
                            self.visible_room_list_entry_count(&room_list_entries),
                        ));
                    } else {
                        return Ok(());
                    }
                }
                settings_change = notification_settings_changes.recv() => {
                    match settings_change {
                        Ok(()) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            notification_modes_debounce
                                .as_mut()
                                .reset(tokio::time::Instant::now() + NOTIFICATION_MODES_DEBOUNCE);
                            notification_modes_dirty = true;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            notification_settings_changes = notification_settings.subscribe_to_changes();
                        }
                    }
                }
                () = &mut notification_modes_debounce, if notification_modes_dirty => {
                    notification_modes_dirty = false;
                    self.events.emit(AppEvent::RoomNotificationModesChanged {
                        client_id: self.client_id.clone(),
                    });
                }
            }
        }
    }

    fn handle_successful_sync_cycle(
        &self,
        room_list_entries: &Vector<RoomListItem>,
        last_deferred_retry: &mut Option<Instant>,
        deferred_retries: &mut tokio::task::JoinSet<()>,
    ) {
        self.events.emit(AppEvent::SyncCompleted {
            client_id: self.client_id.clone(),
        });

        if !self.notifications_live.swap(true, Ordering::Relaxed) {
            self.notification_live_since_ms
                .store(current_unix_time_ms(), Ordering::Relaxed);
            let rooms = room_list_entries
                .iter()
                .map(room_list_item_room)
                .filter(|room| {
                    !self.session.is_hidden_vault_room(room.room_id())
                        && !room.is_space()
                        && matches!(room.state(), RoomState::Joined | RoomState::Invited)
                        && room.encryption_state().is_encrypted()
                })
                .map(|room| SearchRoomInfo {
                    room_id: room.room_id().to_string(),
                    encryption: SearchRoomEncryption::Encrypted,
                })
                .collect();
            self.start_search_crawler(rooms);
        }

        let should_retry = last_deferred_retry
            .map(|last| last.elapsed() >= DEFERRED_SEARCH_RETRY_COOLDOWN)
            .unwrap_or(true);
        while deferred_retries.try_join_next().is_some() {}
        if should_retry && deferred_retries.is_empty() {
            *last_deferred_retry = Some(Instant::now());
            let search = self.search.clone();
            let client = self.session.client.clone();
            let client_id = self.client_id.clone();
            // Owned by observe_inner: dropping the observer aborts this work.
            // Network pacing must never hold up room-list/product updates.
            deferred_retries.spawn(async move {
                match search
                    .retry_deferred_events(client, client_id.clone())
                    .await
                {
                    Ok(resolved) if resolved > 0 => {
                        tracing::info!(
                            client_id,
                            resolved,
                            "Resolved deferred search events after native sync"
                        );
                    }
                    Ok(_) => {}
                    Err(error) => tracing::warn!(
                        client_id,
                        "Failed to retry deferred search events: {error:#}"
                    ),
                }
            });
        }
    }

    async fn handle_room_list_diffs(
        &self,
        diffs: Vec<VectorDiff<RoomListItem>>,
        current_entries: &mut Vector<RoomListItem>,
    ) {
        let initial: HashSet<(String, bool)> = current_entries
            .iter()
            .map(room_list_item_id_and_kind)
            .collect();
        let mut candidate_removals = Vec::new();
        let mut updates = Vec::new();
        for diff in diffs {
            candidate_removals.extend(room_list_diff_removals(&diff, current_entries));
            updates.extend(room_list_diff_updates(&diff));
            diff.apply(current_entries);
        }

        let remaining: HashSet<(String, bool)> = current_entries
            .iter()
            .map(room_list_item_id_and_kind)
            .collect();
        let mut emitted_removals = HashSet::new();
        let mut evicted_room_ids = Vec::new();
        for entry in candidate_removals {
            if initial.contains(&entry)
                && !remaining.contains(&entry)
                && emitted_removals.insert(entry.clone())
            {
                if let Ok(room_id) = OwnedRoomId::try_from(entry.0.as_str()) {
                    evicted_room_ids.push(room_id);
                }
                self.emit_room_or_space_list_entry_removed(entry.0, entry.1);
            }
        }
        if !evicted_room_ids.is_empty() {
            self.evict_room_subscriptions(&evicted_room_ids).await;
        }

        let active_updates = updates
            .into_iter()
            .filter(|room| remaining.contains(&(room.room_id().to_string(), room.is_space())))
            .collect();
        self.handle_room_list_entry_updates(active_updates).await;
    }

    async fn refresh_space_list_entries(&self, entries: &Vector<RoomListItem>) {
        let spaces = entries
            .iter()
            .map(room_list_item_room)
            .filter(|room| room.is_space())
            .collect();
        self.handle_room_list_entry_updates(spaces).await;
    }

    fn emit_room_or_space_list_entry_removed(&self, room_id: String, was_space: bool) {
        if was_space {
            self.events.emit(AppEvent::SpaceListEntryRemoved {
                client_id: self.client_id.clone(),
                space_id: room_id,
            });
        } else {
            self.events.emit(AppEvent::RoomListEntryRemoved {
                client_id: self.client_id.clone(),
                room_id,
            });
        }
    }

    async fn emit_room_or_space_list_entry_updated(&self, room: Room) {
        let room_id = room.room_id().to_owned();
        if self.session.is_hidden_vault_room(&room_id) {
            return;
        }
        if room.is_space() {
            let space = SpaceHandle::from_matrix_room(&self.client_id, room)
                .summary()
                .await;
            if self.session.is_hidden_vault_room(&room_id) {
                return;
            }
            self.events.emit(AppEvent::SpaceListEntryUpdated { space });
        } else {
            let room = RoomHandle::from_matrix_room(&self.client_id, room)
                .local_summary()
                .await;
            if self.session.is_hidden_vault_room(&room_id) {
                return;
            }
            self.events.emit(AppEvent::RoomListEntryUpdated { room });
        }
    }

    async fn register_latest_event_updates(&self, room: &Room) {
        let Some(latest_events) = self.session.client.latest_events().await else {
            return;
        };
        if let Err(error) = latest_events.listen_to_room(room.room_id()).await {
            tracing::warn!(
                client_id = %self.client_id,
                room_id = %room.room_id(),
                "Failed to register room for SDK latest-event updates: {error}"
            );
        }
    }

    async fn handle_room_list_entry_updates(&self, rooms: Vec<Room>) {
        let mut seen_room_ids = HashSet::new();
        let mut search_crawl_rooms = Vec::new();
        let mut evicted_room_ids = Vec::new();
        for room in rooms {
            let room_id = room.room_id().to_owned();
            if !seen_room_ids.insert(room_id.to_string()) {
                continue;
            }
            if self.session.is_hidden_vault_room(&room_id) {
                evicted_room_ids.push(room_id);
                continue;
            }

            if room.is_space() {
                if !matches!(room.state(), RoomState::Joined | RoomState::Invited) {
                    evicted_room_ids.push(room_id.clone());
                    self.emit_room_or_space_list_entry_removed(room_id.to_string(), true);
                    continue;
                }
                self.emit_room_or_space_list_entry_updated(room).await;
                continue;
            }

            if matches!(room.state(), RoomState::Joined | RoomState::Invited) {
                self.register_latest_event_updates(&room).await;
                if self.session.is_hidden_vault_room(&room_id) {
                    evicted_room_ids.push(room_id);
                    continue;
                }

                if room.encryption_state().is_encrypted() {
                    search_crawl_rooms.push(SearchRoomInfo {
                        room_id: room_id.to_string(),
                        encryption: SearchRoomEncryption::Encrypted,
                    });
                }

                self.emit_room_or_space_list_entry_updated(room).await;
            } else {
                evicted_room_ids.push(room_id.clone());
                self.emit_room_or_space_list_entry_removed(room_id.to_string(), room.is_space());
            }
        }

        if !evicted_room_ids.is_empty() {
            self.evict_room_subscriptions(&evicted_room_ids).await;
        }
        self.start_search_crawler(search_crawl_rooms);
    }

    fn start_search_crawler(&self, rooms: Vec<SearchRoomInfo>) {
        if !rooms.is_empty()
            && let Err(error) = self.search.start_background_crawler(
                self.session.client.clone(),
                self.client_id.clone(),
                rooms,
            )
        {
            tracing::warn!(
                client_id = %self.client_id,
                "Failed to start search crawler: {error:#}"
            );
        }
    }
}

fn room_list_item_room(item: &RoomListItem) -> Room {
    item.clone().into_inner()
}

fn room_list_item_id_and_kind(item: &RoomListItem) -> (String, bool) {
    (item.room_id().to_string(), item.is_space())
}

fn room_list_diff_updates(diff: &VectorDiff<RoomListItem>) -> Vec<Room> {
    match diff {
        VectorDiff::Append { values } | VectorDiff::Reset { values } => {
            values.iter().map(room_list_item_room).collect()
        }
        VectorDiff::PushFront { value }
        | VectorDiff::PushBack { value }
        | VectorDiff::Insert { value, .. }
        | VectorDiff::Set { value, .. } => vec![room_list_item_room(value)],
        VectorDiff::Clear
        | VectorDiff::PopFront
        | VectorDiff::PopBack
        | VectorDiff::Remove { .. }
        | VectorDiff::Truncate { .. } => Vec::new(),
    }
}

fn room_list_diff_removals(
    diff: &VectorDiff<RoomListItem>,
    current_entries: &Vector<RoomListItem>,
) -> Vec<(String, bool)> {
    match diff {
        VectorDiff::Clear => current_entries
            .iter()
            .map(room_list_item_id_and_kind)
            .collect(),
        VectorDiff::PopFront => current_entries
            .front()
            .map(room_list_item_id_and_kind)
            .into_iter()
            .collect(),
        VectorDiff::PopBack => current_entries
            .back()
            .map(room_list_item_id_and_kind)
            .into_iter()
            .collect(),
        VectorDiff::Remove { index } => current_entries
            .get(*index)
            .map(room_list_item_id_and_kind)
            .into_iter()
            .collect(),
        VectorDiff::Truncate { length } => current_entries
            .iter()
            .skip(*length)
            .map(room_list_item_id_and_kind)
            .collect(),
        VectorDiff::Set { index, value } => {
            let Some(previous) = current_entries.get(*index) else {
                return Vec::new();
            };
            if previous.room_id() == value.room_id() {
                Vec::new()
            } else {
                vec![room_list_item_id_and_kind(previous)]
            }
        }
        VectorDiff::Reset { values } => {
            let new_ids = values
                .iter()
                .map(|item| item.room_id().to_string())
                .collect::<HashSet<_>>();
            current_entries
                .iter()
                .filter(|item| !new_ids.contains(item.room_id().as_str()))
                .map(room_list_item_id_and_kind)
                .collect()
        }
        VectorDiff::Append { .. }
        | VectorDiff::PushFront { .. }
        | VectorDiff::PushBack { .. }
        | VectorDiff::Insert { .. } => Vec::new(),
    }
}

#[cfg(test)]
mod room_list_tests;
