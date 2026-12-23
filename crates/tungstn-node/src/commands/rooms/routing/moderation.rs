//! Room permission, power-level, and moderation commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    GET_ROOM_PERMISSIONS {
        visibility: Public, id: "get_room_permissions", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::Permissions,
        handler: Async(handlers::handle_get_room_permissions)
    },
    REDACT_EVENT {
        visibility: Public, id: "redact_event", request: requests::ClientRoomEventRequest,
        response: (), handler: Async(handlers::handle_redact_event)
    },
    SET_MEMBER_ROLE {
        visibility: Public, id: "set_member_role", request: requests::ClientRoomUserRoleRequest,
        response: (), handler: Async(handlers::handle_set_member_role)
    },
    GET_ROOM_POWER_LEVELS {
        visibility: Public, id: "get_room_power_levels", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomPowerLevelState,
        handler: Async(handlers::handle_get_room_power_levels)
    },
    UPDATE_ROOM_POWER_LEVEL_DEFAULTS {
        visibility: Public, id: "update_room_power_level_defaults",
        request: requests::ClientRoomPowerPatchRequest, response: (),
        handler: Async(handlers::handle_update_room_power_level_defaults)
    },
    SET_ROOM_EVENT_POWER_LEVEL {
        visibility: Public, id: "set_room_event_power_level",
        request: requests::ClientRoomEventPowerRequest, response: (),
        handler: Async(handlers::handle_set_room_event_power_level)
    },
    SET_ROOM_USER_POWER_LEVEL {
        visibility: Public, id: "set_room_user_power_level",
        request: requests::ClientRoomUserPowerRequest, response: (),
        handler: Async(handlers::handle_set_room_user_power_level)
    },
    GET_ROOM_POWER_LEVEL_TAGS {
        visibility: Public, id: "get_room_power_level_tags", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomPowerLevelTags,
        handler: Async(handlers::handle_get_room_power_level_tags)
    },
    SET_ROOM_POWER_LEVEL_TAGS {
        visibility: Public, id: "set_room_power_level_tags",
        request: requests::ClientRoomPowerLevelTagsRequest, response: (),
        handler: Async(handlers::handle_set_room_power_level_tags)
    },
    UPLOAD_POWER_LEVEL_TAG_ICON {
        visibility: Public, id: "upload_power_level_tag_icon",
        request: requests::ClientRoomPowerLevelTagIconRequest, response: String,
        handler: Async(handlers::handle_upload_power_level_tag_icon)
    },
    UPLOAD_POWER_LEVEL_TAG_ICON_FILE {
        visibility: Private, id: "upload_power_level_tag_icon_file",
        request: requests::ClientRoomPowerLevelTagIconFileRequest, response: String,
        handler: Async(handlers::handle_upload_power_level_tag_icon_file)
    },
    GET_ROOM_MODERATION_STATE {
        visibility: Public, id: "get_room_moderation_state", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomModerationState,
        handler: Async(handlers::handle_get_room_moderation_state)
    },
    MUTE_ROOM_USER {
        visibility: Public, id: "mute_room_user", request: requests::ClientRoomUserRequest,
        response: (), handler: Async(handlers::handle_mute_room_user)
    },
    UNMUTE_ROOM_USER {
        visibility: Public, id: "unmute_room_user", request: requests::ClientRoomUserRequest,
        response: (), handler: Async(handlers::handle_unmute_room_user)
    },
    KICK_ROOM_USER {
        visibility: Public, id: "kick_room_user", request: requests::ClientRoomUserReasonRequest,
        response: (), handler: Async(handlers::handle_kick_room_user)
    },
    BAN_ROOM_USER {
        visibility: Public, id: "ban_room_user", request: requests::ClientRoomUserReasonRequest,
        response: (), handler: Async(handlers::handle_ban_room_user)
    },
    UNBAN_ROOM_USER {
        visibility: Public, id: "unban_room_user", request: requests::ClientRoomUserRequest,
        response: (), handler: Async(handlers::handle_unban_room_user)
    },
}
