pub(in crate::commands::rooms) mod packs;
mod state;

use tungstn_core::emoticons::{
    EmoticonUsage, TungstnEmojiMeta, TungstnEmojiRepair, TungstnEmojiRepairRequest,
};
use tungstn_core::image_upload::ImageMetadataPolicy;

use super::{find_visible_joined_room_handle, optional_media, with_visible_joined_room_handle};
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

pub(super) use state::get_room_emoticon_state;

pub(super) fn record_room_emoticon_fetch_failure(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
    url: Option<String>,
) -> Result<()> {
    find_visible_joined_room_handle(state, &client_id, &room_id)?;
    state
        .app
        .emoji_healing()
        .note_fetch_failure(&client_id, &room_id, &emoji_id, url)
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to record emoji fetch failure",
                "Failed to record emoji fetch failure",
            )
        })
}

pub(super) fn record_room_emoticon_validated(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
    url: Option<String>,
) -> Result<()> {
    find_visible_joined_room_handle(state, &client_id, &room_id)?;
    state
        .app
        .emoji_healing()
        .note_validated(&client_id, &room_id, &emoji_id, url)
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to record emoji validation",
                "Failed to record emoji validation",
            )
        })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateRoomEmoticonRequest {
    client_id: String,
    room_id: String,
    state_key: String,
    shortcode: String,
    usage: EmoticonUsage,
    data: Vec<u8>,
    mime_type: String,
}

pub(super) async fn create_room_emoticon(
    state: &AppState,
    request: CreateRoomEmoticonRequest,
) -> Result<()> {
    let CreateRoomEmoticonRequest {
        client_id,
        room_id,
        state_key,
        shortcode,
        usage,
        data,
        mime_type,
    } = request;

    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .create(&state_key, &shortcode, usage, data, mime_type)
            .await
            .map_err(|e| {
                map_emoticon_error(
                    e,
                    "Failed to create room emoticon",
                    "Failed to create emoji",
                )
            })
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateRoomEmoticonFileRequest {
    client_id: String,
    room_id: String,
    state_key: String,
    shortcode: String,
    usage: EmoticonUsage,
    path: String,
    mime_type: String,
    #[serde(default)]
    skip_metadata_stripping: bool,
}

pub(super) async fn create_room_emoticon_file(
    state: &AppState,
    request: CreateRoomEmoticonFileRequest,
) -> Result<()> {
    let CreateRoomEmoticonFileRequest {
        client_id,
        room_id,
        state_key,
        shortcode,
        usage,
        path,
        mime_type,
        skip_metadata_stripping,
    } = request;
    let data = read_emoticon_file(state, &path).await?;
    let policy = metadata_policy(skip_metadata_stripping);

    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .create_with_policy(&state_key, &shortcode, usage, data, mime_type, policy)
            .await
            .map_err(|e| {
                map_emoticon_error(
                    e,
                    "Failed to create room emoticon",
                    "Failed to create emoji",
                )
            })
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateRoomEmoticonRequest {
    client_id: String,
    room_id: String,
    state_key: String,
    previous_shortcode: String,
    shortcode: String,
    usage: EmoticonUsage,
    data: Option<Vec<u8>>,
    mime_type: Option<String>,
}

pub(super) async fn update_room_emoticon(
    state: &AppState,
    request: UpdateRoomEmoticonRequest,
) -> Result<()> {
    let UpdateRoomEmoticonRequest {
        client_id,
        room_id,
        state_key,
        previous_shortcode,
        shortcode,
        usage,
        data,
        mime_type,
    } = request;
    let image = optional_media(data, mime_type);
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .update(&state_key, &previous_shortcode, &shortcode, usage, image)
            .await
            .map_err(|e| {
                map_emoticon_error(
                    e,
                    "Failed to update room emoticon",
                    "Failed to update emoji",
                )
            })
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateRoomEmoticonFileRequest {
    client_id: String,
    room_id: String,
    state_key: String,
    previous_shortcode: String,
    shortcode: String,
    usage: EmoticonUsage,
    path: String,
    mime_type: String,
    #[serde(default)]
    skip_metadata_stripping: bool,
}

pub(super) async fn update_room_emoticon_file(
    state: &AppState,
    request: UpdateRoomEmoticonFileRequest,
) -> Result<()> {
    let UpdateRoomEmoticonFileRequest {
        client_id,
        room_id,
        state_key,
        previous_shortcode,
        shortcode,
        usage,
        path,
        mime_type,
        skip_metadata_stripping,
    } = request;
    let data = read_emoticon_file(state, &path).await?;
    let policy = metadata_policy(skip_metadata_stripping);

    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .update_with_policy(
                &state_key,
                &previous_shortcode,
                &shortcode,
                usage,
                Some((data, mime_type)),
                policy,
            )
            .await
            .map_err(|e| {
                map_emoticon_error(
                    e,
                    "Failed to update room emoticon",
                    "Failed to update emoji",
                )
            })
    })
    .await
}

pub(super) async fn delete_room_emoticon(
    state: &AppState,
    client_id: String,
    room_id: String,
    state_key: String,
    shortcode: String,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .delete(&state_key, &shortcode)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to delete room emoticon",
                    "Failed to delete emoji",
                )
            })
    })
    .await
}

