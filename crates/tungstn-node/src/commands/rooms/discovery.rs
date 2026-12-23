use tungstn_ipc_types::{MyProfile, RoomVersionsCapability};

use super::super::error_projection::map_command_error;
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands) async fn get_room_versions_capability(
    state: &AppState,
    client_id: String,
) -> Result<RoomVersionsCapability> {
    async {
        let capabilities = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .homeserver_capabilities();
        capabilities.room_versions().await
    }
    .await
    .map_err(|error| {
        map_command_error(
            error,
            "Failed to get room versions capability",
            "Failed to get room version support",
        )
    })
}

pub(in crate::commands) async fn get_my_profile(
    state: &AppState,
    client_id: Option<String>,
) -> Result<MyProfile> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(client_id.as_deref())?
            .profile();
        profile.get_my_profile().await
    }
    .await
    .map_err(|error| map_command_error(error, "Failed to get profile", "Failed to get profile"))
}
