//! Room summaries and server capability commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    GET_ROOMS {
        visibility: Public, id: "get_rooms", request: requests::ClientRequest,
        response: Vec<tungstn_ipc_types::RoomSummary>, handler: Async(handlers::handle_get_rooms)
    },
    GET_ROOM_VERSIONS_CAPABILITY {
        visibility: Public, id: "get_room_versions_capability", request: requests::ClientRequest,
        response: tungstn_ipc_types::RoomVersionsCapability,
        handler: Async(handlers::handle_get_room_versions_capability)
    },
    GET_ROOM {
        visibility: Public, id: "get_room", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomSummary, handler: Async(handlers::handle_get_room)
    },
    GET_MEDIA_UPLOAD_CONFIG {
        visibility: Public, id: "get_media_upload_config", request: requests::ClientRequest,
        response: tungstn_ipc_types::MediaUploadConfig,
        handler: Async(handlers::handle_get_media_upload_config)
    },
}
