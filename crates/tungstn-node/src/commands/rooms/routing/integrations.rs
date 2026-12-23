//! Room notification, call, bridge, and poll commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    GET_ROOM_NOTIFICATION_MODE {
        visibility: Public, id: "get_room_notification_mode", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::PushRule,
        handler: Async(handlers::handle_get_room_notification_mode)
    },
    GET_ROOM_NOTIFICATION_SETTINGS {
        visibility: Public, id: "get_room_notification_settings",
        request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomNotificationSettingsState,
        handler: Async(handlers::handle_get_room_notification_settings)
    },
    SET_ROOM_NOTIFICATION_SETTING {
        visibility: Public, id: "set_room_notification_setting",
        request: requests::ClientRoomNotificationModeSettingRequest, response: (),
        handler: Async(handlers::handle_set_room_notification_setting)
    },
    SET_ROOM_NOTIFICATION_MODE {
        visibility: Public, id: "set_room_notification_mode",
        request: requests::ClientRoomPushRuleRequest, response: (),
        handler: Async(handlers::handle_set_room_notification_mode)
    },
    GET_ROOM_BRIDGE_STATE {
        visibility: Public, id: "get_room_bridge_state", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomBridgeState,
        handler: Async(handlers::handle_get_room_bridge_state)
    },
    GET_ROOM_POLL_HISTORY_STATE {
        visibility: Public, id: "get_room_poll_history_state", request: requests::ClientRoomRequest,
        response: tungstn_ipc_types::RoomPollHistoryState,
        handler: Async(handlers::handle_get_room_poll_history_state)
    },
}
