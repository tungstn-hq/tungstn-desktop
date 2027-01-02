//! Native Matrix SDK UI sync ownership with Tungstn product observers.
//!
//! `matrix_sdk_ui::sync_service::SyncService` exclusively owns room-list sync,
//! encryption sync, offline probing, retry, and child-task supervision. The
//! concrete [`SyncService`] in this module binds that native service to one
//! Tungstn client generation and owns only public state projection, room-list
//! product observers, and generation-safe session invalidation.

use std::sync::Arc;

use matrix_sdk::ruma::{OwnedRoomId, RoomId, events::StateEventType};
use matrix_sdk_ui::sync_service::SyncService as NativeSyncService;
use tokio::sync::{Mutex as AsyncMutex, watch};

use crate::{
    client::ClientSession,
    error::{CoreError, Result, SessionLifecycleError},
    event_bus::EventBus,
    room::{
        CINNY_POWER_LEVEL_TAGS_EVENT_TYPE, LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
        LEGACY_ROOM_EMOTES_EVENT_TYPE, MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE,
        TUNGSTN_EMOJI_META_EVENT_TYPE, TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
    },
    search::SearchIndexService,
    space::SPACE_BANNER_EVENT_TYPE,
};

mod invalidation;
mod observers;
mod room_list;
mod status;

use invalidation::SessionInvalidationFinalizer;
pub(crate) use invalidation::{
    SessionInvalidation, SessionInvalidationDecision, SessionInvalidationHandler,
    SessionInvalidationPermit, SyncRuntimeId,
};
use observers::SyncObserverRuntime;
pub use room_list::ActiveRoomSubscription;
use room_list::RoomListObserver;

pub use status::inactive_status;
pub use tungstn_ipc_types::{ClientSyncStatus, RoomListStatus, SyncLifecycle};

// Sliding Sync list parameters are sticky across persisted positions. Bump this
// schema suffix whenever the list's required-state contract changes so existing
// rooms receive newly requested state during the next full hydration.
// SDK 0.19 clears cached timeline chunks, but its crypto-store migration only
// clears the default `room-list` connection's position. Use a fresh custom
// connection too, or upgraded profiles can resume past the missing timelines.
// v5: re-hydrates after enabling `ThreadingSupport::Enabled` so `RoomEventCache`
// recomputes persisted `RoomInfo.read_receipts` without counting threaded replies.
// v6: adds wildcard required-state entries for legacy room emoticon packs and
// Tungstn emoji meta/repair sidecars so room-open reads work purely from local SQLite.
const ROOM_LIST_CONNECTION_ID: &str = "tungstn-main-v6";
const ROOM_LIST_TIMELINE_LIMIT: u32 = 20;

#[derive(Clone, Debug)]
pub enum SyncState {
    Idle,
    Running,
    Terminated,
    Offline,
    Error(Arc<CoreError>),
}

pub struct SyncService {
    session: Arc<ClientSession>,
    native: Arc<NativeSyncService>,
    room_list: Arc<RoomListObserver>,
    state: watch::Sender<SyncState>,
    observers: AsyncMutex<ObserverSlot>,
    invalidation_handler: SessionInvalidationHandler,
    runtime_id: SyncRuntimeId,
}

enum ObserverSlot {
    Prepared,
    Running(SyncObserverRuntime),
    Stopped,
}

impl SyncService {
    pub(crate) async fn new(
        session: Arc<ClientSession>,
        client_id: String,
        events: Arc<EventBus>,
        search: Arc<SearchIndexService>,
        invalidation_handler: SessionInvalidationHandler,
    ) -> Result<Arc<Self>> {
        let native = Arc::new(
            NativeSyncService::builder(session.client.clone())
                .with_offline_mode()
                .with_room_list_conn_id(ROOM_LIST_CONNECTION_ID.to_owned())
                .with_room_list_timeline_limit(ROOM_LIST_TIMELINE_LIMIT)
                .with_room_list_additional_required_state([
                    (StateEventType::from(SPACE_BANNER_EVENT_TYPE), String::new()),
                    (StateEventType::RoomPinnedEvents, String::new()),
                    (
                        StateEventType::from(CINNY_POWER_LEVEL_TAGS_EVENT_TYPE),
                        String::new(),
                    ),
                    (
                        StateEventType::from(MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE),
                        String::new(),
                    ),
                    (
                        StateEventType::from(LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE),
                        "*".to_owned(),
                    ),
                    (
                        StateEventType::from(LEGACY_ROOM_EMOTES_EVENT_TYPE),
                        "*".to_owned(),
                    ),
                    (
                        StateEventType::from(TUNGSTN_EMOJI_META_EVENT_TYPE),
                        "*".to_owned(),
                    ),
                    (
                        StateEventType::from(TUNGSTN_EMOJI_REPAIR_EVENT_TYPE),
                        "*".to_owned(),
                    ),
                ])
                .build()
                .await?,
        );
        let room_list = Arc::new(
            RoomListObserver::new(
                session.clone(),
                client_id,
                events,
                search,
                native.room_list_service(),
            )
            .await,
        );
        let (state, _) = watch::channel(SyncState::Idle);
        let runtime_id = SyncRuntimeId::new();

        Ok(Arc::new(Self {
            session,
            native,
            room_list,
            state,
            observers: AsyncMutex::new(ObserverSlot::Prepared),
            invalidation_handler,
            runtime_id,
        }))
    }

