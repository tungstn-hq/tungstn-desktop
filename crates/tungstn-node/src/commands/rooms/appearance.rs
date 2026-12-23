//! Room appearance commands.

use crate::commands::error_projection::map_command_error;
use crate::commands::helpers::with_known_room_handle;
use crate::commands::staged_upload::read_avatar_file;
use crate::error::Result;
use crate::state::AppState;

pub(super) async fn set_room_avatar(
    state: &AppState,
    client_id: String,
    room_id: String,
    avatar_bytes: Option<Vec<u8>>,
    avatar_mime_type: Option<String>,
) -> Result<()> {
    set_room_avatar_with_policy(
        state,
        client_id,
        room_id,
        avatar_bytes,
        avatar_mime_type,
        false,
    )
    .await
}

async fn set_room_avatar_with_policy(
    state: &AppState,
    client_id: String,
    room_id: String,
    avatar_bytes: Option<Vec<u8>>,
    avatar_mime_type: Option<String>,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let metadata_policy = if skip_metadata_stripping {
        tungstn_core::image_upload::ImageMetadataPolicy::SkipStripping
    } else {
        tungstn_core::image_upload::ImageMetadataPolicy::Strip
    };
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .settings()
            .set_avatar_with_policy(avatar_bytes.zip(avatar_mime_type), metadata_policy)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to update room avatar",
                    "Failed to update room avatar",
                )
            })
    })
    .await
}

pub(super) async fn set_room_avatar_file(
    state: &AppState,
    client_id: String,
    room_id: String,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let avatar_bytes = read_avatar_file(state, &path).await?;
    set_room_avatar_with_policy(
        state,
        client_id,
        room_id,
        Some(avatar_bytes),
        Some(mime_type),
        skip_metadata_stripping,
    )
    .await
}

pub(super) async fn set_room_name(
    state: &AppState,
    client_id: String,
    room_id: String,
    name: String,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle.settings().set_name(&name).await.map_err(|e| {
            map_command_error(e, "Failed to set room name", "Failed to update room name")
        })
    })
    .await
}

pub(super) async fn set_room_topic(
    state: &AppState,
    client_id: String,
    room_id: String,
    topic: String,
) -> Result<()> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle.settings().set_topic(&topic).await.map_err(|e| {
            map_command_error(e, "Failed to set room topic", "Failed to update room topic")
        })
    })
    .await
}
