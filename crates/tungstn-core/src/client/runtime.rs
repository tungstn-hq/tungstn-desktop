use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
};

use futures_util::StreamExt;
use matrix_sdk::sync::RoomUpdate;
use matrix_sdk::{
    Room, RoomState,
    notification_settings::NotificationSettings,
    ruma::{OwnedRoomId, RoomId},
};
use matrix_sdk_ui::spaces::{SpaceRoomList, SpaceService};
use parking_lot::RwLock;
use tokio::sync::{
    MappedMutexGuard, Mutex as AsyncMutex, MutexGuard, broadcast, broadcast::error::TryRecvError,
};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::{ClientSession, space_rail::SpaceRailObserver};
use crate::error::Result;
use crate::event_bus::{AppEvent, EventBus};
use crate::sync::SyncService;
use crate::verification::{
    RetiredVerificationLifecycle, RetiredVerificationResets, VerificationCoordinator,
    VerificationLifecycleCoordinator,
};
use tungstn_ipc_types::{SpaceNotificationState, SpaceRailSnapshot, SpaceRoomFilter};

static NEXT_RUNTIME_GENERATION: AtomicU64 = AtomicU64::new(1);

pub(crate) fn parent_space_ids_from_filters(
    filters: &[SpaceRoomFilter],
    room_id: &str,
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut parent_ids = Vec::new();
    for filter in filters {
        if filter.space_id == room_id {
            continue;
        }
        if !filter.room_ids.iter().any(|candidate| candidate == room_id) {
            continue;
        }
        if seen.insert(filter.space_id.clone()) {
            parent_ids.push(filter.space_id.clone());
        }
    }
    parent_ids
}

enum SpaceServiceState {
    Uninitialized,
    Ready(ReadySpaceService),
    Closed,
}

struct ReadySpaceService {
    // Share concurrent SDK mutations without keeping its sync observer alive.
    service: Weak<SpaceService>,
    rail: SpaceRailObserver,
    branches: HashMap<OwnedRoomId, Arc<SpaceBranchRuntime>>,
}

pub(super) struct SpaceBranchRuntime {
    room_list: Arc<SpaceRoomList>,
    revision: Arc<AtomicU64>,
    pagination_lock: AsyncMutex<()>,
    closed: CancellationToken,
    updates_task: JoinHandle<()>,
    cached_member_count: parking_lot::Mutex<Option<(u64, u64)>>,
}

impl SpaceBranchRuntime {
    pub(super) fn room_list(&self) -> &Arc<SpaceRoomList> {
        &self.room_list
    }

    pub(super) fn revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }

    pub(super) fn cached_member_count(&self) -> Option<(u64, u64)> {
        *self.cached_member_count.lock()
    }

    pub(super) fn set_cached_member_count(&self, count: u64, observed_sdk_count: u64) {
        *self.cached_member_count.lock() = Some((count, observed_sdk_count));
    }

    pub(super) fn clear_cached_member_count(&self) {
        *self.cached_member_count.lock() = None;
    }

    pub(super) async fn lock_pagination(&self) -> MutexGuard<'_, ()> {
        self.pagination_lock.lock().await
    }

    pub(super) fn is_closed(&self) -> bool {
        self.closed.is_cancelled()
    }

    pub(super) async fn cancelled(&self) {
        self.closed.cancelled().await;
    }

    pub(super) fn close(&self) {
        self.closed.cancel();
        self.updates_task.abort();
    }
}

impl Drop for SpaceBranchRuntime {
    fn drop(&mut self) {
        self.close();
    }
}

/// Runtime resources that must stay associated with one client session.
///
/// Code that also needs the manager's runtime registry must lock the registry
/// before calling a method that writes the sync-service slot. Never await the
/// space-service slot while holding a runtime-registry guard.
pub(crate) struct ClientRuntime {
    pub(crate) desktop_generation: uuid::Uuid,
    pub(super) profile_write_lock: Arc<AsyncMutex<()>>,
    session: Arc<ClientSession>,
    generation: u64,
    pub(super) retired: CancellationToken,
    pub(super) emoji_repair_lock: AsyncMutex<()>,
    pub(super) soundboard_vault_lock: AsyncMutex<()>,
    pub(super) soundboard_builtin_upload_lock: AsyncMutex<()>,
    pub(super) space_notification_write_lock: AsyncMutex<()>,
    pub(super) space_notification_ops:
        parking_lot::Mutex<HashMap<OwnedRoomId, (u64, CancellationToken)>>,
    pub(super) next_space_notification_op_id: AtomicU64,
    sync_service: RwLock<Option<Arc<SyncService>>>,
    retracted_knocks: RwLock<HashMap<OwnedRoomId, broadcast::Receiver<RoomUpdate>>>,
    space_service: AsyncMutex<SpaceServiceState>,
    events: Arc<EventBus>,
    verification: VerificationCoordinator,
    verification_lifecycle: Arc<VerificationLifecycleCoordinator>,
}

