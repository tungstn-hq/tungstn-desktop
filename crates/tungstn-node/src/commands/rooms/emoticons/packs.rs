use tungstn_core::emoticons::EmoticonUsage;
use tungstn_core::image_upload::ImageMetadataPolicy;

use super::super::{optional_media, with_visible_joined_room_handle};
use crate::commands::error_projection::{map_command_error, map_emoticon_error};
use crate::commands::staged_upload::read_emoticon_file;
use crate::error::Result;
use crate::state::AppState;

fn metadata_policy(skip_metadata_stripping: bool) -> ImageMetadataPolicy {
    if skip_metadata_stripping {
        ImageMetadataPolicy::SkipStripping
    } else {
        ImageMetadataPolicy::Strip
    }
}

pub(in crate::commands::rooms) async fn create_room_emoticon_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    name: String,
    usage: EmoticonUsage,
    avatar_bytes: Option<Vec<u8>>,
    avatar_mime_type: Option<String>,
) -> Result<()> {
    let avatar = optional_media(avatar_bytes, avatar_mime_type);
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        let emoticons = handle.emoticons();
        emoticons
            .create_pack(&name, usage, avatar)
            .await
            .map_err(|e| {
                map_emoticon_error(
                    e,
                    "Failed to create room emoticon pack",
                    "Failed to create emoji pack",
                )
            })
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms) struct CreateRoomEmoticonPackFileRequest {
    client_id: String,
    room_id: String,
    name: String,
    usage: EmoticonUsage,
    path: String,
    mime_type: String,
    #[serde(default)]
    skip_metadata_stripping: bool,
}

pub(in crate::commands::rooms) async fn create_room_emoticon_pack_file(
    state: &AppState,
    request: CreateRoomEmoticonPackFileRequest,
) -> Result<()> {
    let CreateRoomEmoticonPackFileRequest {
        client_id,
        room_id,
        name,
        usage,
        path,
        mime_type,
        skip_metadata_stripping,
    } = request;
    let avatar_bytes = read_emoticon_file(state, &path).await?;
    let policy = metadata_policy(skip_metadata_stripping);
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        let emoticons = handle.emoticons();
        emoticons
            .create_pack_with_policy(&name, usage, Some((avatar_bytes, mime_type)), policy)
            .await
            .map_err(|e| {
                map_emoticon_error(
                    e,
                    "Failed to create room emoticon pack",
                    "Failed to create emoji pack",
                )
            })
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms) struct UpdateRoomEmoticonPackRequest {
    client_id: String,
    room_id: String,
    state_key: String,
    name: String,
    usage: EmoticonUsage,
    avatar_bytes: Option<Vec<u8>>,
    avatar_mime_type: Option<String>,
}

pub(in crate::commands::rooms) async fn update_room_emoticon_pack(
    state: &AppState,
    request: UpdateRoomEmoticonPackRequest,
) -> Result<()> {
    let UpdateRoomEmoticonPackRequest {
        client_id,
        room_id,
        state_key,
        name,
        usage,
        avatar_bytes,
        avatar_mime_type,
    } = request;
    let avatar = optional_media(avatar_bytes, avatar_mime_type);
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        let emoticons = handle.emoticons();
        emoticons
            .update_pack(&state_key, &name, usage, avatar)
            .await
            .map_err(|e| {
                map_emoticon_error(
                    e,
                    "Failed to update room emoticon pack",
                    "Failed to update emoji pack",
                )
            })
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms) struct UpdateRoomEmoticonPackFileRequest {
    client_id: String,
    room_id: String,
    state_key: String,
    name: String,
    usage: EmoticonUsage,
    path: String,
    mime_type: String,
    #[serde(default)]
    skip_metadata_stripping: bool,
}

pub(in crate::commands::rooms) async fn update_room_emoticon_pack_file(
    state: &AppState,
    request: UpdateRoomEmoticonPackFileRequest,
) -> Result<()> {
    let UpdateRoomEmoticonPackFileRequest {
        client_id,
        room_id,
        state_key,
        name,
        usage,
        path,
        mime_type,
        skip_metadata_stripping,
    } = request;
    let avatar_bytes = read_emoticon_file(state, &path).await?;
    let policy = metadata_policy(skip_metadata_stripping);
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        let emoticons = handle.emoticons();
        emoticons
            .update_pack_with_policy(
                &state_key,
                &name,
                usage,
                Some((avatar_bytes, mime_type)),
                policy,
            )
            .await
            .map_err(|e| {
                map_emoticon_error(
                    e,
                    "Failed to update room emoticon pack",
                    "Failed to update emoji pack",
                )
            })
    })
    .await
}

pub(in crate::commands::rooms) async fn delete_room_emoticon_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    state_key: String,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        let emoticons = handle.emoticons();
        emoticons.delete_pack(&state_key).await.map_err(|e| {
            map_command_error(
                e,
                "Failed to delete room emoticon pack",
                "Failed to delete emoji pack",
            )
        })
    })
    .await
}

pub(in crate::commands::rooms) async fn migrate_room_emoticon_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    state_key: String,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        let emoticons = handle.emoticons();
        emoticons.migrate_pack(&state_key).await.map_err(|e| {
            map_command_error(
                e,
                "Failed to upgrade room emoticon pack",
                "Failed to upgrade emoji pack",
            )
        })
    })
    .await
}
