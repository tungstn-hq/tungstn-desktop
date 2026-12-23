use super::find_known_space_handle;
use crate::commands::error_projection::{map_command_error, sanitize_err};
use crate::error::Result;
use crate::state::AppState;
use tungstn_ipc_types::{MemberInfo, RoomModerationState};

pub(super) async fn get_space_members(
    state: &AppState,
    client_id: String,
    space_id: String,
) -> Result<Vec<MemberInfo>> {
    find_known_space_handle(state, &client_id, &space_id)?
        .room_members()
        .members()
        .await
        .map_err(|error| {
            map_command_error(
                error,
                "Failed to get space members",
                "Failed to get space members",
            )
        })
}

pub(super) async fn get_space_moderation_state(
    state: &AppState,
    client_id: String,
    space_id: String,
) -> Result<RoomModerationState> {
    find_known_space_handle(state, &client_id, &space_id)?
        .room_members()
        .moderation_state()
        .await
        .map_err(|error| {
            map_command_error(
                error,
                "Failed to get space moderation state",
                "Failed to load space moderation state",
            )
        })
}

pub(super) async fn mute_space_user(
    state: &AppState,
    client_id: String,
    space_id: String,
    user_id: String,
) -> Result<()> {
    let members = find_known_space_handle(state, &client_id, &space_id)?.room_members();
    members
        .mute_user(&user_id)
        .await
        .map_err(sanitize_err("Failed to mute user"))
}

pub(super) async fn unmute_space_user(
    state: &AppState,
    client_id: String,
    space_id: String,
    user_id: String,
) -> Result<()> {
    let members = find_known_space_handle(state, &client_id, &space_id)?.room_members();
    members
        .unmute_user(&user_id)
        .await
        .map_err(sanitize_err("Failed to unmute user"))
}

pub(super) async fn kick_space_user(
    state: &AppState,
    client_id: String,
    space_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<()> {
    find_known_space_handle(state, &client_id, &space_id)?
        .room_members()
        .kick_user(&user_id, reason.as_deref())
        .await
        .map_err(sanitize_err("Failed to remove user from space"))
}

pub(super) async fn ban_space_user(
    state: &AppState,
    client_id: String,
    space_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<()> {
    let members = find_known_space_handle(state, &client_id, &space_id)?.room_members();
    members
        .ban_user(&user_id, reason.as_deref())
        .await
        .map_err(sanitize_err("Failed to ban user"))
}

pub(super) async fn unban_space_user(
    state: &AppState,
    client_id: String,
    space_id: String,
    user_id: String,
) -> Result<()> {
    let members = find_known_space_handle(state, &client_id, &space_id)?.room_members();
    members
        .unban_user(&user_id)
        .await
        .map_err(sanitize_err("Failed to unban user"))
}
