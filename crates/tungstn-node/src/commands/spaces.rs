//! Space commands.

mod appearance;
mod members;
pub(crate) mod routing;

use tungstn_core::client::{SpaceDirectoryHandle, SpaceOrderError};
use tungstn_ipc_types::{
    RoomDirectoryVisibility, RoomNotificationModeSetting, SpaceBranchSnapshot, SpaceGuestAccess,
    SpaceHistoryVisibility, SpaceJoinRule, SpaceNotificationUpdateResult, SpaceRailSnapshot,
    SpaceRoomFilter, SpaceSettingsState, SpaceSummary,
};

use super::error_projection::{log_command_error, sanitize_err};
use super::helpers::find_known_space_handle;
use crate::error::{CommandError, ErrorKind, Result, project_core_error};
use crate::state::AppState;

fn space_directory(
    state: &AppState,
    client_id: &str,
) -> std::result::Result<SpaceDirectoryHandle, tungstn_core::error::CoreError> {
    Ok(state
        .app
        .clients()
        .resolve_authenticated_client(Some(client_id))?
        .spaces())
}

async fn get_spaces(state: &AppState, client_id: String) -> Result<Vec<SpaceSummary>> {
    Ok(space_directory(state, &client_id)
        .map_err(project_core_error)?
        .summaries()
        .await)
}

async fn get_space_rail_snapshot(state: &AppState, client_id: String) -> Result<SpaceRailSnapshot> {
    space_directory(state, &client_id)
        .map_err(project_core_error)?
        .space_rail_snapshot()
        .await
        .map_err(project_core_error)
}

async fn get_space_room_filters(
    state: &AppState,
    client_id: String,
) -> Result<Vec<SpaceRoomFilter>> {
    space_directory(state, &client_id)
        .map_err(project_core_error)?
        .space_room_filters()
        .await
        .map_err(project_core_error)
}

async fn set_space_order(
    state: &AppState,
    client_id: String,
    ordered_space_ids: Vec<String>,
    generation: Option<u64>,
) -> Result<()> {
    if ordered_space_ids.is_empty() {
        return Ok(());
    }
    super::helpers::find_authenticated_client(state, Some(&client_id))?
        .spaces()
        .reorder_space_rail(ordered_space_ids, generation)
        .await
        .map_err(|error| match error {
            SpaceOrderError::InvalidId | SpaceOrderError::NotSpace => {
                CommandError::invalid_arguments(error.to_string())
            }
            SpaceOrderError::UnknownSpace => {
                CommandError::new(ErrorKind::RoomNotFound, "Space not found")
            }
            SpaceOrderError::Write(cause) => {
                log_command_error("Failed to update space order", &cause);
                CommandError::new(ErrorKind::Other, "Failed to update space order")
            }
        })
}

async fn add_space_child(
    state: &AppState,
    client_id: String,
    parent_space_id: String,
    child_id: String,
) -> Result<()> {
    async {
        space_directory(state, &client_id)?
            .add_space_child(&parent_space_id, &child_id)
            .await
    }
    .await
    .map_err(|e| {
        log_command_error("Failed to add space child", &e);
        CommandError::new(ErrorKind::Other, "Failed to add room to space")
    })
}

async fn remove_space_child(
    state: &AppState,
    client_id: String,
    parent_space_id: String,
    child_id: String,
) -> Result<()> {
    async {
        space_directory(state, &client_id)?
            .remove_space_child(&parent_space_id, &child_id)
            .await
    }
    .await
    .map_err(|e| {
        log_command_error("Failed to remove space child", &e);
        CommandError::new(ErrorKind::Other, "Failed to remove room from space")
    })
}

async fn get_space_settings(
    state: &AppState,
    client_id: String,
    space_id: String,
) -> Result<SpaceSettingsState> {
    Ok(find_known_space_handle(state, &client_id, &space_id)?
        .settings_state()
        .await)
}

async fn set_space_join_rule(
    state: &AppState,
    client_id: String,
    space_id: String,
    join_rule: SpaceJoinRule,
) -> Result<()> {
    find_known_space_handle(state, &client_id, &space_id)?
        .set_join_rule(join_rule)
        .await
        .map_err(sanitize_err("Failed to update space access"))
}

