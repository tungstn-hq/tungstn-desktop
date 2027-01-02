#[cfg(test)]
use std::collections::hash_map::Entry;
use std::sync::Arc;

use matrix_sdk::{RoomState, room::Room as MatrixRoom, ruma::RoomId};

use crate::error::{Result, SessionLifecycleError};

use crate::client::{ClientId, ClientManager, ClientRuntime, ClientSession};
use crate::room::RoomHandle;
use crate::space::SpaceHandle;
use crate::sync::{ClientSyncStatus, SyncService, inactive_status};

fn resolve_client_id<'a>(
    requested_client_id: Option<&'a str>,
    mut available_client_ids: impl Iterator<Item = &'a str>,
) -> Result<&'a str> {
    if let Some(client_id) = requested_client_id {
        return Ok(client_id);
    }

    Ok(available_client_ids
        .next()
        .ok_or_else(|| anyhow::anyhow!("No logged-in client"))?)
}

impl ClientSession {
    /// Resolve any room known to this Matrix session, regardless of membership or room type.
    pub fn known_room(&self, room_id: &RoomId) -> Option<MatrixRoom> {
        self.client.get_room(room_id)
    }

    /// Resolve a joined or invited non-space room visible in the room list.
    pub fn visible_non_space_room(&self, room_id: &RoomId) -> Option<MatrixRoom> {
        if self.is_hidden_vault_room(room_id) {
            return None;
        }
        self.known_room(room_id).filter(|room| {
            matches!(room.state(), RoomState::Joined | RoomState::Invited) && !room.is_space()
        })
    }

    /// Resolve a joined non-vault room or space visible in this session.
    pub fn visible_joined_room(&self, room_id: &RoomId) -> Option<MatrixRoom> {
        if self.is_hidden_vault_room(room_id) {
            return None;
        }
        self.known_room(room_id)
            .filter(|room| room.state() == RoomState::Joined)
    }
}

impl ClientManager {
    #[cfg(test)]
    pub(crate) fn try_insert_session(
        &self,
        session: Arc<ClientSession>,
    ) -> Option<Arc<ClientRuntime>> {
        let mut runtimes = self.runtimes.write();
        match runtimes.entry(session.id.clone()) {
            Entry::Vacant(entry) => {
                let runtime = Arc::new(ClientRuntime::new(session, self.events.clone()));
                entry.insert(runtime.clone());
                Some(runtime)
            }
            Entry::Occupied(_) => None,
        }
    }

    pub(crate) fn invalidate_gif_search_auth(&self, client_id: &str) {
        if let Some(gif_search) = self.gif_search.read().upgrade() {
            gif_search.clear_client(client_id);
        }
    }

    pub(crate) fn evict_warm_timelines(&self, client_id: &str) {
        if let Some(timelines) = self.timelines.read().upgrade() {
            timelines.evict_client(client_id);
        }
    }

    #[cfg(test)]
    pub(crate) fn replace_session_for_test(
        &self,
        session: Arc<ClientSession>,
    ) -> Option<Arc<ClientRuntime>> {
        let client_id = session.id.clone();
        let displaced = self.runtimes.write().insert(
            client_id.clone(),
            Arc::new(ClientRuntime::new(session, self.events.clone())),
        );
        self.invalidate_gif_search_auth(&client_id);
        self.evict_warm_timelines(&client_id);
        if let Some(runtime) = &displaced {
            drop(runtime.retire_observers());
        }
        displaced
    }

    pub(crate) fn get_runtime(&self, client_id: &str) -> Option<Arc<ClientRuntime>> {
        self.runtimes.read().get(client_id).cloned()
    }

    pub(crate) fn resolve_runtime(&self, client_id: Option<&str>) -> Result<Arc<ClientRuntime>> {
        let runtimes = self.runtimes.read();
        let resolved_client_id = resolve_client_id(
            client_id,
            runtimes.keys().map(|client_id| client_id.as_str()),
        )?;

        Ok(runtimes.get(resolved_client_id).cloned().ok_or_else(|| {
            SessionLifecycleError::ClientNotFound {
                client_id: resolved_client_id.to_owned(),
            }
        })?)
    }

    pub(crate) fn registered_sync_service(&self, client_id: &str) -> Option<Arc<SyncService>> {
        self.get_runtime(client_id)
            .and_then(|runtime| runtime.sync_service())
    }

    pub(crate) fn resolve_session(&self, client_id: Option<&str>) -> Result<Arc<ClientSession>> {
        Ok(self.resolve_runtime(client_id)?.session())
    }

