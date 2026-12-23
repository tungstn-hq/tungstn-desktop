use crate::commands::error_projection::sanitize_err;
use crate::commands::helpers::with_known_room_handle;
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms) async fn mute_room_user(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        let members = handle.room_members();
        members
            .mute_user(&user_id)
            .await
            .map_err(sanitize_err("Failed to mute user"))
    })
    .await
}

pub(in crate::commands::rooms) async fn unmute_room_user(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        let members = handle.room_members();
        members
            .unmute_user(&user_id)
            .await
            .map_err(sanitize_err("Failed to unmute user"))
    })
    .await
}

pub(in crate::commands::rooms) async fn kick_room_user(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        let members = handle.room_members();
        members
            .kick_user(&user_id, reason.as_deref())
            .await
            .map_err(sanitize_err("Failed to kick user"))
    })
    .await
}

pub(in crate::commands::rooms) async fn ban_room_user(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        let members = handle.room_members();
        members
            .ban_user(&user_id, reason.as_deref())
            .await
            .map_err(sanitize_err("Failed to ban user"))
    })
    .await
}

pub(in crate::commands::rooms) async fn unban_room_user(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        let members = handle.room_members();
        members
            .unban_user(&user_id)
            .await
            .map_err(sanitize_err("Failed to unban user"))
    })
    .await
}