    pub(crate) fn runtime_id(&self) -> SyncRuntimeId {
        self.runtime_id
    }

    pub(crate) fn belongs_to(&self, session: &Arc<ClientSession>) -> bool {
        Arc::ptr_eq(&self.session, session)
    }

    pub fn state(&self) -> watch::Receiver<SyncState> {
        self.state.subscribe()
    }

    #[cfg(test)]
    pub(crate) async fn is_started_for_test(&self) -> bool {
        matches!(*self.observers.lock().await, ObserverSlot::Running(_))
    }

    pub fn client_sync_status(&self) -> ClientSyncStatus {
        self.room_list.client_sync_status()
    }

    pub async fn subscribe_to_active_room(&self, room_id: &RoomId) -> ActiveRoomSubscription {
        self.room_list.subscribe_to_active_room(room_id).await
    }

    /// Update the Tier 0 sliding-sync space working set (`[active_room] ∪ up to 6
    /// joined non-hidden space text rooms`, hard cap `7` total with recent visited
    /// rooms filling any remaining slots).
    pub async fn set_space_working_set(
        &self,
        context_seq: u64,
        active_room_id: Option<&RoomId>,
        space_room_ids: &[OwnedRoomId],
    ) -> bool {
        self.room_list
            .set_space_working_set(context_seq, active_room_id, space_room_ids)
            .await
    }

    /// Returns `true` if `room_id` is currently included in the applied
    /// sliding-sync room subscription set.
    pub fn is_room_subscribed(&self, room_id: &RoomId) -> bool {
        self.room_list.is_room_subscribed(room_id)
    }

    pub(crate) async fn evict_room_subscription(&self, room_id: &RoomId) {
        self.room_list.evict_room_subscription(room_id).await;
    }

    #[cfg(test)]
    pub(crate) fn set_test_sync_status(&self, lifecycle: SyncLifecycle, room_list: RoomListStatus) {
        self.room_list.set_sync_lifecycle(lifecycle, None);
        self.room_list.status.set_room_list(room_list);
    }

    #[cfg(test)]
    pub(crate) fn set_test_observing(&self, observing: bool) {
        self.room_list.set_observing(observing);
    }

    #[cfg(test)]
    pub(crate) async fn sticky_subscription_ids_for_test(&self) -> Vec<OwnedRoomId> {
        self.room_list.sticky_subscription_ids().await
    }

    pub(crate) async fn start(self: &Arc<Self>) -> Result<()> {
        let mut observers = self.observers.lock().await;
        match &*observers {
            ObserverSlot::Running(_) => {
                drop(observers);
                self.native.start().await;
                self.session.client.send_queue().set_enabled(true).await;
                return Ok(());
            }
            ObserverSlot::Stopped => {
                return Err(SessionLifecycleError::SyncRuntimeStoppedBeforeActivation.into());
            }
            ObserverSlot::Prepared => {}
        }

        self.room_list
            .set_sync_lifecycle(SyncLifecycle::SettingUp, None);
        self.room_list.register_event_handlers();
        let finalizer = SessionInvalidationFinalizer::new(
            self.room_list.client_id.clone(),
            self.room_list.events.clone(),
            self.room_list.status.clone(),
            self.state.clone(),
            self.invalidation_handler.clone(),
            self.runtime_id,
        );
        let runtime = SyncObserverRuntime::spawn(
            self.native.clone(),
            self.room_list.clone(),
            self.state.clone(),
            finalizer,
        );
        *observers = ObserverSlot::Running(runtime);
        drop(observers);

        self.native.start().await;
        self.session.client.send_queue().set_enabled(true).await;
        self.state.send_replace(SyncState::Running);
        self.room_list
            .set_sync_lifecycle(SyncLifecycle::Running, None);
        Ok(())
    }

    pub(crate) async fn stop(&self) {
        let runtime = {
            let mut observers = self.observers.lock().await;
            match std::mem::replace(&mut *observers, ObserverSlot::Stopped) {
                ObserverSlot::Running(runtime) => Some(runtime),
                ObserverSlot::Prepared | ObserverSlot::Stopped => None,
            }
        };

        if let Some(runtime) = runtime {
            runtime.shutdown(self.native.clone()).await;
        }

        self.state.send_replace(SyncState::Idle);
        self.room_list
            .set_sync_lifecycle(SyncLifecycle::Terminated, None);
    }
}
