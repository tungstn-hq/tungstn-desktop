//! Room-settings registry adapters.

use std::sync::Arc;

use tungstn_ipc_types::RoomAccessSettingsState;

use super::super::requests::{
    ClientRoomAliasRequest, ClientRoomCanonicalAliasRequest, ClientRoomDirectoryVisibilityRequest,
    ClientRoomGuestAccessRequest, ClientRoomHistoryVisibilityRequest, ClientRoomJoinRuleRequest,
    ClientRoomNameRequest, ClientRoomRequest, ClientRoomTopicRequest, ClientRoomVersionRequest,
    SetRoomAvatarFileRequest, SetRoomAvatarRequest,
};
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms::routing) async fn handle_set_room_name(
    state: &Arc<AppState>,
    request: ClientRoomNameRequest,
) -> Result<()> {
    crate::commands::rooms::appearance::set_room_name(
        state,
        request.client_id,
        request.room_id,
        request.name,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_topic(
    state: &Arc<AppState>,
    request: ClientRoomTopicRequest,
) -> Result<()> {
    crate::commands::rooms::appearance::set_room_topic(
        state,
        request.client_id,
        request.room_id,
        request.topic,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_avatar(
    state: &Arc<AppState>,
    request: SetRoomAvatarRequest,
) -> Result<()> {
    crate::commands::rooms::appearance::set_room_avatar(
        state,
        request.client_id,
        request.room_id,
        request.avatar_bytes,
        request.avatar_mime_type,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_avatar_file(
    state: &Arc<AppState>,
    request: SetRoomAvatarFileRequest,
) -> Result<()> {
    crate::commands::rooms::appearance::set_room_avatar_file(
        state,
        request.client_id,
        request.room_id,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_upgrade_room(
    state: &Arc<AppState>,
    request: ClientRoomVersionRequest,
) -> Result<String> {
    crate::commands::rooms::upgrade_room(
        state,
        request.client_id,
        request.room_id,
        request.new_version,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_access_settings(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomAccessSettingsState> {
    crate::commands::rooms::access::get_room_access_settings(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_join_rule(
    state: &Arc<AppState>,
    request: ClientRoomJoinRuleRequest,
) -> Result<()> {
    crate::commands::rooms::access::set_room_join_rule(
        state,
        request.client_id,
        request.room_id,
        request.join_rule,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_guest_access(
    state: &Arc<AppState>,
    request: ClientRoomGuestAccessRequest,
) -> Result<()> {
    crate::commands::rooms::access::set_room_guest_access(
        state,
        request.client_id,
        request.room_id,
        request.guest_access,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_history_visibility(
    state: &Arc<AppState>,
    request: ClientRoomHistoryVisibilityRequest,
) -> Result<()> {
    crate::commands::rooms::access::set_room_history_visibility(
        state,
        request.client_id,
        request.room_id,
        request.history_visibility,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_enable_room_encryption(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<()> {
    crate::commands::rooms::access::enable_room_encryption(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_canonical_alias(
    state: &Arc<AppState>,
    request: ClientRoomCanonicalAliasRequest,
) -> Result<()> {
    crate::commands::rooms::access::set_room_canonical_alias(
        state,
        request.client_id,
        request.room_id,
        request.canonical_alias,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_add_room_local_alias(
    state: &Arc<AppState>,
    request: ClientRoomAliasRequest,
) -> Result<()> {
    crate::commands::rooms::access::add_room_local_alias(
        state,
        request.client_id,
        request.room_id,
        request.alias,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_remove_room_local_alias(
    state: &Arc<AppState>,
    request: ClientRoomAliasRequest,
) -> Result<()> {
    crate::commands::rooms::access::remove_room_local_alias(
        state,
        request.client_id,
        request.room_id,
        request.alias,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_directory_visibility(
    state: &Arc<AppState>,
    request: ClientRoomDirectoryVisibilityRequest,
) -> Result<()> {
    crate::commands::rooms::access::set_room_directory_visibility(
        state,
        request.client_id,
        request.room_id,
        request.visibility,
    )
    .await
}
