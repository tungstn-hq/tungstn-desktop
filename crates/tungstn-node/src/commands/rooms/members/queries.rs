use tungstn_ipc_types::{MemberInfo, Permissions, RoomModerationState};

use crate::commands::error_projection::map_command_error;
use crate::commands::helpers::{with_known_room_handle, with_visible_non_space_room_handle};
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms) async fn get_room_permissions(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<Permissions> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        Ok(handle.room_members().permissions().await)
    })
    .await
}

pub(in crate::commands::rooms) async fn get_room_members(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<Vec<MemberInfo>> {
    let error_message = format!("Failed to get room members for {room_id}");
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .members()
            .await
            .map_err(|error| map_command_error(error, &error_message, "Failed to get room members"))
    })
    .await
}

pub(in crate::commands::rooms) async fn get_room_moderation_state(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomModerationState> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .moderation_state()
            .await
            .map_err(|error| {
                map_command_error(
                    error,
                    "Failed to get room moderation state",
                    "Failed to load room moderation state",
                )
            })
    })
    .await
}
