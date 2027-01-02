//! matrix-sdk-ui Timeline manager.
//!
//! Opens a per-room `Timeline` subscription that feeds chronological,
//! fully-resolved diff updates to the frontend via `AppEvent::TimelineUpdate`.
//! This replaces raw `room.messages()` pulls for rooms actively open in the UI.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;

use crate::error::Result;
use futures_util::{
    FutureExt, StreamExt,
    future::{Either, Shared},
    stream,
};
use matrix_sdk::Room as MatrixRoom;
use matrix_sdk::ruma::OwnedEventId;
use matrix_sdk_ui::timeline::{
    TimelineEventFocusThreadMode, TimelineFocus, TimelineReadReceiptTracking,
};
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::{
    TimelinePaginationReason, TimelineScope, TimelineView, WarmRoomIntentResult,
};

use crate::background_budget::ForegroundPreemptionGate;
use crate::event_bus::EventBus;
use crate::room::{RoomUploadedAttachment, build_uploaded_attachment_content};
use crate::search::SearchIndexService;
use crate::subscription::{Subscription, SubscriptionShutdown};
use crate::timeline::{
    LocalSendFailureAction, LocalSendFailureResolutionResult, LocalSendFailureScope,
    TimelineEventData, TimelineEventReadReceipts, TimelineItemData,
};

mod client_boundary;
mod converted;
mod edit_validation;
mod generation_registry;
mod keyed_locks;
#[cfg(test)]
mod lifecycle_tests;
mod live_handover;
mod projection;
mod read_receipts;
mod receipts;
pub(crate) use receipts::{
    cached_order as cached_event_order, mark_room_as_read_for_room, send_fully_read_marker_for_room,
};
#[cfg(test)]
mod regression_tests;
mod reply_details;
mod sdk_adapter;
mod send_failure;
mod send_remediation;
mod session;
mod thread_actions;
mod thread_root;
mod thread_send;
mod thread_submission;
pub use thread_send::ThreadSubmission;
#[cfg(test)]
#[path = "timeline_manager/timeline_manager_tests.rs"]
mod timeline_manager_tests;
mod update_sink;
mod warm_pool;
use edit_validation::validate_text_message_edit_target;
use generation_registry::{
    TimelineActiveToken, TimelineGenerationRegistry, TimelineGenerationReservation, TimelineKey,
};
use projection::TimelineProjection;
pub(crate) use sdk_adapter::timeline_event_filter;
use sdk_adapter::{
    SdkTimelineItemMapper, SdkTimelineMirror, SdkVisibleEventSnapshot, SenderProfileMap,
    ThreadRelations, invalidate_cached_member_profiles_for_live_diffs,
    resolve_missing_sender_profiles, sdk_visible_event_snapshot, timeline_boundary_item_ids,
    timeline_item_id_scope,
};
use send_remediation::SendRemediationService;
use session::{
    ProjectionBarrierRequests, ProjectionDriverEvent, TimelineProjectionBarrier, TimelineSession,
    TimelineSessionHandle, projection_updates,
};
use update_sink::{TimelineIndexWorker, TimelineUpdateSink};
use warm_pool::{MAX_WARM_ITEMS, WarmPoolLane, WarmTimelinePool};

/// Cache/warming tier observed when opening a room timeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WarmHitTier {
    Cold,
    Tier0Sub,
    Tier1Cache,
    Tier2Visited,
    Tier2Predictive,
    Tier2Intent,
}

impl WarmHitTier {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cold => "cold",
            Self::Tier0Sub => "tier0_sub",
            Self::Tier1Cache => "tier1_cache",
            Self::Tier2Visited => "tier2_visited",
            Self::Tier2Predictive => "tier2_predictive",
            Self::Tier2Intent => "tier2_intent",
        }
    }
}

/// Pre-open warming state captured before updating active-room subscriptions so
/// `open_timeline_with_focus` can classify `warm_hit_tier` and update space
/// warming visit telemetry accurately.
#[derive(Clone, Default)]
pub struct TimelineOpenWarmContext {
    pub was_tier0_subscribed: bool,
    pub was_tier1_cached: bool,
    pub space_warming: Option<Arc<crate::space_warming::SpaceWarmCoordinator>>,
}

/// Initial timeline state plus the live subscription handle.
pub struct TimelineOpen {
    pub view: TimelineView,
    pub initial_items: Vec<TimelineItemData>,
    pub initial_events: Vec<TimelineEventData>,
    pub hit_start: bool,
    pub fully_read_event_id: Option<String>,
    pub is_marked_unread: bool,
    pub read_receipts: HashMap<String, TimelineEventReadReceipts>,
    pub generation: u64,
    pub warm_hit_tier: WarmHitTier,
    pub subscription: Subscription,
}

/// Opaque generation reservation created before any awaited open preparation.
pub struct TimelineOpenReservation {
    inner: TimelineGenerationReservation<TimelineSession>,
}

#[derive(Debug, Clone, Copy)]
pub enum TimelinePaginationDirection {
    Backward,
    Forward,
}

#[derive(Debug, Clone, Copy)]
pub struct TimelinePaginationRequestOptions {
    pub limit: u16,
    pub reason: TimelinePaginationReason,
    pub include_state_events: bool,
}

impl TimelinePaginationRequestOptions {
    pub fn with_limit(limit: u16) -> Self {
        Self {
            limit,
            reason: TimelinePaginationReason::Wheel,
            include_state_events: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TimelinePaginationMetadata {
    pub view: TimelineView,
    pub direction: TimelinePaginationDirection,
    pub hit_boundary: bool,
    pub visible_items_added: u32,
    pub scan_budget_exhausted: bool,
    pub requested_limit: u16,
    pub item_count_before: u32,
    pub item_count_after: u32,
    pub first_item_id_before: Option<String>,
    pub first_item_id_after: Option<String>,
    pub last_item_id_before: Option<String>,
    pub last_item_id_after: Option<String>,
    pub generation: u64,
}

pub struct TimelineMessageEdit<'a> {
    pub target_event_id: &'a str,
    pub body: &'a str,
    pub formatted_body: Option<&'a str>,
    pub mentioned_user_ids: &'a [String],
    pub previous_mentioned_user_ids: &'a [String],
}

const DEFAULT_TIMELINE_PAGINATION_LIMIT: u16 = 50;
const MAX_TIMELINE_PAGINATION_LIMIT: u16 = 100;
const MAX_ROOM_BACKWARD_HIDDEN_PAGE_ATTEMPTS_VIEWPORT_FILL: usize = 4;
const MAX_ROOM_BACKWARD_HIDDEN_PAGE_ATTEMPTS_INTERACTIVE: usize = 8;
const ROOM_BACKWARD_SCAN_BUDGET_VIEWPORT_FILL: Duration = Duration::from_millis(400);
const ROOM_BACKWARD_SCAN_BUDGET_INTERACTIVE: Duration = Duration::from_millis(1_200);
const INTENT_WARM_RECENT_EVENT_SCAN_LIMIT: usize = 15;
const INTENT_WARM_MAX_SENDER_AVATARS: usize = 12;
const VOIP_ROOM_TYPE: &str = "org.matrix.msc3417.call";

type IntentBuildFuture =
    Shared<Pin<Box<dyn Future<Output = Option<Arc<matrix_sdk_ui::timeline::Timeline>>> + Send>>>;

#[cfg(test)]
type IntentBuildHook = Arc<dyn Fn(&str) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

struct InFlightIntent {
    id: u64,
    key: TimelineKey,
    cancel: CancellationToken,
    adopted: Arc<AtomicBool>,
    future: IntentBuildFuture,
}

#[derive(Default)]
struct InFlightIntentState {
    next_id: u64,
    current: Option<InFlightIntent>,
}

enum IntentSlotAcquisition {
    Started {
        slot_id: u64,
        cancel: CancellationToken,
        adopted: Arc<AtomicBool>,
        future: IntentBuildFuture,
        invalidation_seq: u64,
    },
    Coalesced {
        future: IntentBuildFuture,
    },
}

struct InFlightIntentGuard<'a> {
    slot: &'a parking_lot::Mutex<InFlightIntentState>,
    slot_id: u64,
    disarmed: bool,
}

impl InFlightIntentGuard<'_> {
    fn complete(mut self) {
        self.disarmed = true;
        let mut state = self.slot.lock();
        if state
            .current
            .as_ref()
            .is_some_and(|intent| intent.id == self.slot_id)
        {
            state.current = None;
        }
    }
}

impl Drop for InFlightIntentGuard<'_> {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        let cancelled = {
            let mut state = self.slot.lock();
            if state
                .current
                .as_ref()
                .is_some_and(|intent| intent.id == self.slot_id)
            {
                state.current.take()
            } else {
                None
            }
        };
        if let Some(intent) = cancelled {
            intent.cancel.cancel();
        }
    }
}

fn is_intent_warm_eligible_room(room: &MatrixRoom) -> bool {
    room.state() == matrix_sdk::RoomState::Joined
        && !room.is_space()
        && !room.encryption_state().is_unknown()
        && room.room_type().as_ref().map(|rt| rt.as_str()) != Some(VOIP_ROOM_TYPE)
}

