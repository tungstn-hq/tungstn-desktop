//! Room membership and lifecycle settings commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    LEAVE_ROOM {
        visibility: Public, id: "leave_room", request: requests::ClientRoomRequest,
        response: (), handler: Async(handlers::handle_leave_room)
    },
    INVITE_USER {
        visibility: Public, id: "invite_user", request: requests::ClientRoomUserRequest,
        response: (), handler: Async(handlers::handle_invite_user)
    },
    ACCEPT_INVITE {
        visibility: Public, id: "accept_invite", request: requests::ClientRoomRequest,
        response: (), handler: Async(handlers::handle_accept_invite)
    },
    DECLINE_INVITE {
        visibility: Public, id: "decline_invite", request: requests::DeclineInviteRequest,
        response: (), handler: Async(handlers::handle_decline_invite)
    },
    SET_ROOM_NAME {
        visibility: Public, id: "set_room_name", request: requests::ClientRoomNameRequest,
        response: (), handler: Async(handlers::handle_set_room_name)
    },
    SET_ROOM_TOPIC {
        visibility: Public, id: "set_room_topic", request: requests::ClientRoomTopicRequest,
        response: (), handler: Async(handlers::handle_set_room_topic)
    },
    SET_ROOM_AVATAR {
        visibility: Public, id: "set_room_avatar", request: requests::SetRoomAvatarRequest,
        response: (), handler: Async(handlers::handle_set_room_avatar)
    },
    SET_ROOM_AVATAR_FILE {
        visibility: Private, id: "set_room_avatar_file",
        request: requests::SetRoomAvatarFileRequest,
        response: (), handler: Async(handlers::handle_set_room_avatar_file)
    },
    UPGRADE_ROOM {
        visibility: Public, id: "upgrade_room", request: requests::ClientRoomVersionRequest,
        response: String, handler: Async(handlers::handle_upgrade_room)
    },
}
