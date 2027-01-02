use matrix_sdk::ruma::OwnedRoomId;
use matrix_sdk::ruma::api::client::account::request_openid_token;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroize as _;

use super::{
    ClientManager, ClientRuntime, capabilities::HomeserverCapabilitiesHandle, media::MediaHandle,
    profile::ProfileHandle, space_directory::SpaceDirectoryHandle,
};
use crate::background_budget::HomeserverBackgroundBudget;
use crate::error::Result;
use crate::room::RoomHandle;
use crate::space_warming::SpaceWarmCoordinator;
use crate::timeline_manager::TimelineManager;

/// Internal short-lived Matrix OpenID token proving account identity to a verifying service.
///
/// Kept strictly crate-internal so raw OpenID tokens never cross the IPC boundary to the renderer.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct MatrixOpenIdToken {
    pub(crate) access_token: String,
    pub(crate) token_type: String,
    pub(crate) matrix_server_name: String,
    pub(crate) expires_in: u64,
}

impl Drop for MatrixOpenIdToken {
    fn drop(&mut self) {
        self.access_token.zeroize();
    }
}

impl std::fmt::Debug for MatrixOpenIdToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MatrixOpenIdToken")
            .field("access_token", &"[REDACTED]")
            .field("token_type", &self.token_type)
            .field("matrix_server_name", &self.matrix_server_name)
            .field("expires_in", &self.expires_in)
            .finish()
    }
}

/// A supplied room ID could not be parsed as a Matrix room ID.
#[derive(Debug, thiserror::Error)]
#[error("Invalid room ID")]
pub struct InvalidRoomId;

/// A cloneable handle to one exact authenticated client generation.
///
/// The handle keeps the runtime generation it was resolved from. It never
/// re-resolves by client ID, so a same-ID replacement cannot retarget an
/// already acquired capability handle. Removing the generation from the
/// manager does not revoke handles that were already acquired; this preserves
/// the existing policy that resolved operations may finish during teardown.
#[derive(Clone)]
pub struct AuthenticatedClient {
    runtime: Arc<ClientRuntime>,
    transition_lock: Arc<AsyncMutex<()>>,
}

impl AuthenticatedClient {
    pub(super) fn new(runtime: Arc<ClientRuntime>, transition_lock: Arc<AsyncMutex<()>>) -> Self {
        Self {
            runtime,
            transition_lock,
        }
    }

    /// Return the stable external ID shared by this runtime generation.
    pub fn client_id(&self) -> &str {
        self.runtime.client_id()
    }

    /// Access profile operations for this exact client generation.
    pub fn profile(&self) -> ProfileHandle {
        ProfileHandle::new(
            self.runtime.session(),
            self.runtime.profile_write_lock.clone(),
        )
    }

    /// Access homeserver capabilities for this exact client generation.
    pub fn homeserver_capabilities(&self) -> HomeserverCapabilitiesHandle {
        HomeserverCapabilitiesHandle::new(self.runtime.session())
    }

    /// Resolve any SDK-known room in this exact runtime generation.
    pub fn known_room(
        &self,
        room_id: &str,
    ) -> std::result::Result<Option<RoomHandle>, InvalidRoomId> {
        let room_id: OwnedRoomId = room_id.parse().map_err(|_| InvalidRoomId)?;
        let session = self.runtime.session();
        Ok(session
            .known_room(&room_id)
            .map(|room| RoomHandle::from_matrix_room(&session.id, room)))
    }

    /// Resolve a joined or invited non-space room visible in this generation.
    ///
    /// Invalid IDs intentionally resolve to `None`, matching room-list lookup
    /// policy where malformed and unknown room references are indistinguishable.
    pub fn visible_non_space_room(&self, room_id: &str) -> Option<RoomHandle> {
        let room_id: OwnedRoomId = room_id.parse().ok()?;
        let session = self.runtime.session();
        session
            .visible_non_space_room(&room_id)
            .map(|room| RoomHandle::from_matrix_room(&session.id, room))
    }

    /// Resolve a joined non-vault room or space visible in this generation.
    ///
    /// Invalid IDs intentionally resolve to `None`, matching room-list lookup
    /// policy where malformed and unknown room references are indistinguishable.
    pub fn visible_joined_room(&self, room_id: &str) -> Option<RoomHandle> {
        let room_id: OwnedRoomId = room_id.parse().ok()?;
        let session = self.runtime.session();
        session
            .visible_joined_room(&room_id)
            .map(|room| RoomHandle::from_matrix_room(&session.id, room))
    }

    /// Resolve all joined non-vault ancestor Matrix Spaces containing `room_id`,
    /// ordered closest-ancestor-first with cycles ignored and `room_id` excluded.
    pub async fn joined_ancestor_spaces_for_room(&self, room_id: &str) -> Result<Vec<RoomHandle>> {
        let session = self.runtime.session();
        let spaces = self
            .runtime
            .joined_ancestor_spaces_closest_first(room_id)
            .await?;
        Ok(spaces
            .into_iter()
            .map(|space| RoomHandle::from_matrix_room(&session.id, space))
            .collect())
    }

    /// Return the latest sync lifecycle and room-list loading status for this runtime generation.
    pub fn client_sync_status(&self) -> crate::sync::ClientSyncStatus {
        self.runtime
            .sync_service()
            .map(|sync_service| sync_service.client_sync_status())
            .unwrap_or_else(|| crate::sync::inactive_status(self.client_id().to_owned()))
    }

