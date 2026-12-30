//! Thin registry adapters for space commands.

use std::sync::Arc;

use tungstn_ipc_types::{
    MemberInfo, RoomModerationState, SpaceBranchSnapshot, SpaceNotificationUpdateResult,
    SpaceRailSnapshot, SpaceRoomFilter, SpaceSettingsState, SpaceSummary,
};

use super::requests::{
    ClientRequest, ClientSpaceRequest, ReorderRequest, SetSpaceAvatarFileRequest,
    SetSpaceAvatarRequest, SetSpaceBannerRequest, SetSpaceCanonicalAliasRequest,
    SetSpaceDirectoryVisibilityRequest, SetSpaceGuestAccessRequest,
    SetSpaceHistoryVisibilityRequest, SetSpaceJoinRuleRequest, SetSpaceNotificationSettingRequest,
    SpaceAliasRequest, SpaceBranchRequest, SpaceChildRequest, SpaceUserReasonRequest,
    SpaceUserRequest,
};
use crate::error::Result;
use crate::state::AppState;

pub(super) async fn handle_get_spaces(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<Vec<SpaceSummary>> {
    super::super::get_spaces(state, request.client_id).await
}

pub(super) async fn handle_get_space_rail_snapshot(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<SpaceRailSnapshot> {
    super::super::get_space_rail_snapshot(state, request.client_id).await
}

pub(super) async fn handle_get_space_room_filters(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<Vec<SpaceRoomFilter>> {
    super::super::get_space_room_filters(state, request.client_id).await
}

pub(super) async fn handle_set_space_order(
    state: &Arc<AppState>,
    request: ReorderRequest,
) -> Result<()> {
    super::super::set_space_order(
        state,
        request.order.client_id,
        request.order.ordered_space_ids,
        request.generation,
    )
    .await
}

pub(super) async fn handle_add_space_child(
    state: &Arc<AppState>,
    request: SpaceChildRequest,
) -> Result<()> {
    super::super::add_space_child(
        state,
        request.client_id,
        request.parent_space_id,
        request.child_id,
    )
    .await
}

pub(super) async fn handle_remove_space_child(
    state: &Arc<AppState>,
    request: SpaceChildRequest,
) -> Result<()> {
    super::super::remove_space_child(
        state,
        request.client_id,
        request.parent_space_id,
        request.child_id,
    )
    .await
}

pub(super) async fn handle_get_space_settings(
    state: &Arc<AppState>,
    request: ClientSpaceRequest,
) -> Result<SpaceSettingsState> {
    super::super::get_space_settings(state, request.client_id, request.space_id).await
}

pub(super) async fn handle_get_space_members(
    state: &Arc<AppState>,
    request: ClientSpaceRequest,
) -> Result<Vec<MemberInfo>> {
    super::super::members::get_space_members(state, request.client_id, request.space_id).await
}

pub(super) async fn handle_get_space_moderation_state(
    state: &Arc<AppState>,
    request: ClientSpaceRequest,
) -> Result<RoomModerationState> {
    super::super::members::get_space_moderation_state(state, request.client_id, request.space_id)
        .await
}

pub(super) async fn handle_mute_space_user(
    state: &Arc<AppState>,
    request: SpaceUserRequest,
) -> Result<()> {
    super::super::members::mute_space_user(
        state,
        request.client_id,
        request.space_id,
        request.user_id,
    )
    .await
}

pub(super) async fn handle_unmute_space_user(
    state: &Arc<AppState>,
    request: SpaceUserRequest,
) -> Result<()> {
    super::super::members::unmute_space_user(
        state,
        request.client_id,
        request.space_id,
        request.user_id,
    )
    .await
}

pub(super) async fn handle_kick_space_user(
    state: &Arc<AppState>,
    request: SpaceUserReasonRequest,
) -> Result<()> {
    super::super::members::kick_space_user(
        state,
        request.client_id,
        request.space_id,
        request.user_id,
        request.reason,
    )
    .await
}

pub(super) async fn handle_ban_space_user(
    state: &Arc<AppState>,
    request: SpaceUserReasonRequest,
) -> Result<()> {
    super::super::members::ban_space_user(
        state,
        request.client_id,
        request.space_id,
        request.user_id,
        request.reason,
    )
    .await
}

pub(super) async fn handle_unban_space_user(
    state: &Arc<AppState>,
    request: SpaceUserRequest,
) -> Result<()> {
    super::super::members::unban_space_user(
        state,
        request.client_id,
        request.space_id,
        request.user_id,
    )
    .await
}

pub(super) async fn handle_set_space_avatar(
    state: &Arc<AppState>,
    request: SetSpaceAvatarRequest,
) -> Result<()> {
    super::super::appearance::set_space_avatar(
        state,
        request.client_id,
        request.space_id,
        request.avatar_bytes,
        request.avatar_mime_type,
    )
    .await
}

pub(super) async fn handle_set_space_avatar_file(
    state: &Arc<AppState>,
    request: SetSpaceAvatarFileRequest,
) -> Result<()> {
    super::super::appearance::set_space_avatar_file(
        state,
        request.client_id,
        request.space_id,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(super) async fn handle_set_space_banner(
    state: &Arc<AppState>,
    request: SetSpaceBannerRequest,
) -> Result<()> {
    super::super::appearance::set_space_banner(
        state,
        request.client_id,
        request.space_id,
        request.banner_bytes,
        request.banner_mime_type,
    )
    .await
}

pub(super) async fn handle_set_space_banner_file(
    state: &Arc<AppState>,
    request: SetSpaceAvatarFileRequest,
) -> Result<()> {
    super::super::appearance::set_space_banner_file(
        state,
        request.client_id,
        request.space_id,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(super) async fn handle_set_space_join_rule(
    state: &Arc<AppState>,
    request: SetSpaceJoinRuleRequest,
) -> Result<()> {
    super::super::set_space_join_rule(
        state,
        request.client_id,
        request.space_id,
        request.join_rule,
    )
    .await
}

pub(super) async fn handle_set_space_guest_access(
    state: &Arc<AppState>,
    request: SetSpaceGuestAccessRequest,
) -> Result<()> {
    super::super::set_space_guest_access(
        state,
        request.client_id,
        request.space_id,
        request.guest_access,
    )
    .await
}

pub(super) async fn handle_set_space_history_visibility(
    state: &Arc<AppState>,
    request: SetSpaceHistoryVisibilityRequest,
) -> Result<()> {
    super::super::set_space_history_visibility(
        state,
        request.client_id,
        request.space_id,
        request.history_visibility,
    )
    .await
}

pub(super) async fn handle_set_space_canonical_alias(
    state: &Arc<AppState>,
    request: SetSpaceCanonicalAliasRequest,
) -> Result<()> {
    super::super::set_space_canonical_alias(
        state,
        request.client_id,
        request.space_id,
        request.canonical_alias,
    )
    .await
}

pub(super) async fn handle_add_space_local_alias(
    state: &Arc<AppState>,
    request: SpaceAliasRequest,
) -> Result<()> {
    super::super::add_space_local_alias(state, request.client_id, request.space_id, request.alias)
        .await
}

pub(super) async fn handle_remove_space_local_alias(
    state: &Arc<AppState>,
    request: SpaceAliasRequest,
) -> Result<()> {
    super::super::remove_space_local_alias(
        state,
        request.client_id,
        request.space_id,
        request.alias,
    )
    .await
}

pub(super) async fn handle_set_space_directory_visibility(
    state: &Arc<AppState>,
    request: SetSpaceDirectoryVisibilityRequest,
) -> Result<()> {
    super::super::set_space_directory_visibility(
        state,
        request.client_id,
        request.space_id,
        request.visibility,
    )
    .await
}

pub(super) async fn handle_set_space_notification_setting(
    state: &Arc<AppState>,
    request: SetSpaceNotificationSettingRequest,
) -> Result<SpaceNotificationUpdateResult> {
    super::super::set_space_notification_setting(
        state,
        request.client_id,
        request.space_id,
        request.mode,
    )
    .await
}

pub(super) async fn handle_open_space_branch(
    state: &Arc<AppState>,
    request: ClientSpaceRequest,
) -> Result<SpaceBranchSnapshot> {
    super::super::open_space_branch(state, request.client_id, request.space_id).await
}

pub(super) async fn handle_get_space_branch_snapshot(
    state: &Arc<AppState>,
    request: SpaceBranchRequest,
) -> Result<SpaceBranchSnapshot> {
    super::super::get_space_branch_snapshot(state, request.client_id, request.branch_id).await
}

pub(super) async fn handle_paginate_space_branch(
    state: &Arc<AppState>,
    request: SpaceBranchRequest,
) -> Result<SpaceBranchSnapshot> {
    super::super::paginate_space_branch(state, request.client_id, request.branch_id).await
}

pub(super) async fn handle_reset_space_branch(
    state: &Arc<AppState>,
    request: SpaceBranchRequest,
) -> Result<SpaceBranchSnapshot> {
    super::super::reset_space_branch(state, request.client_id, request.branch_id).await
}

pub(super) async fn handle_close_space_branch(
    state: &Arc<AppState>,
    request: SpaceBranchRequest,
) -> Result<()> {
    super::super::close_space_branch(state, request.client_id, request.branch_id).await
}
