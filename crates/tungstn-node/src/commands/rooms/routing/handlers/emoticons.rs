//! Thin room-emoticon registry adapters.

use std::sync::Arc;

use tungstn_core::emoticons::{RoomEmoticonState, TungstnEmojiRepairRequest};

use super::super::requests::{
    ClientRoomEmojiIdRequest, ClientRoomMetadataRequest, ClientRoomRepairRequest,
    ClientRoomRequest, ClientRoomStateKeyRequest, CreateRoomEmoticonPackRequest,
    DeleteRoomEmoticonRequest, GetRoomEmoticonStateRequest, PublishRoomRepairLocationRequest,
    RecordRoomEmoticonRequest, RelinkRoomEmoticonMetadataRequest,
};
use crate::commands::rooms::emoticons::packs::{
    CreateRoomEmoticonPackFileRequest, UpdateRoomEmoticonPackFileRequest,
    UpdateRoomEmoticonPackRequest,
};
use crate::commands::rooms::{
    CreateRoomEmoticonFileRequest, CreateRoomEmoticonRequest, UpdateRoomEmoticonFileRequest,
    UpdateRoomEmoticonRequest,
};
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms::routing) async fn handle_get_room_emoticon_state(
    state: &Arc<AppState>,
    request: GetRoomEmoticonStateRequest,
) -> Result<RoomEmoticonState> {
    crate::commands::rooms::get_room_emoticon_state(
        state,
        request.client_id,
        request.room_id,
        request.local_only,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_create_room_emoticon_pack(
    state: &Arc<AppState>,
    request: CreateRoomEmoticonPackRequest,
) -> Result<()> {
    let (client_id, room_id, name, usage, avatar_bytes, avatar_mime_type) = request.into_parts();
    crate::commands::rooms::emoticons::packs::create_room_emoticon_pack(
        state,
        client_id,
        room_id,
        name,
        usage,
        avatar_bytes,
        avatar_mime_type,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_create_room_emoticon_pack_file(
    state: &Arc<AppState>,
    request: CreateRoomEmoticonPackFileRequest,
) -> Result<()> {
    crate::commands::rooms::emoticons::packs::create_room_emoticon_pack_file(state, request).await
}

pub(in crate::commands::rooms::routing) async fn handle_update_room_emoticon_pack(
    state: &Arc<AppState>,
    request: UpdateRoomEmoticonPackRequest,
) -> Result<()> {
    crate::commands::rooms::emoticons::packs::update_room_emoticon_pack(state, request).await
}

pub(in crate::commands::rooms::routing) async fn handle_update_room_emoticon_pack_file(
    state: &Arc<AppState>,
    request: UpdateRoomEmoticonPackFileRequest,
) -> Result<()> {
    crate::commands::rooms::emoticons::packs::update_room_emoticon_pack_file(state, request).await
}

pub(in crate::commands::rooms::routing) async fn handle_delete_room_emoticon_pack(
    state: &Arc<AppState>,
    request: ClientRoomStateKeyRequest,
) -> Result<()> {
    let (client_id, room_id, state_key) = request.into_parts();
    crate::commands::rooms::emoticons::packs::delete_room_emoticon_pack(
        state, client_id, room_id, state_key,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_migrate_room_emoticon_pack(
    state: &Arc<AppState>,
    request: ClientRoomStateKeyRequest,
) -> Result<()> {
    let (client_id, room_id, state_key) = request.into_parts();
    crate::commands::rooms::emoticons::packs::migrate_room_emoticon_pack(
        state, client_id, room_id, state_key,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_create_room_emoticon(
    state: &Arc<AppState>,
    request: CreateRoomEmoticonRequest,
) -> Result<()> {
    crate::commands::rooms::create_room_emoticon(state, request).await
}

pub(in crate::commands::rooms::routing) async fn handle_create_room_emoticon_file(
    state: &Arc<AppState>,
    request: CreateRoomEmoticonFileRequest,
) -> Result<()> {
    crate::commands::rooms::emoticons::create_room_emoticon_file(state, request).await
}

pub(in crate::commands::rooms::routing) async fn handle_update_room_emoticon(
    state: &Arc<AppState>,
    request: UpdateRoomEmoticonRequest,
) -> Result<()> {
    crate::commands::rooms::update_room_emoticon(state, request).await
}

pub(in crate::commands::rooms::routing) async fn handle_update_room_emoticon_file(
    state: &Arc<AppState>,
    request: UpdateRoomEmoticonFileRequest,
) -> Result<()> {
    crate::commands::rooms::emoticons::update_room_emoticon_file(state, request).await
}

pub(in crate::commands::rooms::routing) async fn handle_delete_room_emoticon(
    state: &Arc<AppState>,
    request: DeleteRoomEmoticonRequest,
) -> Result<()> {
    let (client_id, room_id, state_key, shortcode) = request.into_parts();
    crate::commands::rooms::delete_room_emoticon(state, client_id, room_id, state_key, shortcode)
        .await
}

pub(in crate::commands::rooms::routing) async fn handle_upsert_room_emoticon_metadata(
    state: &Arc<AppState>,
    request: ClientRoomMetadataRequest,
) -> Result<()> {
    let (client_id, room_id, metadata) = request.into_parts();
    crate::commands::rooms::upsert_room_emoticon_metadata(state, client_id, room_id, metadata).await
}

pub(in crate::commands::rooms::routing) async fn handle_delete_room_emoticon_metadata(
    state: &Arc<AppState>,
    request: ClientRoomEmojiIdRequest,
) -> Result<()> {
    let (client_id, room_id, emoji_id) = request.into_parts();
    crate::commands::rooms::delete_room_emoticon_metadata(state, client_id, room_id, emoji_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_upsert_room_emoticon_repair(
    state: &Arc<AppState>,
    request: ClientRoomRepairRequest,
) -> Result<()> {
    let (client_id, room_id, repair) = request.into_parts();
    crate::commands::rooms::upsert_room_emoticon_repair(state, client_id, room_id, repair).await
}

pub(in crate::commands::rooms::routing) async fn handle_delete_room_emoticon_repair(
    state: &Arc<AppState>,
    request: ClientRoomEmojiIdRequest,
) -> Result<()> {
    let (client_id, room_id, emoji_id) = request.into_parts();
    crate::commands::rooms::delete_room_emoticon_repair(state, client_id, room_id, emoji_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_request_room_emoticon_repair(
    state: &Arc<AppState>,
    request: ClientRoomEmojiIdRequest,
) -> Result<TungstnEmojiRepairRequest> {
    let (client_id, room_id, emoji_id) = request.into_parts();
    crate::commands::rooms::request_room_emoticon_repair(state, client_id, room_id, emoji_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_delete_room_emoticon_repair_request(
    state: &Arc<AppState>,
    request: ClientRoomEmojiIdRequest,
) -> Result<()> {
    let (client_id, room_id, emoji_id) = request.into_parts();
    crate::commands::rooms::delete_room_emoticon_repair_request(state, client_id, room_id, emoji_id)
        .await
}

pub(in crate::commands::rooms::routing) async fn handle_synthesize_room_missing_emoticon_sidecars(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<u32> {
    crate::commands::rooms::synthesize_room_missing_emoticon_sidecars(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_publish_room_repair_location(
    state: &Arc<AppState>,
    request: PublishRoomRepairLocationRequest,
) -> Result<()> {
    let (client_id, room_id, emoji_id, mxc_url, mirrors) = request.into_parts();
    crate::commands::rooms::publish_room_repair_location(
        state, client_id, room_id, emoji_id, mxc_url, mirrors,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_relink_room_emoticon_metadata(
    state: &Arc<AppState>,
    request: RelinkRoomEmoticonMetadataRequest,
) -> Result<()> {
    let (client_id, room_id, emoji_id, new_image_key) = request.into_parts();
    crate::commands::rooms::relink_room_emoticon_metadata(
        state,
        client_id,
        room_id,
        emoji_id,
        new_image_key,
    )
    .await
}

pub(in crate::commands::rooms::routing) fn handle_record_room_emoticon_fetch_failure(
    state: &Arc<AppState>,
    request: RecordRoomEmoticonRequest,
) -> Result<()> {
    let (client_id, room_id, emoji_id, url) = request.into_parts();
    crate::commands::rooms::record_room_emoticon_fetch_failure(
        state, client_id, room_id, emoji_id, url,
    )
}

pub(in crate::commands::rooms::routing) fn handle_record_room_emoticon_validated(
    state: &Arc<AppState>,
    request: RecordRoomEmoticonRequest,
) -> Result<()> {
    let (client_id, room_id, emoji_id, url) = request.into_parts();
    crate::commands::rooms::record_room_emoticon_validated(state, client_id, room_id, emoji_id, url)
}
