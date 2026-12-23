//! Room access, encryption, alias, and directory commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    GET_ROOM_ACCESS_SETTINGS {
        visibility: Public, id: "get_room_access_settings", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomAccessSettingsState,
        handler: Async(handlers::handle_get_room_access_settings)
    },
    SET_ROOM_JOIN_RULE {
        visibility: Public, id: "set_room_join_rule", request: requests::ClientRoomJoinRuleRequest,
        response: (), handler: Async(handlers::handle_set_room_join_rule)
    },
    SET_ROOM_GUEST_ACCESS {
        visibility: Public, id: "set_room_guest_access",
        request: requests::ClientRoomGuestAccessRequest, response: (),
        handler: Async(handlers::handle_set_room_guest_access)
    },
    SET_ROOM_HISTORY_VISIBILITY {
        visibility: Public, id: "set_room_history_visibility",
        request: requests::ClientRoomHistoryVisibilityRequest, response: (),
        handler: Async(handlers::handle_set_room_history_visibility)
    },
    ENABLE_ROOM_ENCRYPTION {
        visibility: Public, id: "enable_room_encryption", request: requests::ClientRoomRequest,
        response: (), handler: Async(handlers::handle_enable_room_encryption)
    },
    SET_ROOM_CANONICAL_ALIAS {
        visibility: Public, id: "set_room_canonical_alias",
        request: requests::ClientRoomCanonicalAliasRequest, response: (),
        handler: Async(handlers::handle_set_room_canonical_alias)
    },
    ADD_ROOM_LOCAL_ALIAS {
        visibility: Public, id: "add_room_local_alias", request: requests::ClientRoomAliasRequest,
        response: (), handler: Async(handlers::handle_add_room_local_alias)
    },
    REMOVE_ROOM_LOCAL_ALIAS {
        visibility: Public, id: "remove_room_local_alias",
        request: requests::ClientRoomAliasRequest, response: (),
        handler: Async(handlers::handle_remove_room_local_alias)
    },
    SET_ROOM_DIRECTORY_VISIBILITY {
        visibility: Public, id: "set_room_directory_visibility",
        request: requests::ClientRoomDirectoryVisibilityRequest, response: (),
        handler: Async(handlers::handle_set_room_directory_visibility)
    },
}
