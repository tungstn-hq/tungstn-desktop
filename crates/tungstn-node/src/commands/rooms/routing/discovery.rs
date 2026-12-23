//! Room creation, discovery, knocking, and profile commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    CREATE_ROOM_ENTRY {
        visibility: Public, id: "create_room_entry", request: requests::CreateRoomEntryRequest,
        response: String, handler: Async(handlers::handle_create_room_entry)
    },
    JOIN_ROOM_BY_ADDRESS {
        visibility: Public, id: "join_room_by_address",
        request: requests::JoinRoomByAddressRequest, response: String,
        handler: Async(handlers::handle_join_room_by_address)
    },
    CANCEL_ROOM_JOIN {
        visibility: Public, id: "cancel_room_join",
        request: requests::CancelRoomJoinRequest, response: (),
        handler: Sync(handlers::handle_cancel_room_join)
    },
    PREVIEW_ROOM_BY_ADDRESS {
        visibility: Public, id: "preview_room_by_address",
        request: requests::OptionalClientAddressRequest,
        response: tungstn_ipc_types::RoomAccessPreview,
        handler: Async(handlers::handle_preview_room_by_address)
    },
    KNOCK_ROOM_BY_ADDRESS {
        visibility: Public, id: "knock_room_by_address",
        request: requests::KnockRoomByAddressRequest, response: String,
        handler: Async(handlers::handle_knock_room_by_address)
    },
    CANCEL_KNOCK_REQUEST {
        visibility: Public, id: "cancel_knock_request", request: requests::ClientRoomRequest,
        response: (), handler: Async(handlers::handle_cancel_knock_request)
    },
    GET_ROOM_KNOCK_REQUESTS {
        visibility: Public, id: "get_room_knock_requests", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomKnockRequests,
        handler: Async(handlers::handle_get_room_knock_requests)
    },
    ACCEPT_KNOCK_REQUEST {
        visibility: Public, id: "accept_knock_request", request: requests::ClientRoomUserRequest,
        response: (), handler: Async(handlers::handle_accept_knock_request)
    },
    DECLINE_KNOCK_REQUEST {
        visibility: Public, id: "decline_knock_request",
        request: requests::ClientRoomUserReasonRequest, response: (),
        handler: Async(handlers::handle_decline_knock_request)
    },
    BAN_KNOCK_REQUEST {
        visibility: Public, id: "ban_knock_request",
        request: requests::ClientRoomUserReasonRequest, response: (),
        handler: Async(handlers::handle_ban_knock_request)
    },
    MARK_KNOCK_REQUEST_SEEN {
        visibility: Public, id: "mark_knock_request_seen",
        request: requests::ClientRoomUserRequest, response: (),
        handler: Async(handlers::handle_mark_knock_request_seen)
    },
    CREATE_DIRECT_MESSAGE {
        visibility: Public, id: "create_direct_message", request: requests::ClientUserRequest,
        response: String, handler: Async(handlers::handle_create_direct_message)
    },
    GET_MY_PROFILE {
        visibility: Public, id: "get_my_profile", request: requests::OptionalClientRequest,
        response: tungstn_ipc_types::MyProfile, handler: Async(handlers::handle_get_my_profile)
    },
}