impl ClientRuntime {
    pub(crate) fn new(session: Arc<ClientSession>, events: Arc<EventBus>) -> Self {
        Self {
            session,
            desktop_generation: uuid::Uuid::new_v4(),
            generation: NEXT_RUNTIME_GENERATION.fetch_add(1, Ordering::Relaxed),
            retired: CancellationToken::new(),
            emoji_repair_lock: AsyncMutex::new(()),
            soundboard_vault_lock: AsyncMutex::new(()),
            soundboard_builtin_upload_lock: AsyncMutex::new(()),
            space_notification_write_lock: AsyncMutex::new(()),
            space_notification_ops: parking_lot::Mutex::new(HashMap::new()),
            next_space_notification_op_id: AtomicU64::new(0),
            profile_write_lock: Arc::new(AsyncMutex::new(())),
            sync_service: RwLock::new(None),
            retracted_knocks: RwLock::new(HashMap::new()),
            space_service: AsyncMutex::new(SpaceServiceState::Uninitialized),
            events,
            verification: VerificationCoordinator::new(),
            verification_lifecycle: Arc::new(VerificationLifecycleCoordinator::new()),
        }
    }

    pub(crate) fn session(&self) -> Arc<ClientSession> {
        self.session.clone()
    }

    pub(crate) fn client_id(&self) -> &str {
        &self.session.id
    }

    pub(super) fn emit_event(&self, event: AppEvent) {
        self.events.emit(event);
    }

    pub(super) fn mark_knock_retracted(
        &self,
        room_id: OwnedRoomId,
        updates: broadcast::Receiver<RoomUpdate>,
    ) {
        self.retracted_knocks.write().insert(room_id, updates);
    }

    pub(super) fn clear_knock_retracted(&self, room_id: &RoomId) {
        self.retracted_knocks.write().remove(room_id);
    }

    pub(super) fn is_knock_retracted(&self, room_id: &RoomId) -> bool {
        let mut retracted = self.retracted_knocks.write();
        let Some(updates) = retracted.get_mut(room_id) else {
            return false;
        };

        if drain_retracted_knock_updates(updates) {
            retracted.remove(room_id);
            false
        } else {
            true
        }
    }

    pub(crate) fn sync_service(&self) -> Option<Arc<SyncService>> {
        self.sync_service.read().clone()
    }

    pub(crate) fn take_sync_service(&self) -> Option<Arc<SyncService>> {
        self.sync_service.write().take()
    }

    pub(crate) fn take_sync_service_if(
        &self,
        predicate: impl FnOnce(&Arc<SyncService>) -> bool,
    ) -> Option<Arc<SyncService>> {
        let mut sync_service = self.sync_service.write();
        if sync_service.as_ref().is_some_and(predicate) {
            sync_service.take()
        } else {
            None
        }
    }

    pub(crate) fn try_register_sync_service(&self, sync_service: Arc<SyncService>) -> bool {
        let mut registered = self.sync_service.write();
        if registered.is_some() {
            return false;
        }

        *registered = Some(sync_service);
        true
    }

    pub(crate) fn verification(&self) -> &VerificationCoordinator {
        &self.verification
    }

    pub(crate) fn verification_lifecycle(&self) -> &Arc<VerificationLifecycleCoordinator> {
        &self.verification_lifecycle
    }

    pub(crate) fn retire_observers(
        &self,
    ) -> (RetiredVerificationResets, RetiredVerificationLifecycle) {
        self.retired.cancel();
        let homeserver = self.session.client.homeserver().to_string();
        crate::room::members::clear_power_level_tags_miss_cache_for_client(
            self.client_id(),
            &homeserver,
        );
        (
            self.verification.close_and_take(),
            self.verification_lifecycle.close_and_take(),
        )
    }

    pub(super) fn check_rail_generation(&self, expected: Option<u64>) -> Result<()> {
        if self.retired.is_cancelled() || expected.is_some_and(|g| g != self.generation) {
            return Err(anyhow::anyhow!("Client runtime is closed: {}", self.client_id()).into());
        }
        Ok(())
    }

