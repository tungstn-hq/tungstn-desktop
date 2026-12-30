//! Typed wire contracts and static router for space commands.

mod handlers;
mod requests;

use tungstn_ipc_types::{
    MemberInfo, RoomModerationState, SpaceBranchSnapshot, SpaceNotificationUpdateResult,
    SpaceRailSnapshot, SpaceRoomFilter, SpaceSettingsState, SpaceSummary,
};

crate::command_registry::declare_async_commands! {
    GET_SPACES {
        visibility: Public,
        id: "get_spaces",
        request: requests::ClientRequest,
        response: Vec<SpaceSummary>,
        handler: handlers::handle_get_spaces
    },
    GET_SPACE_RAIL_SNAPSHOT {
        visibility: Public,
        id: "get_space_rail_snapshot",
        request: requests::ClientRequest,
        response: SpaceRailSnapshot,
        handler: handlers::handle_get_space_rail_snapshot
    },
    GET_SPACE_ROOM_FILTERS {
        visibility: Public,
        id: "get_space_room_filters",
        request: requests::ClientRequest,
        response: Vec<SpaceRoomFilter>,
        handler: handlers::handle_get_space_room_filters
    },
    SET_SPACE_ORDER {
        visibility: Public,
        id: "set_space_order",
        request: requests::ReorderRequest,
        response: (),
        handler: handlers::handle_set_space_order
    },
    ADD_SPACE_CHILD {
        visibility: Public,
        id: "add_space_child",
        request: requests::SpaceChildRequest,
        response: (),
        handler: handlers::handle_add_space_child
    },
    REMOVE_SPACE_CHILD {
        visibility: Public,
        id: "remove_space_child",
        request: requests::SpaceChildRequest,
        response: (),
        handler: handlers::handle_remove_space_child
    },
    GET_SPACE_SETTINGS {
        visibility: Public,
        id: "get_space_settings",
        request: requests::ClientSpaceRequest,
        response: SpaceSettingsState,
        handler: handlers::handle_get_space_settings
    },
    GET_SPACE_MEMBERS {
        visibility: Public,
        id: "get_space_members",
        request: requests::ClientSpaceRequest,
        response: Vec<MemberInfo>,
        handler: handlers::handle_get_space_members
    },
    GET_SPACE_MODERATION_STATE {
        visibility: Public,
        id: "get_space_moderation_state",
        request: requests::ClientSpaceRequest,
        response: RoomModerationState,
        handler: handlers::handle_get_space_moderation_state
    },
    MUTE_SPACE_USER {
        visibility: Public,
        id: "mute_space_user",
        request: requests::SpaceUserRequest,
        response: (),
        handler: handlers::handle_mute_space_user
    },
    UNMUTE_SPACE_USER {
        visibility: Public,
        id: "unmute_space_user",
        request: requests::SpaceUserRequest,
        response: (),
        handler: handlers::handle_unmute_space_user
    },
    KICK_SPACE_USER {
        visibility: Public,
        id: "kick_space_user",
        request: requests::SpaceUserReasonRequest,
        response: (),
        handler: handlers::handle_kick_space_user
    },
    BAN_SPACE_USER {
        visibility: Public,
        id: "ban_space_user",
        request: requests::SpaceUserReasonRequest,
        response: (),
        handler: handlers::handle_ban_space_user
    },
    UNBAN_SPACE_USER {
        visibility: Public,
        id: "unban_space_user",
        request: requests::SpaceUserRequest,
        response: (),
        handler: handlers::handle_unban_space_user
    },
    SET_SPACE_AVATAR {
        visibility: Public,
        id: "set_space_avatar",
        request: requests::SetSpaceAvatarRequest,
        response: (),
        handler: handlers::handle_set_space_avatar
    },
    SET_SPACE_AVATAR_FILE {
        visibility: Private,
        id: "set_space_avatar_file",
        request: requests::SetSpaceAvatarFileRequest,
        response: (),
        handler: handlers::handle_set_space_avatar_file
    },
    SET_SPACE_BANNER {
        visibility: Public,
        id: "set_space_banner",
        request: requests::SetSpaceBannerRequest,
        response: (),
        handler: handlers::handle_set_space_banner
    },
    SET_SPACE_BANNER_FILE {
        visibility: Private,
        id: "set_space_banner_file",
        request: requests::SetSpaceAvatarFileRequest,
        response: (),
        handler: handlers::handle_set_space_banner_file
    },
    SET_SPACE_JOIN_RULE {
        visibility: Public,
        id: "set_space_join_rule",
        request: requests::SetSpaceJoinRuleRequest,
        response: (),
        handler: handlers::handle_set_space_join_rule
    },
    SET_SPACE_GUEST_ACCESS {
        visibility: Public,
        id: "set_space_guest_access",
        request: requests::SetSpaceGuestAccessRequest,
        response: (),
        handler: handlers::handle_set_space_guest_access
    },
    SET_SPACE_HISTORY_VISIBILITY {
        visibility: Public,
        id: "set_space_history_visibility",
        request: requests::SetSpaceHistoryVisibilityRequest,
        response: (),
        handler: handlers::handle_set_space_history_visibility
    },
    SET_SPACE_CANONICAL_ALIAS {
        visibility: Public,
        id: "set_space_canonical_alias",
        request: requests::SetSpaceCanonicalAliasRequest,
        response: (),
        handler: handlers::handle_set_space_canonical_alias
    },
    ADD_SPACE_LOCAL_ALIAS {
        visibility: Public,
        id: "add_space_local_alias",
        request: requests::SpaceAliasRequest,
        response: (),
        handler: handlers::handle_add_space_local_alias
    },
    REMOVE_SPACE_LOCAL_ALIAS {
        visibility: Public,
        id: "remove_space_local_alias",
        request: requests::SpaceAliasRequest,
        response: (),
        handler: handlers::handle_remove_space_local_alias
    },
    SET_SPACE_DIRECTORY_VISIBILITY {
        visibility: Public,
        id: "set_space_directory_visibility",
        request: requests::SetSpaceDirectoryVisibilityRequest,
        response: (),
        handler: handlers::handle_set_space_directory_visibility
    },
    SET_SPACE_NOTIFICATION_SETTING {
        visibility: Public,
        id: "set_space_notification_setting",
        request: requests::SetSpaceNotificationSettingRequest,
        response: SpaceNotificationUpdateResult,
        handler: handlers::handle_set_space_notification_setting
    },
    OPEN_SPACE_BRANCH {
        visibility: Public,
        id: "open_space_branch",
        request: requests::ClientSpaceRequest,
        response: SpaceBranchSnapshot,
        handler: handlers::handle_open_space_branch
    },
    GET_SPACE_BRANCH_SNAPSHOT {
        visibility: Public,
        id: "get_space_branch_snapshot",
        request: requests::SpaceBranchRequest,
        response: SpaceBranchSnapshot,
        handler: handlers::handle_get_space_branch_snapshot
    },
    PAGINATE_SPACE_BRANCH {
        visibility: Public,
        id: "paginate_space_branch",
        request: requests::SpaceBranchRequest,
        response: SpaceBranchSnapshot,
        handler: handlers::handle_paginate_space_branch
    },
    RESET_SPACE_BRANCH {
        visibility: Public,
        id: "reset_space_branch",
        request: requests::SpaceBranchRequest,
        response: SpaceBranchSnapshot,
        handler: handlers::handle_reset_space_branch
    },
    CLOSE_SPACE_BRANCH {
        visibility: Public,
        id: "close_space_branch",
        request: requests::SpaceBranchRequest,
        response: (),
        handler: handlers::handle_close_space_branch
    },
}
