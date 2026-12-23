//! Power-level, moderation, and membership registry adapters.

use std::sync::Arc;

use tungstn_ipc_types::{RoomModerationState, RoomPowerLevelState, RoomPowerLevelTags};

use super::super::requests::{
    ClientRoomEventPowerRequest, ClientRoomPowerLevelTagIconFileRequest,
    ClientRoomPowerLevelTagIconRequest, ClientRoomPowerLevelTagsRequest,
    ClientRoomPowerPatchRequest, ClientRoomRequest, ClientRoomUserPowerRequest,
    ClientRoomUserReasonRequest, ClientRoomUserRequest, ClientRoomUserRoleRequest,
    DeclineInviteRequest,
};
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms::routing) async fn handle_set_member_role(
    state: &Arc<AppState>,
    request: ClientRoomUserRoleRequest,
) -> Result<()> {
    crate::commands::rooms::members::power_levels::set_member_role(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
        request.role,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_power_levels(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomPowerLevelState> {
    crate::commands::rooms::members::power_levels::get_room_power_levels(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_update_room_power_level_defaults(
    state: &Arc<AppState>,
    request: ClientRoomPowerPatchRequest,
) -> Result<()> {
    crate::commands::rooms::members::power_levels::update_room_power_level_defaults(
        state,
        request.client_id,
        request.room_id,
        request.patch,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_event_power_level(
    state: &Arc<AppState>,
    request: ClientRoomEventPowerRequest,
) -> Result<()> {
    crate::commands::rooms::members::power_levels::set_room_event_power_level(
        state,
        request.client_id,
        request.room_id,
        request.event_type,
        request.power_level,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_user_power_level(
    state: &Arc<AppState>,
    request: ClientRoomUserPowerRequest,
) -> Result<()> {
    crate::commands::rooms::members::power_levels::set_room_user_power_level(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
        request.power_level,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_power_level_tags(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomPowerLevelTags> {
    crate::commands::rooms::members::power_levels::get_room_power_level_tags(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_power_level_tags(
    state: &Arc<AppState>,
    request: ClientRoomPowerLevelTagsRequest,
) -> Result<()> {
    crate::commands::rooms::members::power_levels::set_room_power_level_tags(
        state,
        request.client_id,
        request.room_id,
        request.tags,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_upload_power_level_tag_icon(
    state: &Arc<AppState>,
    request: ClientRoomPowerLevelTagIconRequest,
) -> Result<String> {
    crate::commands::rooms::members::power_levels::upload_power_level_tag_icon(
        state,
        request.client_id,
        request.room_id,
        request.bytes,
        request.mime_type,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_upload_power_level_tag_icon_file(
    state: &Arc<AppState>,
    request: ClientRoomPowerLevelTagIconFileRequest,
) -> Result<String> {
    crate::commands::rooms::members::power_levels::upload_power_level_tag_icon_file(
        state,
        request.client_id,
        request.room_id,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_moderation_state(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomModerationState> {
    crate::commands::rooms::members::queries::get_room_moderation_state(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_mute_room_user(
    state: &Arc<AppState>,
    request: ClientRoomUserRequest,
) -> Result<()> {
    crate::commands::rooms::members::moderation::mute_room_user(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_unmute_room_user(
    state: &Arc<AppState>,
    request: ClientRoomUserRequest,
) -> Result<()> {
    crate::commands::rooms::members::moderation::unmute_room_user(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_kick_room_user(
    state: &Arc<AppState>,
    request: ClientRoomUserReasonRequest,
) -> Result<()> {
    crate::commands::rooms::members::moderation::kick_room_user(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
        request.reason,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_ban_room_user(
    state: &Arc<AppState>,
    request: ClientRoomUserReasonRequest,
) -> Result<()> {
    crate::commands::rooms::members::moderation::ban_room_user(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
        request.reason,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_unban_room_user(
    state: &Arc<AppState>,
    request: ClientRoomUserRequest,
) -> Result<()> {
    crate::commands::rooms::members::moderation::unban_room_user(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_leave_room(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<()> {
    crate::commands::rooms::leave_room(state, request.client_id, request.room_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_invite_user(
    state: &Arc<AppState>,
    request: ClientRoomUserRequest,
) -> Result<()> {
    crate::commands::rooms::invite_user(state, request.client_id, request.room_id, request.user_id)
        .await
}

pub(in crate::commands::rooms::routing) async fn handle_accept_invite(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<()> {
    crate::commands::rooms::accept_invite(state, request.client_id, request.room_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_decline_invite(
    state: &Arc<AppState>,
    request: DeclineInviteRequest,
) -> Result<()> {
    crate::commands::rooms::decline_invite(
        state,
        request.client_id,
        request.room_id,
        request.block_sender,
    )
    .await
}