    /// Whether this exact runtime generation's room-list sync has completed
    /// its initial load.
    pub fn is_room_list_loaded(&self) -> bool {
        self.runtime.sync_service().is_some_and(|sync_service| {
            matches!(
                sync_service.client_sync_status().room_list,
                crate::sync::RoomListStatus::Loaded { .. }
            )
        })
    }

    /// Subscribe this exact runtime generation to active-room updates.
    pub async fn subscribe_to_active_room(
        &self,
        room: &RoomHandle,
    ) -> crate::sync::ActiveRoomSubscription {
        let Some(sync_service) = self.runtime.sync_service() else {
            tracing::debug!(
                client_id = self.client_id(),
                room_id = room.room_id(),
                "Skipping active room subscription because no sync service is registered"
            );
            return crate::sync::ActiveRoomSubscription::Inactive;
        };

        sync_service
            .subscribe_to_active_room(room.matrix_room().room_id())
            .await
    }

    /// Whether `room` is currently in the applied Tier 0 sliding-sync room
    /// subscription set for this runtime generation.
    pub fn is_room_subscribed(&self, room: &RoomHandle) -> bool {
        self.runtime
            .sync_service()
            .is_some_and(|sync| sync.is_room_subscribed(room.matrix_room().room_id()))
    }

    /// Borrow the active space-warming coordinator owned by this runtime
    /// generation, if initialized.
    pub fn space_warming(&self) -> Option<Arc<SpaceWarmCoordinator>> {
        self.runtime.space_warming()
    }

    /// Capture pre-open warming state for `room` before modifying active-room
    /// sliding-sync subscriptions.
    pub fn timeline_open_warm_context(
        &self,
        room: &RoomHandle,
    ) -> crate::timeline_manager::TimelineOpenWarmContext {
        let space_warming = self.runtime.space_warming();
        let matrix_room = room.matrix_room();
        let room_id = matrix_room.room_id();
        let was_tier0_subscribed = self
            .runtime
            .sync_service()
            .is_some_and(|sync| sync.is_room_subscribed(room_id));
        let was_tier1_cached = space_warming
            .as_ref()
            .is_some_and(|coordinator| coordinator.has_tier1_room(room_id));
        crate::timeline_manager::TimelineOpenWarmContext {
            was_tier0_subscribed,
            was_tier1_cached,
            space_warming,
        }
    }

    /// Clear any active Tier 1 guards and Space-Predictive warm timelines for
    /// this runtime generation.
    pub fn invalidate_space_warming(&self) {
        if let Some(coordinator) = self.runtime.space_warming() {
            coordinator.invalidate_all();
        }
    }

    /// Update the bounded space-context warming working set for this exact
    /// authenticated runtime generation.
    pub async fn set_warming_context(
        &self,
        background_budget: Arc<HomeserverBackgroundBudget>,
        timelines: Arc<TimelineManager>,
        context_seq: u64,
        scope_key: String,
        active_room_id: Option<String>,
        candidates: Vec<tungstn_ipc_types::WarmingCandidate>,
    ) -> tungstn_ipc_types::SetWarmingContextResult {
        let Some(coordinator) = self
            .runtime
            .get_or_init_space_warming(background_budget, timelines)
        else {
            return tungstn_ipc_types::SetWarmingContextResult::skipped();
        };
        let sync_service = self.runtime.sync_service();
        Box::pin(coordinator.set_warming_context(
            sync_service,
            context_seq,
            scope_key,
            active_room_id,
            candidates,
        ))
        .await
    }

    /// Access media fetch operations for this exact client generation.
    pub fn media(&self) -> MediaHandle {
        MediaHandle::new(self.runtime.session(), self.runtime.retired.clone())
    }

    /// Access space hierarchy and child operations for this exact generation.
    pub fn spaces(&self) -> SpaceDirectoryHandle {
        SpaceDirectoryHandle::new(self.runtime.clone(), self.transition_lock.clone())
    }

    /// Request a short-lived Matrix OpenID token for this exact authenticated client generation.
    ///
    /// The returned token proves account identity via `/_matrix/federation/v1/openid/userinfo`
    /// and never exposes the Matrix session access token.
    pub(crate) async fn request_openid_token(&self) -> Result<MatrixOpenIdToken> {
        let matrix_client = self.matrix_client();
        let user_id = matrix_client
            .user_id()
            .ok_or_else(|| crate::error::CoreError::msg("Client is not logged in"))?
            .to_owned();
        let response = matrix_client
            .send(request_openid_token::v3::Request::new(user_id))
            .await
            .map_err(matrix_sdk::Error::from)?;
        Ok(MatrixOpenIdToken {
            access_token: response.access_token,
            token_type: response.token_type.as_str().to_owned(),
            matrix_server_name: response.matrix_server_name.to_string(),
            expires_in: response.expires_in.as_secs(),
        })
    }

    pub(crate) fn matrix_client(&self) -> matrix_sdk::Client {
        self.runtime.session().client.clone()
    }
}

impl ClientManager {
    /// Resolve one authenticated client generation.
    ///
    /// Passing `None` preserves the existing implicit-client selection policy.
    pub fn resolve_authenticated_client(
        &self,
        client_id: Option<&str>,
    ) -> Result<AuthenticatedClient> {
        let runtime = self.resolve_runtime(client_id)?;
        let transition_lock = self.session_transitions.lock_for(runtime.client_id());
        Ok(AuthenticatedClient::new(runtime, transition_lock))
    }
}

#[cfg(test)]
mod authenticated_tests;
