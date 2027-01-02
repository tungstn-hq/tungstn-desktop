//! Room power-level commands.

use tungstn_ipc_types::{
    ErrorKind, MemberRole, PowerLevelTagInput, RoomPowerLevelDefaultsPatch, RoomPowerLevelState,
    RoomPowerLevelTags,
};

use crate::commands::error_projection::{log_command_error, map_command_error, sanitize_err};
use crate::commands::helpers::with_known_room_handle;
use crate::error::{CommandError, Result, project_core_error};
use crate::state::AppState;

pub(in crate::commands::rooms) async fn set_member_role(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
    role: MemberRole,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .set_member_role(&user_id, role)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to set member role",
                    "Failed to update member permissions",
                )
            })
    })
    .await
}

pub(in crate::commands::rooms) async fn get_room_power_levels(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomPowerLevelState> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .power_level_state()
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to get room power levels",
                    "Failed to load room roles",
                )
            })
    })
    .await
}

pub(in crate::commands::rooms) async fn update_room_power_level_defaults(
    state: &AppState,
    client_id: String,
    room_id: String,
    patch: RoomPowerLevelDefaultsPatch,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .update_power_level_defaults(patch)
            .await
            .map_err(sanitize_err("Failed to update room roles"))
    })
    .await
}

pub(in crate::commands::rooms) async fn set_room_event_power_level(
    state: &AppState,
    client_id: String,
    room_id: String,
    event_type: String,
    power_level: Option<i64>,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .set_event_power_level(&event_type, power_level)
            .await
            .map_err(sanitize_err("Failed to update event permission"))
    })
    .await
}

pub(in crate::commands::rooms) async fn set_room_user_power_level(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
    power_level: Option<i64>,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .set_user_power_level(&user_id, power_level)
            .await
            .map_err(sanitize_err("Failed to update user power level"))
    })
    .await
}

pub(in crate::commands::rooms) async fn get_room_power_level_tags(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomPowerLevelTags> {
    let client = crate::commands::helpers::find_authenticated_client(state, Some(&client_id))?;
    let handle = client
        .known_room(&room_id)
        .map_err(|_| CommandError::invalid_arguments("Invalid room ID"))?
        .ok_or_else(|| CommandError::new(ErrorKind::RoomNotFound, "Room not found"))?;
    let room_list_loaded = client.is_room_list_loaded();
    handle
        .room_members()
        .power_level_tags_with_sync_status(room_list_loaded)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to get room power level tags",
                "Failed to load role names",
            )
        })
}

fn map_power_level_tag_write_error(
    error: tungstn_core::error::CoreError,
    log_prefix: &str,
    fallback_message: &str,
) -> CommandError {
    log_command_error(log_prefix, &error);
    let is_tag_error = matches!(
        error,
        tungstn_core::error::CoreError::InvalidPowerLevelTag(_)
            | tungstn_core::error::CoreError::ImagePreparation(_)
    );
    let mut projected = project_core_error(error);
    if !is_tag_error && !matches!(projected.kind, ErrorKind::InvalidArguments) {
        projected.message = fallback_message.to_string();
    }
    projected
}

pub(in crate::commands::rooms) async fn set_room_power_level_tags(
    state: &AppState,
    client_id: String,
    room_id: String,
    tags: Vec<PowerLevelTagInput>,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .set_power_level_tags(tags)
            .await
            .map_err(|e| {
                map_power_level_tag_write_error(
                    e,
                    "Failed to set room power level tags",
                    "Failed to update role names",
                )
            })
    })
    .await
}

pub(in crate::commands::rooms) async fn upload_power_level_tag_icon(
    state: &AppState,
    client_id: String,
    room_id: String,
    bytes: Vec<u8>,
    mime_type: String,
) -> Result<String> {
    upload_power_level_tag_icon_with_policy(state, client_id, room_id, bytes, mime_type, false)
        .await
}

async fn upload_power_level_tag_icon_with_policy(
    state: &AppState,
    client_id: String,
    room_id: String,
    bytes: Vec<u8>,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<String> {
    let metadata_policy = if skip_metadata_stripping {
        tungstn_core::image_upload::ImageMetadataPolicy::SkipStripping
    } else {
        tungstn_core::image_upload::ImageMetadataPolicy::Strip
    };
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .room_members()
            .upload_power_level_tag_icon_with_policy(bytes, &mime_type, metadata_policy)
            .await
            .map_err(|e| {
                map_power_level_tag_write_error(
                    e,
                    "Failed to upload power level tag icon",
                    "Failed to upload role icon",
                )
            })
    })
    .await
}

pub(in crate::commands::rooms) async fn upload_power_level_tag_icon_file(
    state: &AppState,
    client_id: String,
    room_id: String,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<String> {
    let bytes =
        crate::commands::staged_upload::read_power_level_tag_icon_file(state, &path).await?;
    upload_power_level_tag_icon_with_policy(
        state,
        client_id,
        room_id,
        bytes,
        mime_type,
        skip_metadata_stripping,
    )
    .await
}
