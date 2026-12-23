//! Room access and visibility commands.

use tungstn_ipc_types::{
    RoomAccessSettingsState, RoomDirectoryVisibility, RoomGuestAccess, RoomHistoryVisibility,
    RoomJoinRule,
};

use super::super::error_projection::sanitize_err;
use super::super::helpers::with_known_room_handle;
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms) async fn get_room_access_settings(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomAccessSettingsState> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        Ok(handle.settings().access_state().await)
    })
    .await
}

pub(in crate::commands::rooms) async fn set_room_join_rule(
    state: &AppState,
    client_id: String,
    room_id: String,
    join_rule: RoomJoinRule,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .set_join_rule(join_rule)
            .await
            .map_err(sanitize_err("Failed to update room access"))
    })
    .await
}

pub(in crate::commands::rooms) async fn set_room_guest_access(
    state: &AppState,
    client_id: String,
    room_id: String,
    guest_access: RoomGuestAccess,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .set_guest_access(guest_access)
            .await
            .map_err(sanitize_err("Failed to update guest access"))
    })
    .await
}

pub(in crate::commands::rooms) async fn set_room_history_visibility(
    state: &AppState,
    client_id: String,
    room_id: String,
    history_visibility: RoomHistoryVisibility,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .set_history_visibility(history_visibility)
            .await
            .map_err(sanitize_err("Failed to update history visibility"))
    })
    .await
}

pub(in crate::commands::rooms) async fn enable_room_encryption(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .enable_encryption()
            .await
            .map_err(sanitize_err("Failed to enable room encryption"))
    })
    .await
}

pub(in crate::commands::rooms) async fn set_room_canonical_alias(
    state: &AppState,
    client_id: String,
    room_id: String,
    canonical_alias: Option<String>,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .set_canonical_alias(canonical_alias)
            .await
            .map_err(sanitize_err("Failed to update canonical alias"))
    })
    .await
}

pub(in crate::commands::rooms) async fn add_room_local_alias(
    state: &AppState,
    client_id: String,
    room_id: String,
    alias: String,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .add_local_alias(alias)
            .await
            .map_err(sanitize_err("Failed to add room alias"))
    })
    .await
}

pub(in crate::commands::rooms) async fn remove_room_local_alias(
    state: &AppState,
    client_id: String,
    room_id: String,
    alias: String,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .remove_local_alias(alias)
            .await
            .map_err(sanitize_err("Failed to remove room alias"))
    })
    .await
}

pub(in crate::commands::rooms) async fn set_room_directory_visibility(
    state: &AppState,
    client_id: String,
    room_id: String,
    visibility: RoomDirectoryVisibility,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .set_directory_visibility(visibility)
            .await
            .map_err(sanitize_err("Failed to update room directory visibility"))
    })
    .await
}