    async fn ready_space_service(&self) -> Result<MappedMutexGuard<'_, ReadySpaceService>> {
        let mut state = self.space_service.lock().await;
        self.check_rail_generation(None)?;
        if matches!(*state, SpaceServiceState::Uninitialized) {
            let rail = SpaceRailObserver::new(
                self.session.client.clone(),
                self.client_id(),
                self.generation,
                self.events.clone(),
                self.retired.clone(),
                self.session.hidden_vault_rooms.clone(),
            )
            .await?;
            self.check_rail_generation(None)?;
            *state = SpaceServiceState::Ready(ReadySpaceService {
                service: Weak::new(),
                rail,
                branches: HashMap::new(),
            });
        }
        MutexGuard::try_map(state, |state| match state {
            SpaceServiceState::Ready(ready) => Some(ready),
            SpaceServiceState::Uninitialized | SpaceServiceState::Closed => None,
        })
        .map_err(|_| anyhow::anyhow!("Client runtime is closed: {}", self.session.id).into())
    }

    pub(super) async fn get_or_init_space_service(&self) -> Result<Arc<SpaceService>> {
        let mut ready = self.ready_space_service().await?;
        if let Some(service) = ready.service.upgrade() {
            return Ok(service);
        }
        let service = Arc::new(SpaceService::new(self.session.client.clone()).await);
        self.check_rail_generation(None)?;
        ready.service = Arc::downgrade(&service);
        Ok(service)
    }

    pub(super) async fn space_room_filters(&self) -> Result<Vec<SpaceRoomFilter>> {
        let ready = self.ready_space_service().await?;
        self.check_rail_generation(None)?;
        Ok(ready.rail.room_filters())
    }

    pub(super) async fn descendant_joined_rooms(&self, space_id: &str) -> Result<Vec<String>> {
        let ready = self.ready_space_service().await?;
        self.check_rail_generation(None)?;
        Ok(ready.rail.descendant_joined_rooms(space_id))
    }

    pub(super) async fn space_notification_states(&self) -> Result<Vec<SpaceNotificationState>> {
        let ready = self.ready_space_service().await?;
        self.check_rail_generation(None)?;
        Ok(ready.rail.space_notification_states(self.client_id()))
    }

    pub(super) async fn space_notification_settings(&self) -> Result<NotificationSettings> {
        let ready = self.ready_space_service().await?;
        self.check_rail_generation(None)?;
        Ok(ready.rail.notification_settings())
    }

    pub(super) async fn refresh_space_rail_notifications(&self) {
        if self.retired.is_cancelled() {
            return;
        }
        let sender = {
            let Ok(ready) = self.ready_space_service().await else {
                return;
            };
            if self.retired.is_cancelled() {
                return;
            }
            ready.rail.notification_refresh_sender()
        };
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
        if sender.send(ack_tx).is_err() {
            return;
        }
        tokio::select! {
            biased;
            () = self.retired.cancelled() => {}
            _ = ack_rx => {}
        }
    }

    /// Resolve all joined parent Matrix Spaces containing `room_id`, deduplicated in rail order.
    pub(crate) async fn joined_parent_spaces_for_room(&self, room_id: &str) -> Result<Vec<Room>> {
        let filters = self.space_room_filters().await?;
        let mut parents = Vec::new();
        for space_id in parent_space_ids_from_filters(&filters, room_id) {
            let Ok(space_id) = OwnedRoomId::try_from(space_id) else {
                continue;
            };
            if let Some(space_room) = self.session.known_room(&space_id)
                && space_room.state() == RoomState::Joined
                && space_room.is_space()
                && !self.session.is_hidden_vault_room(space_room.room_id())
            {
                parents.push(space_room);
            }
        }
        Ok(parents)
    }

    pub(super) async fn space_rail_snapshot(&self) -> Result<SpaceRailSnapshot> {
        let ready = self.ready_space_service().await?;
        if self.retired.is_cancelled() {
            return Err(anyhow::anyhow!("Client runtime is closed: {}", self.client_id()).into());
        }
        Ok(ready.rail.snapshot())
    }

    pub(super) async fn space_rail_snapshot_and_filters(
        &self,
    ) -> Result<(SpaceRailSnapshot, Vec<SpaceRoomFilter>)> {
        let ready = self.ready_space_service().await?;
        self.check_rail_generation(None)?;
        Ok(ready.rail.snapshot_and_filters())
    }

    pub(super) async fn save_space_rail_order(&self, roots: &[String]) -> Result<Vec<String>> {
        self.ready_space_service().await?.rail.reorder(roots).await
    }

    pub(super) async fn initialized_rail_snapshot(&self) -> Option<SpaceRailSnapshot> {
        let guard = self.space_service.lock().await;
        match &*guard {
            SpaceServiceState::Ready(ready) if !self.retired.is_cancelled() => {
                Some(ready.rail.snapshot())
            }
            _ => None,
        }
    }

    pub(super) async fn get_or_init_space_branch(
        &self,
        space_id: OwnedRoomId,
    ) -> Result<Arc<SpaceBranchRuntime>> {
        let mut ready = self.ready_space_service().await?;
        let branches = &mut ready.branches;

        if let Some(branch) = branches.get(&space_id) {
            return Ok(branch.clone());
        }

        let room_list =
            Arc::new(SpaceRoomList::new(self.session.client.clone(), space_id.clone()).await);
        let (_, mut updates) = room_list.subscribe_to_room_updates().await;
        let revision = Arc::new(AtomicU64::new(0));
        let task_revision = revision.clone();
        let events = self.events.clone();
        let client_id = self.session.id.clone();
        let event_space_id = space_id.to_string();
        let event_branch_id = event_space_id.clone();
        let closed = CancellationToken::new();
        let task_closed = closed.clone();
        let updates_task = tokio::spawn(async move {
            let observe = async {
                while updates.next().await.is_some() {
                    let revision = task_revision.fetch_add(1, Ordering::AcqRel) + 1;
                    events.emit(AppEvent::SpaceBranchUpdated {
                        client_id: client_id.clone(),
                        branch_id: event_branch_id.clone(),
                        space_id: event_space_id.clone(),
                        revision,
                    });
                }
            };
            task_closed.run_until_cancelled(observe).await;
        });

        let branch = Arc::new(SpaceBranchRuntime {
            room_list,
            revision,
            pagination_lock: AsyncMutex::new(()),
            closed,
            updates_task,
            cached_member_count: parking_lot::Mutex::new(None),
        });
        branches.insert(space_id, branch.clone());
        Ok(branch)
    }

    pub(super) async fn space_branch(
        &self,
        space_id: &OwnedRoomId,
    ) -> Option<Arc<SpaceBranchRuntime>> {
        let state = self.space_service.lock().await;
        match &*state {
            SpaceServiceState::Ready(ready) => ready.branches.get(space_id).cloned(),
            SpaceServiceState::Uninitialized | SpaceServiceState::Closed => None,
        }
    }

    pub(super) async fn is_open_space_branch(
        &self,
        space_id: &OwnedRoomId,
        branch: &Arc<SpaceBranchRuntime>,
    ) -> bool {
        if self.retired.is_cancelled() {
            return false;
        }
        let state = self.space_service.lock().await;
        match &*state {
            SpaceServiceState::Ready(ready) => ready
                .branches
                .get(space_id)
                .is_some_and(|current| Arc::ptr_eq(current, branch)),
            SpaceServiceState::Uninitialized | SpaceServiceState::Closed => false,
        }
    }

    pub(super) async fn remove_space_branch(&self, space_id: &OwnedRoomId) -> bool {
        let mut state = self.space_service.lock().await;
        match &mut *state {
            SpaceServiceState::Ready(ready) => {
                if let Some(branch) = ready.branches.remove(space_id) {
                    branch.close();
                    true
                } else {
                    false
                }
            }
            SpaceServiceState::Uninitialized | SpaceServiceState::Closed => false,
        }
    }

    pub(crate) async fn take_and_close_space_service(&self) -> Option<Arc<SpaceService>> {
        let mut state = self.space_service.lock().await;
        match std::mem::replace(&mut *state, SpaceServiceState::Closed) {
            SpaceServiceState::Ready(ready) => {
                for branch in ready.branches.values() {
                    branch.close();
                }
                ready.rail.close().await;
                ready.service.upgrade()
            }
            SpaceServiceState::Uninitialized | SpaceServiceState::Closed => None,
        }
    }

    #[cfg(test)]
    pub(crate) fn lock_sync_service_for_test(
        &self,
    ) -> parking_lot::RwLockWriteGuard<'_, Option<Arc<SyncService>>> {
        self.sync_service.write()
    }

    #[cfg(test)]
    pub(crate) async fn initialized_space_service_for_test(&self) -> Option<Arc<SpaceService>> {
        match &*self.space_service.lock().await {
            SpaceServiceState::Ready(ready) => ready.service.upgrade(),
            SpaceServiceState::Uninitialized | SpaceServiceState::Closed => None,
        }
    }

    #[cfg(test)]
    pub(crate) fn verification_is_closed_for_test(&self) -> bool {
        self.verification.is_closed_for_test() && self.verification_lifecycle.is_closed_for_test()
    }
}

fn drain_retracted_knock_updates(updates: &mut broadcast::Receiver<RoomUpdate>) -> bool {
    loop {
        match updates.try_recv() {
            Ok(
                RoomUpdate::Left { .. } | RoomUpdate::Joined { .. } | RoomUpdate::Invited { .. },
            )
            | Err(TryRecvError::Lagged(_) | TryRecvError::Closed) => {
                return true;
            }
            Ok(RoomUpdate::Knocked { .. }) => {}
            Err(TryRecvError::Empty) => return false,
        }
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::broadcast;

    use super::drain_retracted_knock_updates;

    #[test]
    fn drain_retracted_knock_updates_terminates_on_empty_and_closed_channels() {
        let (tx, mut rx) = broadcast::channel(4);
        assert!(!drain_retracted_knock_updates(&mut rx));

        drop(tx);
        assert!(drain_retracted_knock_updates(&mut rx));
    }
}