pub(super) async fn upsert_room_emoticon_metadata(
    state: &AppState,
    client_id: String,
    room_id: String,
    metadata: TungstnEmojiMeta,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .upsert_metadata(metadata)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to upsert room emoticon metadata",
                    "Failed to save emoji metadata",
                )
            })
    })
    .await
}

pub(super) async fn delete_room_emoticon_metadata(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .delete_metadata(&emoji_id)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to delete room emoticon metadata",
                    "Failed to delete emoji metadata",
                )
            })
    })
    .await
}

pub(super) async fn upsert_room_emoticon_repair(
    state: &AppState,
    client_id: String,
    room_id: String,
    repair: TungstnEmojiRepair,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle.emoticons().upsert_repair(repair).await.map_err(|e| {
            map_command_error(
                e,
                "Failed to upsert room emoticon repair",
                "Failed to save emoji repair metadata",
            )
        })
    })
    .await
}

pub(super) async fn delete_room_emoticon_repair(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .delete_repair(&emoji_id)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to delete room emoticon repair",
                    "Failed to delete emoji repair metadata",
                )
            })
    })
    .await
}

pub(super) async fn request_room_emoticon_repair(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
) -> Result<TungstnEmojiRepairRequest> {
    let healing = state.app.emoji_healing().clone();
    let persist_client_id = client_id.clone();
    let persist_room_id = room_id.clone();
    let persist_emoji_id = emoji_id.clone();
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        let request = handle
            .emoticons()
            .request_repair(&emoji_id)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to request emoji repair",
                    "Failed to request emoji repair",
                )
            })?;
        healing
            .note_request_opened(&persist_client_id, &persist_room_id, &persist_emoji_id)
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to persist emoji repair request state",
                    "Failed to persist emoji repair request state",
                )
            })?;
        Ok(request)
    })
    .await
}

pub(super) async fn delete_room_emoticon_repair_request(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .delete_repair_request(&emoji_id)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to clear emoji repair request",
                    "Failed to clear emoji repair request",
                )
            })
    })
    .await
}

pub(super) async fn synthesize_room_missing_emoticon_sidecars(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<u32> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .synthesize_missing_sidecars()
            .await
            .map(|count| count as u32)
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to synthesize missing emoticon sidecars",
                    "Failed to synthesize emoji metadata",
                )
            })
    })
    .await
}

pub(super) async fn publish_room_repair_location(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
    mxc_url: String,
    mirrors: Vec<String>,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .publish_repair_location(&emoji_id, mxc_url, mirrors)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to publish repair location",
                    "Failed to publish repair location",
                )
            })
    })
    .await
}

pub(super) async fn relink_room_emoticon_metadata(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
    new_image_key: String,
) -> Result<()> {
    with_visible_joined_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .emoticons()
            .relink_metadata(&emoji_id, &new_image_key)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to relink emoticon metadata",
                    "Failed to relink emoji",
                )
            })
    })
    .await
}