fn collect_recent_sender_avatar_urls(
    items: &matrix_sdk_ui::eyeball_im::Vector<Arc<matrix_sdk_ui::timeline::TimelineItem>>,
    max_avatars: usize,
) -> Vec<String> {
    if max_avatars == 0 {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut urls = Vec::new();
    let mut scanned_events = 0usize;

    for item in items.iter().rev() {
        let Some(event) = item.as_event() else {
            continue;
        };
        if sdk_adapter::should_hide_sdk_content(event.content()) {
            continue;
        }
        scanned_events += 1;
        if let matrix_sdk_ui::timeline::TimelineDetails::Ready(profile) = event.sender_profile()
            && let Some(url) = profile
                .avatar_url
                .as_ref()
                .and_then(|url| crate::media::validated_mxc(url.as_str()))
            && seen.insert(url.to_owned())
        {
            urls.push(url.to_owned());
            if urls.len() >= max_avatars {
                break;
            }
        }
        if scanned_events >= INTENT_WARM_RECENT_EVENT_SCAN_LIMIT {
            break;
        }
    }

    urls
}

async fn build_local_intent_timeline(
    room: MatrixRoom,
    cancel: CancellationToken,
    #[cfg(test)] hook: Option<IntentBuildHook>,
) -> Option<Arc<matrix_sdk_ui::timeline::Timeline>> {
    if cancel.is_cancelled() || !is_intent_warm_eligible_room(&room) {
        return None;
    }

    let client = room.client();
    let _room_cache_guard = if let Some(event_cache) = client.event_cache() {
        tokio::select! {
            biased;
            () = cancel.cancelled() => return None,
            res = event_cache.room(room.room_id()) => res.ok(),
        }
    } else {
        None
    };

    #[cfg(test)]
    if let Some(hook) = hook {
        tokio::select! {
            biased;
            () = cancel.cancelled() => return None,
            () = hook(room.room_id().as_str()) => {}
        }
    }

    let build_fut = Box::pin(
        matrix_sdk_ui::timeline::TimelineBuilder::new(&room)
            .with_focus(TimelineFocus::Live {
                hide_threaded_events: true,
            })
            .event_filter(sdk_adapter::timeline_event_filter)
            .track_read_marker_and_receipts(TimelineReadReceiptTracking::MessageLikeEvents)
            .build(),
    );

    let timeline = tokio::select! {
        biased;
        () = cancel.cancelled() => return None,
        res = build_fut => match res {
            Ok(timeline) => timeline,
            Err(error) => {
                tracing::debug!(
                    room_id = %room.room_id(),
                    %error,
                    "Ignoring local intent timeline warm failure"
                );
                return None;
            }
        },
    };

    if cancel.is_cancelled() || !is_intent_warm_eligible_room(&room) {
        return None;
    }

    Some(Arc::new(timeline))
}

#[derive(Clone, Default)]
struct TimelineOpenOptions {
    force_refresh: bool,
    include_events: bool,
    warm_context: TimelineOpenWarmContext,
}

/// Manages live `Timeline` subscriptions for open rooms.
pub struct TimelineManager {
    sessions: Arc<TimelineGenerationRegistry<TimelineSession>>,
    warm_pool: Arc<WarmTimelinePool<Arc<matrix_sdk_ui::timeline::Timeline>>>,
    in_flight_intent: parking_lot::Mutex<InFlightIntentState>,
    #[cfg(test)]
    intent_build_hook: parking_lot::Mutex<Option<IntentBuildHook>>,
    #[cfg(test)]
    foreground_builds_started: AtomicUsize,
    send_remediation: SendRemediationService,
    thread_submissions: keyed_locks::KeyedLocks<uuid::Uuid>,
    pin_edits: keyed_locks::KeyedLocks<matrix_sdk::ruma::OwnedRoomId>,
    events: Arc<EventBus>,
    foreground_gate: Arc<ForegroundPreemptionGate>,
    index_worker: TimelineIndexWorker,
}

impl Drop for TimelineManager {
    fn drop(&mut self) {
        if let Some(intent) = self.in_flight_intent.get_mut().current.take() {
            intent.cancel.cancel();
        }
    }
}

impl TimelineManager {
    pub fn new(events: Arc<EventBus>, search: Arc<SearchIndexService>) -> Self {
        let foreground_gate = search.background_budget().foreground_gate().clone();
        Self::new_with_foreground_gate(events, search, foreground_gate)
    }

    pub fn new_with_foreground_gate(
        events: Arc<EventBus>,
        search: Arc<SearchIndexService>,
        foreground_gate: Arc<ForegroundPreemptionGate>,
    ) -> Self {
        let sessions = Arc::new(TimelineGenerationRegistry::new());
        Self {
            send_remediation: SendRemediationService::new(sessions.clone()),
            warm_pool: WarmTimelinePool::with_defaults(),
            in_flight_intent: parking_lot::Mutex::new(InFlightIntentState::default()),
            #[cfg(test)]
            intent_build_hook: parking_lot::Mutex::new(None),
            #[cfg(test)]
            foreground_builds_started: AtomicUsize::new(0),
            thread_submissions: Default::default(),
            pin_edits: Default::default(),
            sessions,
            events,
            foreground_gate,
            index_worker: TimelineIndexWorker::new(search),
        }
    }

    /// Borrow the shared foreground preemption gate.
    pub fn foreground_gate(&self) -> &Arc<ForegroundPreemptionGate> {
        &self.foreground_gate
    }

    /// Evict all warm detached room timelines owned by `client_id`.
    pub fn evict_client(&self, client_id: &str) {
        self.cancel_in_flight_intent_matching(|key| key.client_id() == client_id);
        self.warm_pool.evict_client(client_id);
    }

    /// Evict all Space-Predictive warm timelines owned by `client_id` without
    /// disturbing the visited or hover-intent lanes.
    pub fn evict_predictive_for_client(&self, client_id: &str) {
        self.warm_pool.evict_predictive_for_client(client_id);
    }

    /// Evict a single room across all warm lanes and cancel any matching
    /// in-flight intent warm.
    pub fn evict_room(&self, client_id: &str, room_id: &str) {
        self.cancel_in_flight_intent_matching(|key| {
            key.client_id() == client_id && key.room_id() == room_id
        });
        self.warm_pool.evict_room(client_id, room_id);
    }

    /// Returns `true` if a detached warm live timeline is currently parked for
    /// `(client_id, room_id)` in any lane.
    pub fn has_warm_timeline(&self, client_id: &str, room_id: &str) -> bool {
        self.warm_pool
            .peek_cloned(&TimelineKey::new(client_id, room_id))
            .is_some()
    }

    /// Returns `true` if any Space-Predictive warm timeline is parked for `client_id`.
    pub fn has_predictive_for_client(&self, client_id: &str) -> bool {
        self.warm_pool.has_predictive_for_client(client_id)
    }

    /// Read up to `max_avatars` distinct `mxc://` sender avatar URLs from an
    /// already-warm timeline without performing network I/O or mutating pool state.
    pub(crate) async fn warm_timeline_sender_avatars(
        &self,
        client_id: &str,
        room_id: &str,
        max_avatars: usize,
    ) -> Vec<String> {
        let key = TimelineKey::new(client_id, room_id);
        let Some(timeline) = self.warm_pool.peek_cloned(&key) else {
            return Vec::new();
        };
        let items = timeline.items().await;
        collect_recent_sender_avatar_urls(&items, max_avatars)
    }

    /// Proactively build a detached live `Timeline` strictly outside
    /// `TimelineGenerationRegistry` and park it into the Space-Predictive lane
    /// fenced with `invalidation_seq`.
    ///
    /// Returns `true` only when a fresh timeline was built and parked.
    pub(crate) async fn prewarm_matrix_live_timeline(
        &self,
        client_id: &str,
        room: MatrixRoom,
        cancel: CancellationToken,
    ) -> bool {
        if cancel.is_cancelled() || !is_intent_warm_eligible_room(&room) {
            return false;
        }
        let key = TimelineKey::new(client_id, room.room_id().as_str());
        if self.sessions.active_generation(&key).is_some()
            || self.warm_pool.peek_cloned(&key).is_some()
        {
            return false;
        }
        let intent_building_same_room = self
            .in_flight_intent
            .lock()
            .current
            .as_ref()
            .is_some_and(|intent| intent.key == key && !intent.cancel.is_cancelled());
        if intent_building_same_room {
            return false;
        }

        let invalidation_seq = self.warm_pool.current_invalidation_seq();
        #[cfg(test)]
        let hook = self.intent_build_hook.lock().clone();
        let Some(timeline) = build_local_intent_timeline(
            room.clone(),
            cancel.clone(),
            #[cfg(test)]
            hook,
        )
        .await
        else {
            return false;
        };

        let items = tokio::select! {
            biased;
            () = cancel.cancelled() => return false,
            items = timeline.items() => items,
        };

        if cancel.is_cancelled()
            || !is_intent_warm_eligible_room(&room)
            || self.sessions.active_generation(&key).is_some()
            || items.len() > MAX_WARM_ITEMS
        {
            return false;
        }

        self.warm_pool
            .park_predictive_if_uninvalidated(key, timeline, invalidation_seq)
    }

    fn cancel_in_flight_intent_matching(&self, predicate: impl FnOnce(&TimelineKey) -> bool) {
        let cancelled = {
            let mut state = self.in_flight_intent.lock();
            if state
                .current
                .as_ref()
                .is_some_and(|intent| predicate(&intent.key))
            {
                state.current.take()
            } else {
                None
            }
        };
        if let Some(intent) = cancelled {
            intent.cancel.cancel();
        }
    }

    fn take_or_cancel_in_flight_intent(
        &self,
        key: &TimelineKey,
        can_adopt: bool,
    ) -> Option<IntentBuildFuture> {
        let slot = self.in_flight_intent.lock().current.take()?;
        if can_adopt && slot.key == *key {
            slot.adopted.store(true, Ordering::Release);
            Some(slot.future)
        } else {
            slot.cancel.cancel();
            None
        }
    }

    /// Speculatively warm a single joined text room strictly from local SQLite
    /// state into the dedicated 1-room intent slot.
    ///
    /// Never touches `TimelineGenerationRegistry` and emits zero network calls.
    pub(crate) async fn warm_matrix_room_intent(
        &self,
        client_id: &str,
        room: MatrixRoom,
    ) -> WarmRoomIntentResult {
        if !is_intent_warm_eligible_room(&room) {
            return WarmRoomIntentResult::skipped();
        }

        let key = TimelineKey::new(client_id, room.room_id().as_str());
        if self.sessions.active_generation(&key).is_some() {
            return WarmRoomIntentResult::skipped();
        }

        if let Some(warm_timeline) = self.warm_pool.peek_cloned(&key) {
            self.cancel_in_flight_intent_matching(|existing| existing != &key);
            let items = warm_timeline.items().await;
            return WarmRoomIntentResult {
                warmed: false,
                sender_avatar_urls: collect_recent_sender_avatar_urls(
                    &items,
                    INTENT_WARM_MAX_SENDER_AVATARS,
                ),
            };
        }

        let acquisition = {
            let mut state = self.in_flight_intent.lock();
            if let Some(existing) = state.current.as_ref()
                && existing.key == key
                && !existing.cancel.is_cancelled()
            {
                IntentSlotAcquisition::Coalesced {
                    future: existing.future.clone(),
                }
            } else {
                let displaced = state.current.take();
                let invalidation_seq = self.warm_pool.current_invalidation_seq();
                state.next_id = state.next_id.saturating_add(1);
                let slot_id = state.next_id;
                let cancel = CancellationToken::new();
                let adopted = Arc::new(AtomicBool::new(false));
                let build_room = room.clone();
                let build_cancel = cancel.clone();
                #[cfg(test)]
                let hook = self.intent_build_hook.lock().clone();
                let future: IntentBuildFuture = async move {
                    build_local_intent_timeline(
                        build_room,
                        build_cancel,
                        #[cfg(test)]
                        hook,
                    )
                    .await
                }
                .boxed()
                .shared();
                state.current = Some(InFlightIntent {
                    id: slot_id,
                    key: key.clone(),
                    cancel: cancel.clone(),
                    adopted: Arc::clone(&adopted),
                    future: future.clone(),
                });
                drop(state);
                if let Some(previous) = displaced {
                    previous.cancel.cancel();
                }
                IntentSlotAcquisition::Started {
                    slot_id,
                    cancel,
                    adopted,
                    future,
                    invalidation_seq,
                }
            }
        };

        match acquisition {
            IntentSlotAcquisition::Coalesced { future } => {
                let Some(timeline) = future.await else {
                    return WarmRoomIntentResult::skipped();
                };
                if self.sessions.active_generation(&key).is_some() {
                    return WarmRoomIntentResult::skipped();
                }
                let items = timeline.items().await;
                WarmRoomIntentResult {
                    warmed: false,
                    sender_avatar_urls: collect_recent_sender_avatar_urls(
                        &items,
                        INTENT_WARM_MAX_SENDER_AVATARS,
                    ),
                }
            }
            IntentSlotAcquisition::Started {
                slot_id,
                cancel,
                adopted,
                future,
                invalidation_seq,
            } => {
                let guard = InFlightIntentGuard {
                    slot: &self.in_flight_intent,
                    slot_id,
                    disarmed: false,
                };
                let built = future.await;
                let result = match built {
                    Some(timeline)
                        if !adopted.load(Ordering::Acquire) && !cancel.is_cancelled() =>
                    {
                        let items = timeline.items().await;
                        let sender_avatar_urls = collect_recent_sender_avatar_urls(
                            &items,
                            INTENT_WARM_MAX_SENDER_AVATARS,
                        );
                        let warmed = if !adopted.load(Ordering::Acquire)
                            && !cancel.is_cancelled()
                            && is_intent_warm_eligible_room(&room)
                            && self.sessions.active_generation(&key).is_none()
                            && items.len() <= MAX_WARM_ITEMS
                        {
                            self.warm_pool.park_intent_if_uninvalidated(
                                key,
                                timeline,
                                invalidation_seq,
                            )
                        } else {
                            false
                        };
                        WarmRoomIntentResult {
                            warmed,
                            sender_avatar_urls,
                        }
                    }
                    _ => WarmRoomIntentResult::skipped(),
                };
                guard.complete();
                result
            }
        }
    }

    /// Serialize replacements of the same room state, including edits by two local accounts.
    pub async fn set_room_pin(
        &self,
        handle: &crate::room::RoomHandle,
        event_id: &str,
        pinned: bool,
    ) -> Result<Vec<String>> {
        let event_id = <&matrix_sdk::ruma::EventId>::try_from(event_id)?;
        let _guard = self
            .pin_edits
            .lock(handle.matrix_room().room_id().to_owned())
            .await;
        handle.timeline().set_room_pin(event_id, pinned).await
    }

    /// Open a Timeline subscription for the given room.
    ///
    /// Returns the initial list of events in **chronological** order so the
    /// caller can populate the store immediately. After this, diffs are
    /// streamed via `AppEvent::TimelineUpdate`.
    pub async fn open_timeline(
        &self,
        client_id: &str,
        room: MatrixRoom,
        own_user_id: String,
    ) -> Result<TimelineOpen> {
        self.open_timeline_with_force_refresh(client_id, room, own_user_id, false)
            .await
    }

    pub async fn open_timeline_with_force_refresh(
        &self,
        client_id: &str,
        room: MatrixRoom,
        own_user_id: String,
        force_refresh: bool,
    ) -> Result<TimelineOpen> {
        let reservation = self.reserve_timeline(client_id, room.room_id().as_str());
        self.open_reserved_matrix_timeline(reservation, room, own_user_id, force_refresh)
            .await
    }

    pub async fn open_scoped_timeline(
        &self,
        client_id: &str,
        room: MatrixRoom,
        own_user_id: String,
        scope: TimelineScope,
        parent_generation: u64,
    ) -> Result<TimelineOpen> {
        let reservation = self.reserve_thread(
            TimelineView::scoped(client_id, room.room_id().as_str(), scope),
            parent_generation,
        )?;
        self.open_reserved_matrix_timeline(reservation, room, own_user_id, false)
            .await
    }

    /// Reserve ordering authority before any awaited timeline preparation.
    pub fn reserve_timeline(&self, client_id: &str, room_id: &str) -> TimelineOpenReservation {
        TimelineOpenReservation {
            inner: self.sessions.reserve(TimelineView::new(client_id, room_id)),
        }
    }

    /// The invoking room generation must still own the view when the SDK open installs.
    pub fn reserve_thread(
        &self,
        view: TimelineView,
        parent_generation: u64,
    ) -> Result<TimelineOpenReservation> {
        let TimelineScope::Thread { root_event_id } = &view.scope else {
            return Err(crate::error::CoreError::msg("Expected thread scope"));
        };
        let _: OwnedEventId = root_event_id.parse()?;
        let inner = self
            .sessions
            .reserve_thread(view, parent_generation)
            .ok_or_else(|| crate::error::CoreError::msg("Invoking room timeline was superseded"))?;
        Ok(TimelineOpenReservation { inner })
    }

    async fn open_reserved_matrix_timeline(
        &self,
        reservation: TimelineOpenReservation,
        room: MatrixRoom,
        own_user_id: String,
        force_refresh: bool,
    ) -> Result<TimelineOpen> {
        self.open_reserved_matrix_timeline_with_events(
            reservation,
            room,
            own_user_id,
            force_refresh,
            true,
            TimelineOpenWarmContext::default(),
        )
        .await
    }

    async fn open_reserved_matrix_timeline_with_events(
        &self,
        reservation: TimelineOpenReservation,
        room: MatrixRoom,
        own_user_id: String,
        force_refresh: bool,
        include_events: bool,
        warm_context: TimelineOpenWarmContext,
    ) -> Result<TimelineOpen> {
        let focus = match &reservation.inner.key().scope {
            TimelineScope::Room => TimelineFocus::Live {
                hide_threaded_events: true,
            },
            TimelineScope::Thread { root_event_id } => TimelineFocus::Thread {
                thread_id: root_event_id.parse()?,
            },
        };
        Box::pin(self.open_timeline_with_focus_and_options(
            reservation,
            room,
            own_user_id,
            focus,
            None,
            TimelineOpenOptions {
                force_refresh,
                include_events,
                warm_context,
            },
        ))
        .await
    }

    /// Open a Timeline subscription centered around a specific event.
    pub async fn open_timeline_around_event(
        &self,
        client_id: &str,
        room: MatrixRoom,
        own_user_id: String,
        event_id: &str,
        num_context_events: u16,
    ) -> Result<TimelineOpen> {
        let reservation = self.reserve_timeline(client_id, room.room_id().as_str());
        self.open_reserved_matrix_timeline_around_event(
            reservation,
            room,
            own_user_id,
            event_id,
            num_context_events,
        )
        .await
    }

    async fn open_reserved_matrix_timeline_around_event(
        &self,
        reservation: TimelineOpenReservation,
        room: MatrixRoom,
        own_user_id: String,
        event_id: &str,
        num_context_events: u16,
    ) -> Result<TimelineOpen> {
        let target: OwnedEventId = event_id.parse()?;
        self.open_timeline_with_focus(
            reservation,
            room,
            own_user_id,
            TimelineFocus::Event {
                target,
                num_context_events,
                thread_mode: TimelineEventFocusThreadMode::Automatic {
                    hide_threaded_events: true,
                },
            },
            None,
            false,
        )
        .await
    }

    async fn open_timeline_with_focus(
        &self,
        reservation: TimelineOpenReservation,
        room: MatrixRoom,
        own_user_id: String,
        focus: TimelineFocus,
        live_anchor: Option<&str>,
        force_refresh: bool,
    ) -> Result<TimelineOpen> {
        Box::pin(self.open_timeline_with_focus_and_options(
            reservation,
            room,
            own_user_id,
            focus,
            live_anchor,
            TimelineOpenOptions {
                force_refresh,
                include_events: true,
                warm_context: TimelineOpenWarmContext::default(),
            },
        ))
        .await
    }

    async fn open_timeline_with_focus_and_options(
        &self,
        reservation: TimelineOpenReservation,
        room: MatrixRoom,
        own_user_id: String,
        focus: TimelineFocus,
        live_anchor: Option<&str>,
        options: TimelineOpenOptions,
    ) -> Result<TimelineOpen> {
        let key = reservation.inner.key().clone();
        if key.room_id() != room.room_id().as_str() {
            return Err(crate::error::CoreError::msg(
                "Timeline reservation does not match the requested room",
            ));
        }

        let generation = reservation.inner.generation();
        let activity = reservation.inner.activity();
        let retirement = activity.retirement();
        let timeline_item_id_scope =
            timeline_item_id_scope(key.client_id(), key.room_id(), generation.value());

        let is_live = matches!(focus, TimelineFocus::Live { .. });
        let focused_thread = match (&focus, &key.scope) {
            (TimelineFocus::Event { target, .. }, TimelineScope::Thread { root_event_id }) => {
                Some((target.clone(), root_event_id))
            }
            _ => None,
        };
        if options.force_refresh
            && let Some(space_warming) = options.warm_context.space_warming.as_ref()
        {
            space_warming.invalidate_all();
        }
        let build_start = std::time::Instant::now();
        let opened_room_id = room.room_id().to_owned();
        let can_reuse_warm = is_live
            && key.scope.is_room()
            && live_anchor.is_none()
            && !options.force_refresh
            && room.state() == matrix_sdk::RoomState::Joined;
        let adopted_intent = self.take_or_cancel_in_flight_intent(&key, can_reuse_warm);
        let reused_warm = if can_reuse_warm {
            let adopted = match adopted_intent {
                Some(intent_future) => intent_future
                    .await
                    .filter(|warm| warm.room().state() == matrix_sdk::RoomState::Joined)
                    .map(|warm| (warm, WarmPoolLane::Intent)),
                None => None,
            };
            let pooled = self
                .warm_pool
                .take_with_lane(&key)
                .filter(|(warm, _)| warm.room().state() == matrix_sdk::RoomState::Joined);
            adopted.or(pooled)
        } else {
            if key.scope.is_room() {
                self.warm_pool.evict_key(&key);
            }
            None
        };
        let (timeline, warm_hit_tier) = match reused_warm {
            Some((warm_timeline, lane)) => {
                let tier = match lane {
                    WarmPoolLane::Visited => WarmHitTier::Tier2Visited,
                    WarmPoolLane::Predictive => WarmHitTier::Tier2Predictive,
                    WarmPoolLane::Intent => WarmHitTier::Tier2Intent,
                };
                (warm_timeline, tier)
            }
            None => {
                #[cfg(test)]
                self.foreground_builds_started
                    .fetch_add(1, Ordering::SeqCst);
                let built = Arc::new(
                    Box::pin(
                        matrix_sdk_ui::timeline::TimelineBuilder::new(&room)
                            .with_focus(focus)
                            .event_filter(sdk_adapter::timeline_event_filter)
                            .track_read_marker_and_receipts(
                                TimelineReadReceiptTracking::MessageLikeEvents,
                            )
                            .build(),
                    )
                    .await
                    .map_err(sdk_adapter::timeline_open_error)?,
                );
                let tier = if options.force_refresh || !key.scope.is_room() {
                    WarmHitTier::Cold
                } else if options.warm_context.was_tier1_cached {
                    WarmHitTier::Tier1Cache
                } else if options.warm_context.was_tier0_subscribed {
                    WarmHitTier::Tier0Sub
                } else {
                    WarmHitTier::Cold
                };
                (built, tier)
            }
        };
        let timeline_build_ms = build_start.elapsed().as_millis() as u64;
        if let Some(anchor) = live_anchor {
            live_handover::prepare_live_anchor(&timeline, anchor, &reservation.inner).await?;
        }
        // The mirror must start from the same snapshot as the stream; taking a
        // later `timeline.items()` snapshot can replay already-applied diffs.
        let (mut relations, room_updates) =
            if let TimelineScope::Thread { root_event_id } = &key.scope {
                let (relations, updates) = Box::pin(ThreadRelations::subscribe(
                    &room,
                    root_event_id.parse()?,
                    self.index_worker.search.clone(),
                    key.client_id().to_owned(),
                ))
                .await?;
                (relations, Some(updates.boxed()))
            } else {
                (ThreadRelations::default(), None)
            };
        let (sdk_initial_items, stream) = timeline.subscribe().await;
        if let Some((target, root)) = focused_thread {
            let confirmed = timeline.is_threaded()
                && sdk_initial_items.iter().any(|item| {
                    item.as_event().is_some_and(|event| {
                        event.event_id() == Some(target.as_ref())
                            && event
                                .content()
                                .thread_root()
                                .is_some_and(|id| id.as_str() == root)
                    })
                });
            if !confirmed {
                return Err(crate::error::CoreError::msg(
                    "The requested reply is unavailable in this thread",
                ));
            }
        }
        if let Some(anchor) = live_anchor
            && !sdk_initial_items.iter().any(|item| {
                item.as_event()
                    .and_then(|event| event.event_id())
                    .is_some_and(|id| id.as_str() == anchor)
            })
        {
            return Err(crate::error::CoreError::msg(
                "Live timeline changed while restoring the reading window",
            ));
        }

        // Start receipt profile cache empty (populated via observed items and
        // lazy `get_member_no_sync` lookups) and resolve only unique non-`Ready`
        // timeline senders without a full-room SQLite member scan.
        let receipt_profiles = Arc::new(parking_lot::Mutex::new(
            read_receipts::ReceiptProfileCache::default(),
        ));
        let sdk_mirror = SdkTimelineMirror::new(sdk_initial_items);
        {
            let mut cache = receipt_profiles.lock();
            for item in sdk_mirror.items() {
                cache.observe_timeline_item(item, false);
            }
        }
        let mut member_map = SenderProfileMap::new();
        let mut missing_profile_misses = HashSet::new();
        let _ = resolve_missing_sender_profiles(
            &room,
            sdk_mirror.events(),
            &mut member_map,
            &mut missing_profile_misses,
            false,
        )
        .await;

        let ignored_users_stream = room.client().subscribe_to_ignore_user_list_changes();
        let ignored_users = read_receipts::load_ignored_users_no_sync(&room).await;
        let initial_read_receipts = read_receipts::project_timeline_read_receipts(
            sdk_mirror.events(),
            &room,
            &own_user_id,
            &ignored_users,
            &receipt_profiles,
        )
        .await;
        let last_emitted_receipts = initial_read_receipts.clone();

        let projection = {
            let sdk_item_mapper =
                SdkTimelineItemMapper::new(&timeline_item_id_scope, &own_user_id, &member_map);
            let mut items = sdk_mirror.converted_items(&sdk_item_mapper);
            relations.apply(&mut items, &sdk_mirror).await;
            TimelineProjection::new(items)
        };
        let initial_items = projection.items().to_vec();
        let hit_start = initial_items
            .iter()
            .any(|item| matches!(item, TimelineItemData::TimelineStart { .. }))
            || (is_live
                && matches!(
                    timeline.live_back_pagination_status().await,
                    Some((
                        matrix_sdk::event_cache::PaginationStatus::Idle {
                            hit_timeline_start: true,
                        },
                        _,
                    ))
                ));
        let (fully_read_event_id, is_marked_unread) = if key.scope.is_room() {
            let fully_read = receipts::load_persisted_fully_read_event_id(&room)
                .await
                .ok()
                .flatten()
                .map(|event_id| event_id.to_string());
            (fully_read, room.is_marked_unread())
        } else {
            (None, false)
        };
        let update_sink = self
            .index_worker
            .update_sink_for_room(self.events.clone(), &key, generation, activity, &room)
            .await?;
        let has_index = update_sink.has_index();
        let initial_events_for_index = if has_index && !options.include_events {
            Some(projection.events())
        } else {
            None
        };
        let initial_events = if options.include_events {
            projection.events()
        } else {
            Vec::new()
        };

        let claim = reservation
            .inner
            .claim()
            .ok_or_else(|| crate::error::CoreError::msg("Timeline open was superseded"))?;
        let (projection_barrier, projection_barrier_requests) = TimelineProjectionBarrier::new();
        let driver_projection_barrier = projection_barrier.clone();
        let subscribed_item_count = Arc::new(AtomicUsize::new(sdk_mirror.len()));
        let driver_subscribed_item_count = subscribed_item_count.clone();
        let driver_room = room.clone();
        let driver_receipt_profiles = receipt_profiles.clone();
        let mut fetch_members_driver = (!room.are_members_synced()
            && room.state() == matrix_sdk::RoomState::Joined)
            .then(|| {
                let fetch_timeline = timeline.clone();
                let fetch_retirement = retirement.clone();
                let fetch_barrier = projection_barrier.clone();
                async move {
                    tokio::select! {
                        biased;
                        () = fetch_retirement.cancelled() => {}
                        () = fetch_timeline.fetch_members() => {
                            if !fetch_retirement.is_cancelled() {
                                fetch_barrier.notify_members_synced();
                            }
                        }
                    }
                }
            });
        let session = TimelineSession::prepared_with_projection_barrier(
            timeline,
            room,
            generation,
            timeline_item_id_scope.clone(),
            projection_barrier,
            retirement,
            is_live,
            subscribed_item_count,
            receipt_profiles,
        );
        let (active_token, retired_sessions) = claim
            .install(session)
            .map_err(|_| crate::error::CoreError::msg("Timeline open was superseded"))?;

        // Queue the subscribed snapshot before polling its live stream so the
        // application-wide index worker observes one FIFO history.
        if has_index {
            update_sink.index_redactions(relations.initial_redactions());
            let index_events = match initial_events_for_index {
                Some(events) => events,
                None => initial_events.clone(),
            };
            update_sink.index_initial(sdk_mirror.search_events(index_events));
        }

        // Spawn background task that streams diffs to the EventBus.
        //
        // We maintain a full mirror of the SDK's Vector (which includes virtual
        // items like date separators) so SDK diff indices stay correct. After
        // each SDK batch we project the SDK-owned item vector into our bridge
        // model and emit the smallest item diff needed to reach that state.
        let driver = LiveTimelineDriver {
            room: driver_room,
            own_user_id,
            timeline_item_id_scope,
            member_map,
            missing_profile_misses,
            sdk_mirror,
            relations,
            projection,
            ignored_users,
            last_emitted_receipts,
            receipt_profiles: driver_receipt_profiles,
            projection_barrier: driver_projection_barrier,
            subscribed_item_count: driver_subscribed_item_count,
            update_sink,
        };
        let mut live_driver = Some(driver.run(
            stream,
            room_updates,
            ignored_users_stream,
            projection_barrier_requests,
        ));
        let abort = self.sessions.with_active_mut(&active_token, |session| {
            let live_task = tokio::spawn(
                live_driver
                    .take()
                    .expect("live timeline driver is available"),
            );
            let abort = session.attach_live_task(live_task);
            if let Some(fetch_members_driver) = fetch_members_driver.take() {
                session.attach_fetch_members_task(tokio::spawn(fetch_members_driver));
            }
            abort
        });
        let Some(abort) = abort else {
            return Err(crate::error::CoreError::msg("Timeline open was superseded"));
        };

        // Construct the generation-bound lease before the first post-install
        // await so cancellation cannot leave an unowned active session.
        let subscription = self.subscription_for(active_token, abort);
        for previous_session in retired_sessions {
            let retirement = previous_session.begin_retirement();
            retirement.wait().await;
        }

        let initial_visible_count = initial_items
            .iter()
            .filter(|item| matches!(item, TimelineItemData::Event { .. }))
            .count();
        if key.scope.is_room()
            && let Some(space_warming) = options.warm_context.space_warming.as_ref()
        {
            space_warming.record_room_opened(&opened_room_id, warm_hit_tier);
        }
        tracing::debug!(
            client_id = %key.client_id(),
            room_id = %key.room_id(),
            warm_hit_tier = warm_hit_tier.as_str(),
            timeline_build_ms,
            initial_visible_count,
            "Opened timeline"
        );

        Ok(TimelineOpen {
            view: key,
            initial_items,
            initial_events,
            hit_start,
            fully_read_event_id,
            is_marked_unread,
            read_receipts: initial_read_receipts,
            generation: generation.value(),
            warm_hit_tier,
            subscription,
        })
    }

    fn subscription_for(
        &self,
        token: TimelineActiveToken,
        abort: tokio::task::AbortHandle,
    ) -> Subscription {
        let sessions = self.sessions.clone();
        let warm_pool = self.warm_pool.clone();
        Subscription::new(abort, move || {
            let key = token.key().clone();
            let capture_seq = warm_pool.current_invalidation_seq();
            let removed = sessions.remove_active(&token);
            let mut park_candidate = None;
            let mut retirements = Vec::with_capacity(removed.len());
            for (index, session) in removed.into_iter().enumerate() {
                if index == 0 && key.scope.is_room() {
                    park_candidate = session.warm_park_candidate();
                }
                retirements.push(session.begin_retirement());
            }
            SubscriptionShutdown::new(async move {
                for retirement in retirements {
                    retirement.wait().await;
                }
                if let Some((timeline, room)) = park_candidate
                    && room.state() == matrix_sdk::RoomState::Joined
                    && sessions.active_generation(&key).is_none()
                    && timeline.items().await.len() <= MAX_WARM_ITEMS
                {
                    let _ = warm_pool.park_if_uninvalidated(key, timeline, capture_seq);
                }
            })
        })
    }

    /// Close a room through a new generation barrier and join its live task.
    pub async fn close_timeline(&self, client_id: &str, room_id: &str) -> u64 {
        self.cancel_in_flight_intent_matching(|key| {
            key.client_id() == client_id && key.room_id() == room_id
        });
        self.warm_pool.evict_room(client_id, room_id);
        let (barrier, retired) = self
            .sessions
            .close_room(&TimelineView::new(client_id, room_id));
        for session in retired {
            session.begin_retirement().wait().await;
        }
        barrier
    }

    pub async fn close_scoped_timeline(&self, view: &TimelineView, generation: Option<u64>) -> u64 {
        if view.scope.is_room() {
            self.cancel_in_flight_intent_matching(|key| {
                key.client_id() == view.client_id && key.room_id() == view.room_id
            });
            self.warm_pool.evict_room(&view.client_id, &view.room_id);
        }
        if let Some(generation) = generation {
            for session in self.sessions.remove_generation(view, generation) {
                session.begin_retirement().wait().await;
            }
            return generation;
        }
        if view.scope.is_room() {
            return self.close_timeline(&view.client_id, &view.room_id).await;
        }
        let close = self.sessions.close(view);
        let retirement = close.active.map(TimelineSession::begin_retirement);
        if let Some(retirement) = retirement {
            retirement.wait().await;
        }
        close.barrier.value()
    }

    /// Close and join every live timeline before application shutdown.
    pub async fn close_all_timelines(&self) {
        self.cancel_in_flight_intent_matching(|_| true);
        self.warm_pool.evict_all();
        let retirements = self
            .sessions
            .close_all()
            .into_iter()
            .map(TimelineSession::begin_retirement)
            .collect::<Vec<_>>();
        for retirement in retirements {
            retirement.wait().await;
        }
    }

    /// Drain and stop the application-wide timeline search-index worker.
    pub async fn shutdown_indexing(&self) -> Result<()> {
        self.index_worker.shutdown().await
    }

    fn active_session(&self, client_id: &str, room_id: &str) -> Option<TimelineSessionHandle> {
        self.sessions
            .with_active(&TimelineKey::new(client_id, room_id), |_, session| {
                session.handle()
            })
    }

    /// Paginate backwards (load older messages). Returns `true` when the
    /// start of the timeline has been reached.
    pub async fn paginate_backward(&self, client_id: &str, room_id: &str) -> Result<bool> {
        Ok(self
            .paginate_backward_with_limit(client_id, room_id, DEFAULT_TIMELINE_PAGINATION_LIMIT)
            .await?
            .hit_boundary)
    }

    /// Paginate backwards and return metadata for the frontend window
    /// controller/scroll diagnostics. Item data still arrives via timeline
    /// update diffs.
    pub async fn paginate_backward_with_limit(
        &self,
        client_id: &str,
        room_id: &str,
        limit: u16,
    ) -> Result<TimelinePaginationMetadata> {
        self.paginate_with_limit(
            TimelineView::new(client_id, room_id),
            None,
            TimelinePaginationDirection::Backward,
            limit,
        )
        .await
    }

    /// Paginate forwards (load newer messages in an event-focused timeline).
    /// Returns `true` when the end of the focused timeline has been reached.
    pub async fn paginate_forward(&self, client_id: &str, room_id: &str) -> Result<bool> {
        Ok(self
            .paginate_forward_with_limit(client_id, room_id, DEFAULT_TIMELINE_PAGINATION_LIMIT)
            .await?
            .hit_boundary)
    }

    /// Paginate forwards and return metadata for focused-history windows.
    pub async fn paginate_forward_with_limit(
        &self,
        client_id: &str,
        room_id: &str,
        limit: u16,
    ) -> Result<TimelinePaginationMetadata> {
        self.paginate_with_limit(
            TimelineView::new(client_id, room_id),
            None,
            TimelinePaginationDirection::Forward,
            limit,
        )
        .await
    }

    pub async fn paginate_with_limit(
        &self,
        view: TimelineView,
        expected_generation: Option<u64>,
        direction: TimelinePaginationDirection,
        limit: u16,
    ) -> Result<TimelinePaginationMetadata> {
        self.paginate_with_options(
            view,
            expected_generation,
            direction,
            TimelinePaginationRequestOptions::with_limit(limit),
        )
        .await
    }

    pub async fn paginate_with_options(
        &self,
        view: TimelineView,
        expected_generation: Option<u64>,
        direction: TimelinePaginationDirection,
        options: TimelinePaginationRequestOptions,
    ) -> Result<TimelinePaginationMetadata> {
        let session = self
            .sessions
            .with_active(&view, |_, session| session.handle())
            .ok_or_else(|| crate::error::CoreError::RoomNotFound(view.room_id.clone()))?;
        if expected_generation.is_some_and(|value| value != session.generation.value())
            || (!view.scope.is_room() && expected_generation.is_none())
        {
            return Err(crate::error::CoreError::msg(
                "Timeline generation was superseded",
            ));
        }
        let _foreground_guard = self.foreground_gate.enter_foreground();
        let timeline = session.timeline;
        let generation = session.generation.value();
        let timeline_item_id_scope = session.timeline_item_id_scope;
        let projection_barrier = session.projection_barrier;
        let retirement = session.retirement;
        let is_live = session.is_live;
        let subscribed_item_count = session.subscribed_item_count;

        let requested_limit = options.limit.clamp(1, MAX_TIMELINE_PAGINATION_LIMIT);
        let mut before_items = timeline.items().await;
        let has_skipped_cached_items = if is_live
            && matches!(direction, TimelinePaginationDirection::Backward)
            && view.scope.is_room()
            && subscribed_item_count.load(Ordering::Acquire) < before_items.len()
        {
            wait_for_projection_barrier(&projection_barrier, &retirement).await?;
            before_items = timeline.items().await;
            subscribed_item_count.load(Ordering::Acquire) < before_items.len()
        } else {
            false
        };
        let (first_item_id_before, last_item_id_before) =
            timeline_boundary_item_ids(&before_items, &timeline_item_id_scope);
        let item_count_before = saturating_u32(before_items.len());
        let before_snapshot =
            sdk_visible_event_snapshot(&before_items, options.include_state_events);
        let before_visible_ids: HashSet<String> =
            before_snapshot.visible_event_ids.iter().cloned().collect();

        let (hit_boundary, room_visible_added, scan_budget_exhausted) = match direction {
            TimelinePaginationDirection::Backward if !view.scope.is_room() => {
                let initial_event_count = before_items
                    .iter()
                    .filter(|item| item.as_event().is_some())
                    .count();
                let hit_boundary = paginate_thread_backwards_batched(
                    &timeline,
                    initial_event_count,
                    requested_limit,
                    &projection_barrier,
                    &retirement,
                )
                .await?;
                (hit_boundary, None, false)
            }
            TimelinePaginationDirection::Backward => {
                let outcome = paginate_room_backwards_batched(
                    &timeline,
                    before_snapshot,
                    requested_limit,
                    options.reason,
                    options.include_state_events,
                    is_live,
                    has_skipped_cached_items,
                    &projection_barrier,
                    &retirement,
                )
                .await?;
                (
                    outcome.hit_boundary,
                    Some(outcome.visible_items_added),
                    outcome.scan_budget_exhausted,
                )
            }
            TimelinePaginationDirection::Forward => {
                let hit_boundary = tokio::select! {
                    biased;
                    () = retirement.cancelled() => {
                        return Err(crate::error::CoreError::msg(
                            "Timeline generation was superseded",
                        ));
                    }
                    result = timeline.paginate_forwards(requested_limit) => result?,
                };
                (hit_boundary, None, false)
            }
        };

        wait_for_projection_barrier(&projection_barrier, &retirement).await?;

        let after_items = timeline.items().await;
        let (first_item_id_after, last_item_id_after) =
            timeline_boundary_item_ids(&after_items, &timeline_item_id_scope);
        let visible_items_added = match room_visible_added {
            Some(added) => added,
            None => {
                let after_snapshot =
                    sdk_visible_event_snapshot(&after_items, options.include_state_events);
                let added = after_snapshot
                    .visible_event_ids
                    .iter()
                    .filter(|id| !before_visible_ids.contains(id.as_str()))
                    .count();
                saturating_u32(added)
            }
        };

        Ok(TimelinePaginationMetadata {
            view,
            direction,
            hit_boundary,
            visible_items_added,
            scan_budget_exhausted,
            requested_limit,
            item_count_before,
            item_count_after: saturating_u32(after_items.len()),
            first_item_id_before,
            first_item_id_after,
            last_item_id_before,
            last_item_id_after,
            generation,
        })
    }

    /// Send a plain text message via the Timeline (provides local echo).
    pub async fn send_message(
        &self,
        client_id: &str,
        room_id: &str,
        body: &str,
        formatted_body: Option<&str>,
        reply_to_event_id: Option<&str>,
        mentioned_user_ids: &[String],
    ) -> Result<()> {
        let content =
            crate::room::build_text_message_content(body, formatted_body, mentioned_user_ids);
        self.send_room_message(client_id, room_id, content, reply_to_event_id)
            .await
    }

    /// Send an emote (`m.emote`) message via the Timeline (provides local echo).
    pub async fn send_emote_message(
        &self,
        client_id: &str,
        room_id: &str,
        body: &str,
        formatted_body: Option<&str>,
        reply_to_event_id: Option<&str>,
        mentioned_user_ids: &[String],
    ) -> Result<()> {
        let content =
            crate::room::build_emote_message_content(body, formatted_body, mentioned_user_ids);
        self.send_room_message(client_id, room_id, content, reply_to_event_id)
            .await
    }

    async fn send_room_message(
        &self,
        client_id: &str,
        room_id: &str,
        mut content: matrix_sdk::ruma::events::room::message::RoomMessageEventContent,
        reply_to_event_id: Option<&str>,
    ) -> Result<()> {
        let timeline = self
            .active_session(client_id, room_id)
            .map(|session| session.timeline)
            .ok_or_else(|| anyhow::anyhow!("No open timeline for room {room_id}"))?;

        if let Some(reply_id) = reply_to_event_id {
            use matrix_sdk::ruma::OwnedEventId;
            use matrix_sdk::ruma::events::relation::Reply;
            use matrix_sdk::ruma::events::room::message::Relation;

            let eid: OwnedEventId = reply_id.parse()?;
            content.relates_to = Some(Relation::Reply(Reply::with_event_id(eid)));
        }

        timeline
            .send(content.into())
            .await
            .map_err(|e| anyhow::anyhow!("send failed: {e}"))?;
        Ok(())
    }

    /// Send an edit (`m.replace`) for a text message via the Timeline send queue.
    pub async fn send_message_edit(
        &self,
        client_id: &str,
        room_id: &str,
        edit: TimelineMessageEdit<'_>,
    ) -> Result<()> {
        let timeline = self
            .active_session(client_id, room_id)
            .map(|session| session.timeline)
            .ok_or_else(|| anyhow::anyhow!("No open timeline for room {room_id}"))?;
        validate_text_message_edit_target(&timeline, edit.target_event_id).await?;

        let content = crate::room::build_text_message_edit_content(
            edit.target_event_id,
            edit.body,
            edit.formatted_body,
            edit.mentioned_user_ids,
            edit.previous_mentioned_user_ids,
        )?;

        timeline
            .send(content.into())
            .await
            .map_err(|e| anyhow::anyhow!("send edit failed: {e}"))?;
        Ok(())
    }

    /// Send already-uploaded attachment media via the Timeline send queue.
    #[expect(
        clippy::too_many_arguments,
        reason = "Preserves the attachment facade until timeline command DTO ownership is separated"
    )]
    pub async fn send_uploaded_attachment(
        &self,
        client_id: &str,
        room_id: &str,
        attachment: RoomUploadedAttachment,
        reply_to_event_id: Option<&str>,
        caption: Option<&str>,
        formatted_caption: Option<&str>,
        mentioned_user_ids: &[String],
    ) -> Result<()> {
        let timeline = self
            .active_session(client_id, room_id)
            .map(|session| session.timeline)
            .ok_or_else(|| anyhow::anyhow!("No open timeline for room {room_id}"))?;
        let content = build_uploaded_attachment_content(
            timeline.room(),
            attachment,
            reply_to_event_id,
            caption,
            formatted_caption,
            mentioned_user_ids,
        )
        .await?;

        timeline
            .send(content.into())
            .await
            .map_err(|e| anyhow::anyhow!("send uploaded attachment failed: {e}"))?;

        Ok(())
    }

    /// Returns `true` if a Timeline is currently open for the given room.
    pub fn is_open(&self, client_id: &str, room_id: &str) -> bool {
        self.sessions
            .active_generation(&TimelineKey::new(client_id, room_id))
            .is_some()
    }

    /// Retry a failed local-echo message without creating a new timeline item.
    pub async fn retry_local_message(
        &self,
        client_id: &str,
        room_id: &str,
        transaction_id: &str,
    ) -> Result<()> {
        self.send_remediation
            .retry_local_message(client_id, room_id, transaction_id)
            .await
    }

    /// Discard a local-echo message without creating a remote event.
    pub async fn discard_local_message(
        &self,
        client_id: &str,
        room_id: &str,
        transaction_id: &str,
    ) -> Result<()> {
        self.send_remediation
            .discard_local_message(client_id, room_id, transaction_id)
            .await
    }

    /// Apply one core-authorized action after revalidating current SDK failure state.
    #[allow(
        clippy::too_many_arguments,
        reason = "the stable remediation command keeps optimistic-concurrency fields explicit"
    )]
    pub async fn resolve_local_send_failure(
        &self,
        client_id: &str,
        room_id: &str,
        transaction_id: &str,
        expected_failure_revision: &str,
        expected_incident_key: Option<&str>,
        scope: LocalSendFailureScope,
        action: LocalSendFailureAction,
    ) -> Result<LocalSendFailureResolutionResult> {
        self.send_remediation
            .resolve_local_send_failure(
                client_id,
                room_id,
                transaction_id,
                expected_failure_revision,
                expected_incident_key,
                scope,
                action,
            )
            .await
    }

    /// Toggle a reaction on an event via the Timeline.
    pub async fn toggle_reaction(
        &self,
        client_id: &str,
        room_id: &str,
        event_id: &str,
        key: &str,
    ) -> Result<()> {
        self.toggle_reaction_with_metadata(client_id, room_id, event_id, key, None)
            .await
    }

    /// Toggle a reaction on an event via the Timeline with optional interoperable metadata.
    pub async fn toggle_reaction_with_metadata(
        &self,
        client_id: &str,
        room_id: &str,
        event_id: &str,
        key: &str,
        metadata: Option<&tungstn_ipc_types::ReactionExtraMetadata>,
    ) -> Result<()> {
        let timeline = self
            .active_session(client_id, room_id)
            .map(|session| session.timeline)
            .ok_or_else(|| anyhow::anyhow!("No open timeline for room {room_id}"))?;

        let eid: OwnedEventId = event_id.parse()?;
        // The SDK owns reaction event IDs, pending sends, and redaction rollback.
        // An error must reach the caller: a direct send cannot safely distinguish
        // a failed removal from an add and may duplicate an existing reaction.
        let (has_own, failed) = timeline
            .item_by_event_id(&eid)
            .await
            .and_then(|row| {
                row.reactions()
                    .get(key)
                    .and_then(|senders| senders.get(timeline.room().own_user_id()))
                    .map(|reaction| {
                        (
                            true,
                            matches!(
                                reaction.send_state,
                                Some(matrix_sdk_ui::timeline::EventSendState::SendingFailed { .. })
                            ),
                        )
                    })
            })
            .unwrap_or((false, false));
        let removing = has_own && !failed;
        let extra_content = if removing {
            None
        } else {
            crate::media::validate_reaction_key_for_add(key)?;
            crate::media::reaction_extra_content(key, metadata)
        };
        thread_actions::toggle_or_retry(&timeline, &eid, key, failed, extra_content).await
    }
}

