//! Room emoticon-pack, sidecar-repair, and healing-record commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    GET_ROOM_EMOTICON_STATE {
        visibility: Public, id: "get_room_emoticon_state",
        request: requests::GetRoomEmoticonStateRequest,
        response: tungstn_core::emoticons::RoomEmoticonState,
        handler: Async(handlers::handle_get_room_emoticon_state)
    },
    CREATE_ROOM_EMOTICON_PACK {
        visibility: Public, id: "create_room_emoticon_pack",
        request: requests::CreateRoomEmoticonPackRequest, response: (),
        handler: Async(handlers::handle_create_room_emoticon_pack)
    },
    CREATE_ROOM_EMOTICON_PACK_FILE {
        visibility: Private, id: "create_room_emoticon_pack_file",
        request: crate::commands::rooms::CreateRoomEmoticonPackFileRequest, response: (),
        handler: Async(handlers::handle_create_room_emoticon_pack_file)
    },
    UPDATE_ROOM_EMOTICON_PACK {
        visibility: Public, id: "update_room_emoticon_pack",
        request: crate::commands::rooms::UpdateRoomEmoticonPackRequest, response: (),
        handler: Async(handlers::handle_update_room_emoticon_pack)
    },
    UPDATE_ROOM_EMOTICON_PACK_FILE {
        visibility: Private, id: "update_room_emoticon_pack_file",
        request: crate::commands::rooms::UpdateRoomEmoticonPackFileRequest, response: (),
        handler: Async(handlers::handle_update_room_emoticon_pack_file)
    },
    DELETE_ROOM_EMOTICON_PACK {
        visibility: Public, id: "delete_room_emoticon_pack",
        request: requests::ClientRoomStateKeyRequest, response: (),
        handler: Async(handlers::handle_delete_room_emoticon_pack)
    },
    MIGRATE_ROOM_EMOTICON_PACK {
        visibility: Public, id: "migrate_room_emoticon_pack",
        request: requests::ClientRoomStateKeyRequest, response: (),
        handler: Async(handlers::handle_migrate_room_emoticon_pack)
    },
    CREATE_ROOM_EMOTICON {
        visibility: Public, id: "create_room_emoticon",
        request: crate::commands::rooms::CreateRoomEmoticonRequest, response: (),
        handler: Async(handlers::handle_create_room_emoticon)
    },
    CREATE_ROOM_EMOTICON_FILE {
        visibility: Private, id: "create_room_emoticon_file",
        request: crate::commands::rooms::CreateRoomEmoticonFileRequest, response: (),
        handler: Async(handlers::handle_create_room_emoticon_file)
    },
    UPDATE_ROOM_EMOTICON {
        visibility: Public, id: "update_room_emoticon",
        request: crate::commands::rooms::UpdateRoomEmoticonRequest, response: (),
        handler: Async(handlers::handle_update_room_emoticon)
    },
    UPDATE_ROOM_EMOTICON_FILE {
        visibility: Private, id: "update_room_emoticon_file",
        request: crate::commands::rooms::UpdateRoomEmoticonFileRequest, response: (),
        handler: Async(handlers::handle_update_room_emoticon_file)
    },
    DELETE_ROOM_EMOTICON {
        visibility: Public, id: "delete_room_emoticon",
        request: requests::DeleteRoomEmoticonRequest, response: (),
        handler: Async(handlers::handle_delete_room_emoticon)
    },
    UPSERT_ROOM_EMOTICON_METADATA {
        visibility: Public, id: "upsert_room_emoticon_metadata",
        request: requests::ClientRoomMetadataRequest, response: (),
        handler: Async(handlers::handle_upsert_room_emoticon_metadata)
    },
    DELETE_ROOM_EMOTICON_METADATA {
        visibility: Public, id: "delete_room_emoticon_metadata",
        request: requests::ClientRoomEmojiIdRequest, response: (),
        handler: Async(handlers::handle_delete_room_emoticon_metadata)
    },
    UPSERT_ROOM_EMOTICON_REPAIR {
        visibility: Public, id: "upsert_room_emoticon_repair",
        request: requests::ClientRoomRepairRequest, response: (),
        handler: Async(handlers::handle_upsert_room_emoticon_repair)
    },
    DELETE_ROOM_EMOTICON_REPAIR {
        visibility: Public, id: "delete_room_emoticon_repair",
        request: requests::ClientRoomEmojiIdRequest, response: (),
        handler: Async(handlers::handle_delete_room_emoticon_repair)
    },
    REQUEST_ROOM_EMOTICON_REPAIR {
        visibility: Public, id: "request_room_emoticon_repair",
        request: requests::ClientRoomEmojiIdRequest,
        response: tungstn_core::emoticons::TungstnEmojiRepairRequest,
        handler: Async(handlers::handle_request_room_emoticon_repair)
    },
    DELETE_ROOM_EMOTICON_REPAIR_REQUEST {
        visibility: Public, id: "delete_room_emoticon_repair_request",
        request: requests::ClientRoomEmojiIdRequest, response: (),
        handler: Async(handlers::handle_delete_room_emoticon_repair_request)
    },
    SYNTHESIZE_ROOM_MISSING_EMOTICON_SIDECARS {
        visibility: Public, id: "synthesize_room_missing_emoticon_sidecars",
        request: requests::ClientRoomRequest, response: u32,
        handler: Async(handlers::handle_synthesize_room_missing_emoticon_sidecars)
    },
    PUBLISH_ROOM_REPAIR_LOCATION {
        visibility: Public, id: "publish_room_repair_location",
        request: requests::PublishRoomRepairLocationRequest, response: (),
        handler: Async(handlers::handle_publish_room_repair_location)
    },
    RELINK_ROOM_EMOTICON_METADATA {
        visibility: Public, id: "relink_room_emoticon_metadata",
        request: requests::RelinkRoomEmoticonMetadataRequest, response: (),
        handler: Async(handlers::handle_relink_room_emoticon_metadata)
    },
    RECORD_ROOM_EMOTICON_FETCH_FAILURE {
        visibility: Public, id: "record_room_emoticon_fetch_failure",
        request: requests::RecordRoomEmoticonRequest, response: (),
        handler: Sync(handlers::handle_record_room_emoticon_fetch_failure)
    },
    RECORD_ROOM_EMOTICON_VALIDATED {
        visibility: Public, id: "record_room_emoticon_validated",
        request: requests::RecordRoomEmoticonRequest, response: (),
        handler: Sync(handlers::handle_record_room_emoticon_validated)
    },
}