async fn set_space_guest_access(
    state: &AppState,
    client_id: String,
    space_id: String,
    guest_access: SpaceGuestAccess,
) -> Result<()> {
    find_known_space_handle(state, &client_id, &space_id)?
        .set_guest_access(guest_access)
        .await
        .map_err(sanitize_err("Failed to update guest access"))
}

async fn set_space_history_visibility(
    state: &AppState,
    client_id: String,
    space_id: String,
    history_visibility: SpaceHistoryVisibility,
) -> Result<()> {
    find_known_space_handle(state, &client_id, &space_id)?
        .set_history_visibility(history_visibility)
        .await
        .map_err(sanitize_err("Failed to update history visibility"))
}

async fn open_space_branch(
    state: &AppState,
    client_id: String,
    space_id: String,
) -> Result<SpaceBranchSnapshot> {
    async {
        space_directory(state, &client_id)?
            .open_space_branch(&space_id)
            .await
    }
    .await
    .map_err(|error| {
        log_command_error("Failed to open space branch", &error);
        project_core_error(error)
    })
}

async fn get_space_branch_snapshot(
    state: &AppState,
    client_id: String,
    branch_id: String,
) -> Result<SpaceBranchSnapshot> {
    async {
        space_directory(state, &client_id)?
            .space_branch_snapshot(&branch_id)
            .await
    }
    .await
    .map_err(|error| {
        log_command_error("Failed to read space branch snapshot", &error);
        project_core_error(error)
    })
}

async fn paginate_space_branch(
    state: &AppState,
    client_id: String,
    branch_id: String,
) -> Result<SpaceBranchSnapshot> {
    async {
        space_directory(state, &client_id)?
            .paginate_space_branch(&branch_id)
            .await
    }
    .await
    .map_err(|error| {
        log_command_error("Failed to paginate space branch", &error);
        project_core_error(error)
    })
}

async fn reset_space_branch(
    state: &AppState,
    client_id: String,
    branch_id: String,
) -> Result<SpaceBranchSnapshot> {
    async {
        space_directory(state, &client_id)?
            .reset_space_branch(&branch_id)
            .await
    }
    .await
    .map_err(|error| {
        log_command_error("Failed to reset space branch", &error);
        project_core_error(error)
    })
}

async fn close_space_branch(state: &AppState, client_id: String, branch_id: String) -> Result<()> {
    async {
        space_directory(state, &client_id)?
            .close_space_branch(&branch_id)
            .await
    }
    .await
    .map_err(|error| {
        log_command_error("Failed to close space branch", &error);
        project_core_error(error)
    })
}

async fn set_space_canonical_alias(
    state: &AppState,
    client_id: String,
    space_id: String,
    canonical_alias: Option<String>,
) -> Result<()> {
    find_known_space_handle(state, &client_id, &space_id)?
        .set_canonical_alias(canonical_alias)
        .await
        .map_err(sanitize_err("Failed to update canonical alias"))
}

async fn add_space_local_alias(
    state: &AppState,
    client_id: String,
    space_id: String,
    alias: String,
) -> Result<()> {
    find_known_space_handle(state, &client_id, &space_id)?
        .add_local_alias(alias)
        .await
        .map_err(sanitize_err("Failed to add space alias"))
}

async fn remove_space_local_alias(
    state: &AppState,
    client_id: String,
    space_id: String,
    alias: String,
) -> Result<()> {
    find_known_space_handle(state, &client_id, &space_id)?
        .remove_local_alias(alias)
        .await
        .map_err(sanitize_err("Failed to remove space alias"))
}

async fn set_space_directory_visibility(
    state: &AppState,
    client_id: String,
    space_id: String,
    visibility: RoomDirectoryVisibility,
) -> Result<()> {
    find_known_space_handle(state, &client_id, &space_id)?
        .set_directory_visibility(visibility)
        .await
        .map_err(sanitize_err("Failed to update space directory visibility"))
}

async fn set_space_notification_setting(
    state: &AppState,
    client_id: String,
    space_id: String,
    mode: RoomNotificationModeSetting,
) -> Result<SpaceNotificationUpdateResult> {
    super::helpers::find_authenticated_client(state, Some(&client_id))?
        .spaces()
        .set_space_notification_setting(&space_id, mode)
        .await
        .map_err(|error| {
            log_command_error("Failed to update space notification setting", &error);
            project_core_error(error)
        })
}