// ── Timeline commands and pagination helpers ────────────────────────────────

struct LiveTimelineDriver {
    room: MatrixRoom,
    own_user_id: String,
    timeline_item_id_scope: String,
    member_map: SenderProfileMap,
    missing_profile_misses: HashSet<String>,
    sdk_mirror: SdkTimelineMirror,
    relations: ThreadRelations,
    projection: TimelineProjection,
    ignored_users: HashSet<String>,
    last_emitted_receipts: HashMap<String, TimelineEventReadReceipts>,
    receipt_profiles: Arc<parking_lot::Mutex<read_receipts::ReceiptProfileCache>>,
    projection_barrier: TimelineProjectionBarrier,
    subscribed_item_count: Arc<AtomicUsize>,
    update_sink: TimelineUpdateSink,
}

impl LiveTimelineDriver {
    async fn run<S, I>(
        mut self,
        stream: S,
        room_updates: Option<futures_util::stream::BoxStream<'static, sdk_adapter::ThreadChanges>>,
        ignored_users_stream: I,
        projection_barrier_requests: ProjectionBarrierRequests,
    ) where
        S: futures_util::Stream<
                Item = Vec<
                    matrix_sdk_ui::eyeball_im::VectorDiff<
                        Arc<matrix_sdk_ui::timeline::TimelineItem>,
                    >,
                >,
            > + Send
            + 'static,
        I: futures_util::Stream<Item = Vec<matrix_sdk::ruma::OwnedUserId>> + Unpin + Send + 'static,
    {
        let base_updates = stream.map(Either::Left);
        let base_updates = match room_updates {
            Some(room_updates) => stream::select_with_strategy(
                room_updates.map(Either::Right),
                base_updates,
                |_: &mut ()| stream::PollNext::Left,
            )
            .left_stream(),
            None => base_updates.right_stream(),
        };
        let updates = merge_ignored_user_updates(Box::pin(base_updates), ignored_users_stream);
        let mut updates = Box::pin(projection_updates(updates, projection_barrier_requests));
        let mut items_dirty = false;
        let mut receipts_dirty = false;
        let mut members_synced_dirty = false;
        let mut barriers = Vec::new();
        while let Some(first_event) = updates.next().await {
            let mut pending = Some(first_event);
            let mut stream_closed = false;
            let mut drained = 0usize;
            while let Some(event) = pending.take() {
                match event {
                    ProjectionDriverEvent::Update(Either::Left(Either::Left(diffs))) => {
                        self.receipt_profiles.lock().observe_sdk_diffs(&diffs);
                        invalidate_cached_member_profiles_for_live_diffs(
                            &diffs,
                            &mut self.member_map,
                            &mut self.missing_profile_misses,
                        );
                        self.sdk_mirror.apply_batch(diffs);
                        self.subscribed_item_count
                            .store(self.sdk_mirror.len(), Ordering::Release);
                        items_dirty = true;
                        receipts_dirty = true;
                    }
                    ProjectionDriverEvent::Update(Either::Left(Either::Right(changes))) => {
                        self.update_sink
                            .index_redactions(changes.redactions.clone());
                        if let Some(change) = changes.root {
                            self.update_sink.thread_root_changed(change);
                        }
                        self.relations.update(changes);
                        items_dirty = true;
                        receipts_dirty = true;
                    }
                    ProjectionDriverEvent::Update(Either::Right(next_ignored_users)) => {
                        self.ignored_users = next_ignored_users
                            .into_iter()
                            .map(|user_id| user_id.to_string())
                            .collect();
                        receipts_dirty = true;
                    }
                    ProjectionDriverEvent::MembersSynced => {
                        members_synced_dirty = true;
                        receipts_dirty = true;
                    }
                    ProjectionDriverEvent::Flush => {}
                    ProjectionDriverEvent::Barrier(acknowledge) => {
                        barriers.push(acknowledge);
                    }
                }
                if self.projection_barrier.is_batching() || drained >= 256 {
                    break;
                }
                match updates.as_mut().next().now_or_never() {
                    Some(Some(next_event)) => {
                        pending = Some(next_event);
                        drained += 1;
                    }
                    Some(None) => {
                        stream_closed = true;
                        break;
                    }
                    None => break,
                }
            }
            if !self.projection_barrier.is_batching() {
                if members_synced_dirty {
                    self.receipt_profiles.lock().clear_negative_misses();
                    if resolve_missing_sender_profiles(
                        &self.room,
                        self.sdk_mirror.events(),
                        &mut self.member_map,
                        &mut self.missing_profile_misses,
                        true,
                    )
                    .await
                    {
                        items_dirty = true;
                    }
                    receipts_dirty = true;
                    members_synced_dirty = false;
                }
                if items_dirty {
                    let _ = resolve_missing_sender_profiles(
                        &self.room,
                        self.sdk_mirror.events(),
                        &mut self.member_map,
                        &mut self.missing_profile_misses,
                        false,
                    )
                    .await;
                    let sdk_item_mapper = SdkTimelineItemMapper::new(
                        &self.timeline_item_id_scope,
                        &self.own_user_id,
                        &self.member_map,
                    );
                    let mut items = self.sdk_mirror.converted_items(&sdk_item_mapper);
                    self.relations.apply(&mut items, &self.sdk_mirror).await;
                    let projected_diffs = self.projection.update(items);
                    self.update_sink
                        .publish_with_edits(projected_diffs, Some(&self.sdk_mirror));
                    items_dirty = false;
                }
                if receipts_dirty {
                    let next_receipts = read_receipts::project_timeline_read_receipts(
                        self.sdk_mirror.events(),
                        &self.room,
                        &self.own_user_id,
                        &self.ignored_users,
                        &self.receipt_profiles,
                    )
                    .await;
                    let receipt_deltas = read_receipts::diff_read_receipts(
                        &self.last_emitted_receipts,
                        &next_receipts,
                    );
                    if !receipt_deltas.is_empty() {
                        self.update_sink.publish_read_receipts(receipt_deltas);
                        self.last_emitted_receipts = next_receipts;
                    }
                    receipts_dirty = false;
                }
                for acknowledge in barriers.drain(..) {
                    let _ = acknowledge.send(());
                }
            }
            if stream_closed {
                break;
            }
        }
    }
}

