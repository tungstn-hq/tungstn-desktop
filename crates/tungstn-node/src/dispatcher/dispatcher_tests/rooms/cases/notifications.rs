use serde_json::json;

use super::super::{
    CommandCase, GET_ROOM_BRIDGE_STATE, GET_ROOM_NOTIFICATION_MODE, GET_ROOM_NOTIFICATION_SETTINGS,
    GET_ROOM_POLL_HISTORY_STATE, SET_ROOM_NOTIFICATION_MODE, SET_ROOM_NOTIFICATION_SETTING, error,
};

pub(super) fn command_cases() -> Vec<CommandCase> {
    vec![
        client_room_case(GET_ROOM_NOTIFICATION_MODE),
        client_room_case(GET_ROOM_NOTIFICATION_SETTINGS),
        CommandCase::new(
            SET_ROOM_NOTIFICATION_SETTING,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "mode": "MentionsOnly"
            }),
            json!(["missing-client", "!room:example.org", "MentionsOnly"]),
            room_not_found(),
        ),
        CommandCase::new(
            SET_ROOM_NOTIFICATION_MODE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "mode": "DontNotify"
            }),
            json!(["missing-client", "!room:example.org", "DontNotify"]),
            room_not_found(),
        ),
        client_room_case(GET_ROOM_BRIDGE_STATE),
        client_room_case(GET_ROOM_POLL_HISTORY_STATE),
    ]
}

fn room_not_found() -> super::super::ExpectedOutcome {
    error("RoomNotFound", "Room not found")
}

fn client_room_case(command: &'static str) -> CommandCase {
    CommandCase::new(
        command,
        json!({ "clientId": "missing-client", "roomId": "!room:example.org" }),
        json!(["missing-client", "!room:example.org"]),
        room_not_found(),
    )
}
