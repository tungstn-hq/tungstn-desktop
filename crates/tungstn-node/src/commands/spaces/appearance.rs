//! Space appearance commands.

use super::find_known_space_handle;
use crate::commands::error_projection::map_command_error;
use crate::commands::staged_upload::read_avatar_file;
use crate::error::Result;
use crate::state::AppState;

pub(super) async fn set_space_avatar(
    state: &AppState,
    client_id: String,
    space_id: String,
    avatar_bytes: Option<Vec<u8>>,
    avatar_mime_type: Option<String>,
) -> Result<()> {
    set_space_avatar_with_policy(
        state,
        client_id,
        space_id,
        avatar_bytes,
        avatar_mime_type,
        false,
    )
    .await
}

async fn set_space_avatar_with_policy(
    state: &AppState,
    client_id: String,
    space_id: String,
    avatar_bytes: Option<Vec<u8>>,
    avatar_mime_type: Option<String>,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let metadata_policy = if skip_metadata_stripping {
        tungstn_core::image_upload::ImageMetadataPolicy::SkipStripping
    } else {
        tungstn_core::image_upload::ImageMetadataPolicy::Strip
    };
    find_known_space_handle(state, &client_id, &space_id)?
        .set_avatar_with_policy(avatar_bytes.zip(avatar_mime_type), metadata_policy)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to update space avatar",
                "Failed to update space avatar",
            )
        })
}

pub(super) async fn set_space_avatar_file(
    state: &AppState,
    client_id: String,
    space_id: String,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let avatar_bytes = read_avatar_file(state, &path).await?;
    set_space_avatar_with_policy(
        state,
        client_id,
        space_id,
        Some(avatar_bytes),
        Some(mime_type),
        skip_metadata_stripping,
    )
    .await
}

pub(super) async fn set_space_banner(
    state: &AppState,
    client_id: String,
    space_id: String,
    banner_bytes: Option<Vec<u8>>,
    banner_mime_type: Option<String>,
) -> Result<()> {
    set_space_banner_with_policy(
        state,
        client_id,
        space_id,
        banner_bytes,
        banner_mime_type,
        false,
    )
    .await
}

async fn set_space_banner_with_policy(
    state: &AppState,
    client_id: String,
    space_id: String,
    banner_bytes: Option<Vec<u8>>,
    banner_mime_type: Option<String>,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let metadata_policy = if skip_metadata_stripping {
        tungstn_core::image_upload::ImageMetadataPolicy::SkipStripping
    } else {
        tungstn_core::image_upload::ImageMetadataPolicy::Strip
    };
    find_known_space_handle(state, &client_id, &space_id)?
        .set_banner_with_policy(banner_bytes.zip(banner_mime_type), metadata_policy)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to update space banner",
                "Failed to update space banner",
            )
        })
}

pub(super) async fn set_space_banner_file(
    state: &AppState,
    client_id: String,
    space_id: String,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let banner_bytes = read_avatar_file(state, &path).await?;
    set_space_banner_with_policy(
        state,
        client_id,
        space_id,
        Some(banner_bytes),
        Some(mime_type),
        skip_metadata_stripping,
    )
    .await
}