async fn wait_for_projection_barrier(
    projection_barrier: &TimelineProjectionBarrier,
    retirement: &CancellationToken,
) -> Result<()> {
    if retirement.is_cancelled() {
        return Err(crate::error::CoreError::msg(
            "Timeline generation was superseded",
        ));
    }
    match projection_barrier.wait().await {
        Ok(()) => Ok(()),
        Err(_) if retirement.is_cancelled() => Err(crate::error::CoreError::msg(
            "Timeline generation was superseded",
        )),
        Err(error) => Err(error),
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
struct RoomBackwardPaginationOutcome {
    hit_boundary: bool,
    visible_items_added: u32,
    scan_budget_exhausted: bool,
}

fn room_backward_scan_limits(reason: TimelinePaginationReason) -> (usize, Duration) {
    match reason {
        TimelinePaginationReason::ViewportFill => (
            MAX_ROOM_BACKWARD_HIDDEN_PAGE_ATTEMPTS_VIEWPORT_FILL,
            ROOM_BACKWARD_SCAN_BUDGET_VIEWPORT_FILL,
        ),
        TimelinePaginationReason::Wheel
        | TimelinePaginationReason::ScrollbarRelease
        | TimelinePaginationReason::ScrollbarPrefetch
        | TimelinePaginationReason::Jump => (
            MAX_ROOM_BACKWARD_HIDDEN_PAGE_ATTEMPTS_INTERACTIVE,
            ROOM_BACKWARD_SCAN_BUDGET_INTERACTIVE,
        ),
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "room backward pagination coordinates batching, scan budget, cancellation, and skip-window state"
)]
async fn paginate_room_backwards_batched(
    timeline: &matrix_sdk_ui::timeline::Timeline,
    before_snapshot: SdkVisibleEventSnapshot,
    requested_limit: u16,
    reason: TimelinePaginationReason,
    include_state_events: bool,
    is_live: bool,
    has_skipped_cached_items: bool,
    projection_barrier: &TimelineProjectionBarrier,
    retirement: &CancellationToken,
) -> Result<RoomBackwardPaginationOutcome> {
    let before_visible_ids: HashSet<String> =
        before_snapshot.visible_event_ids.into_iter().collect();
    let _batch = projection_barrier.begin_batch();
    let (reason_max_attempts, wall_budget) = room_backward_scan_limits(reason);
    let max_attempts = if has_skipped_cached_items {
        1
    } else {
        reason_max_attempts
    };
    paginate_room_backwards_skipping_hidden(
        &before_visible_ids,
        before_snapshot.hidden_event_count,
        max_attempts,
        wall_budget,
        is_live && !has_skipped_cached_items,
        has_skipped_cached_items,
        |attempt| {
            let step_limit = if attempt == 0 {
                requested_limit
            } else {
                requested_limit.max(MAX_TIMELINE_PAGINATION_LIMIT)
            };
            async move {
                tokio::select! {
                    biased;
                    () = retirement.cancelled() => Err(crate::error::CoreError::msg(
                        "Timeline generation was superseded",
                    )),
                    result = timeline.paginate_backwards(step_limit) => Ok(result?),
                }
            }
        },
        || async { sdk_visible_event_snapshot(&timeline.items().await, include_state_events) },
    )
    .await
}

#[expect(
    clippy::too_many_arguments,
    reason = "testable pagination loop keeps budgets, retry policy, and I/O callbacks explicit"
)]
async fn paginate_room_backwards_skipping_hidden<P, PFut, V, VFut>(
    before_visible_ids: &HashSet<String>,
    initial_hidden_event_count: usize,
    max_attempts: usize,
    wall_budget: Duration,
    retry_empty_visible_pages: bool,
    has_skipped_cached_items: bool,
    mut paginate_once: P,
    mut snapshot_events: V,
) -> Result<RoomBackwardPaginationOutcome>
where
    P: FnMut(usize) -> PFut,
    PFut: std::future::Future<Output = Result<bool>>,
    V: FnMut() -> VFut,
    VFut: std::future::Future<Output = SdkVisibleEventSnapshot>,
{
    let attempts = max_attempts.max(1);
    let deadline = tokio::time::Instant::now() + wall_budget;
    let mut prev_hidden_count = initial_hidden_event_count;
    for attempt in 0..attempts {
        if attempt >= 1 && tokio::time::Instant::now() >= deadline {
            return Ok(RoomBackwardPaginationOutcome {
                hit_boundary: false,
                visible_items_added: 0,
                scan_budget_exhausted: !has_skipped_cached_items,
            });
        }
        let hit_boundary = paginate_once(attempt).await?;
        let after = snapshot_events().await;
        let added_older_visible = after
            .visible_event_ids
            .iter()
            .take_while(|id| !before_visible_ids.contains(id.as_str()))
            .count();
        if hit_boundary {
            return Ok(RoomBackwardPaginationOutcome {
                hit_boundary: true,
                visible_items_added: saturating_u32(added_older_visible),
                scan_budget_exhausted: false,
            });
        }
        if added_older_visible > 0 {
            return Ok(RoomBackwardPaginationOutcome {
                hit_boundary: false,
                visible_items_added: saturating_u32(added_older_visible),
                scan_budget_exhausted: false,
            });
        }
        let step_hidden_added = after.hidden_event_count.saturating_sub(prev_hidden_count);
        prev_hidden_count = after.hidden_event_count;
        if step_hidden_added == 0 && !retry_empty_visible_pages {
            return Ok(RoomBackwardPaginationOutcome {
                hit_boundary: false,
                visible_items_added: 0,
                scan_budget_exhausted: false,
            });
        }
    }
    Ok(RoomBackwardPaginationOutcome {
        hit_boundary: false,
        visible_items_added: 0,
        scan_budget_exhausted: !has_skipped_cached_items,
    })
}