    /// Check if any client is logged in.
    pub fn is_logged_in(&self) -> bool {
        !self.runtimes.read().is_empty()
    }

    /// Get a client session by ID.
    pub fn get_client(&self, client_id: &str) -> Option<Arc<ClientSession>> {
        self.get_runtime(client_id).map(|runtime| runtime.session())
    }

    pub fn client_sync_status(&self, client_id: &str) -> Result<ClientSyncStatus> {
        let runtime =
            self.get_runtime(client_id)
                .ok_or_else(|| SessionLifecycleError::ClientNotFound {
                    client_id: client_id.to_owned(),
                })?;

        Ok(runtime
            .sync_service()
            .map(|sync_service| sync_service.client_sync_status())
            .unwrap_or_else(|| inactive_status(client_id.to_owned())))
    }

    /// Mark a room as the actively viewed room for sliding-sync timeline updates.
    pub async fn subscribe_to_active_room(
        &self,
        client_id: &str,
        room_id: &RoomId,
    ) -> crate::sync::ActiveRoomSubscription {
        let sync_service = self.registered_sync_service(client_id);
        let Some(sync_service) = sync_service else {
            tracing::debug!(
                client_id,
                room_id = %room_id,
                "Skipping active room subscription because no sync service is registered"
            );
            return crate::sync::ActiveRoomSubscription::Inactive;
        };

        sync_service.subscribe_to_active_room(room_id).await
    }

    /// Get all client IDs.
    pub fn client_ids(&self) -> Vec<ClientId> {
        self.runtimes.read().keys().cloned().collect()
    }

    /// Replay initialized, generation-bound rails after a transport reconnect or event loss.
    pub async fn space_rail_snapshots(&self) -> Vec<tungstn_ipc_types::SpaceRailSnapshot> {
        let runtimes: Vec<_> = self.runtimes.read().values().cloned().collect();
        let mut rails = Vec::new();
        for runtime in runtimes {
            if let Some(snapshot) = runtime.initialized_rail_snapshot().await {
                rails.push(snapshot);
            }
        }
        rails
    }

    /// Get joined or invited non-space rooms for one client session.
    pub fn rooms_for_client(&self, client_id: &str) -> Result<Vec<RoomHandle>> {
        let session = self.resolve_session(Some(client_id))?;

        Ok(visible_rooms(&session)
            .into_iter()
            .filter(|room| !room.is_space())
            .map(|room| RoomHandle::from_matrix_room(&session.id, room))
            .collect())
    }

    /// Get all spaces across all clients (joined or invited).
    pub fn all_spaces(&self) -> Vec<SpaceHandle> {
        let runtimes = self.runtimes.read();
        runtimes
            .values()
            .flat_map(|runtime| {
                let session = runtime.session();
                visible_rooms(&session)
                    .into_iter()
                    .filter(|room| room.is_space())
                    .map(move |room| SpaceHandle::from_matrix_room(&session.id, room))
            })
            .collect()
    }

    /// Get joined or invited spaces for one client session.
    pub fn spaces_for_client(&self, client_id: &str) -> Result<Vec<SpaceHandle>> {
        let session = self.resolve_session(Some(client_id))?;

        Ok(visible_rooms(&session)
            .into_iter()
            .filter(|room| room.is_space())
            .map(|room| SpaceHandle::from_matrix_room(&session.id, room))
            .collect())
    }

    /// Immediately cancel background warming, drop Tier 1 guards, and evict
    /// Space-Predictive timelines for every authenticated client other than
    /// `active_client_id`.
    pub fn invalidate_other_clients_space_warming(&self, active_client_id: &str) {
        let coordinators: Vec<_> = {
            let runtimes = self.runtimes.read();
            runtimes
                .iter()
                .filter(|(id, _)| id.as_str() != active_client_id)
                .filter_map(|(_, runtime)| runtime.space_warming())
                .collect()
        };
        for coordinator in coordinators {
            coordinator.invalidate_all();
        }
    }
}

pub(super) fn visible_rooms(session: &ClientSession) -> Vec<matrix_sdk::room::Room> {
    let mut rooms: Vec<_> = session
        .client
        .joined_rooms()
        .into_iter()
        .filter(|room| !session.is_hidden_vault_room(room.room_id()))
        .collect();
    for invited in session.client.invited_rooms() {
        if !session.is_hidden_vault_room(invited.room_id())
            && !rooms.iter().any(|room| room.room_id() == invited.room_id())
        {
            rooms.push(invited);
        }
    }
    rooms
}

#[cfg(test)]
#[path = "registry_tests.rs"]
mod tests;
