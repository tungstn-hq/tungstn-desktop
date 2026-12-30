//! Notification domain commands.

pub(crate) mod routing;

use tungstn_ipc_types::GlobalNotificationState;

use super::helpers::room_handles_for_client;
use crate::error::{Result, project_core_error};
use crate::state::AppState;

async fn get_notification_state(
    state: &AppState,
    client_id: String,
) -> Result<GlobalNotificationState> {
    let room_handles = room_handles_for_client(state, &client_id)?;

    let mut rooms = Vec::with_capacity(room_handles.len());
    for handle in &room_handles {
        rooms.push(handle.notification_state().await);
    }

    let spaces = state
        .app
        .clients()
        .resolve_authenticated_client(Some(&client_id))
        .map_err(project_core_error)?
        .spaces()
        .space_notification_states()
        .await
        .map_err(project_core_error)?;

    Ok(GlobalNotificationState::new(rooms, spaces))
}