async fn paginate_thread_backwards_batched(
    timeline: &matrix_sdk_ui::timeline::Timeline,
    initial_event_count: usize,
    requested_limit: u16,
    projection_barrier: &TimelineProjectionBarrier,
    retirement: &CancellationToken,
) -> Result<bool> {
    let target = usize::from(requested_limit);
    let mut event_count = initial_event_count;
    let mut total_added = 0usize;
    let _batch = (target > 1).then(|| projection_barrier.begin_batch());

    loop {
        let remaining = u16::try_from(target.saturating_sub(total_added))
            .unwrap_or(u16::MAX)
            .max(1);
        let page_result = tokio::select! {
            biased;
            () = retirement.cancelled() => {
                return Err(crate::error::CoreError::msg(
                    "Timeline generation was superseded",
                ));
            }
            result = timeline.paginate_backwards(remaining) => {
                result.map_err(sdk_adapter::thread_page_error)
            }
        };
        let hit_boundary = match page_result {
            Ok(hit_boundary) => hit_boundary,
            Err(_) if total_added > 0 => return Ok(false),
            Err(error) => return Err(error),
        };
        if hit_boundary || target <= 1 {
            return Ok(hit_boundary);
        }
        let current_events = timeline
            .items()
            .await
            .iter()
            .filter(|item| item.as_event().is_some())
            .count();
        let step_added = current_events.saturating_sub(event_count);
        event_count = current_events;
        if step_added == 0 {
            return Ok(false);
        }
        total_added = total_added.saturating_add(step_added);
        if total_added >= target {
            return Ok(false);
        }
    }
}

fn merge_ignored_user_updates<S, I, T>(
    base_updates: S,
    ignored_users: I,
) -> impl futures_util::Stream<Item = Either<T, Vec<matrix_sdk::ruma::OwnedUserId>>>
where
    S: futures_util::Stream<Item = T> + Unpin,
    I: futures_util::Stream<Item = Vec<matrix_sdk::ruma::OwnedUserId>> + Unpin,
{
    stream::unfold(
        (base_updates, ignored_users, true),
        |(mut base_updates, mut ignored_users, mut ignored_open)| async move {
            loop {
                tokio::select! {
                    biased;
                    update = base_updates.next() => {
                        return update.map(|item| {
                            (Either::Left(item), (base_updates, ignored_users, ignored_open))
                        });
                    }
                    changed = ignored_users.next(), if ignored_open => {
                        match changed {
                            Some(user_ids) => {
                                return Some((
                                    Either::Right(user_ids),
                                    (base_updates, ignored_users, ignored_open),
                                ));
                            }
                            None => ignored_open = false,
                        }
                    }
                }
            }
        },
    )
}

fn saturating_u32(value: usize) -> u32 {
    value.try_into().unwrap_or(u32::MAX)
}
