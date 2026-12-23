use serde_json::json;

use super::{
    CLOSE_ROOM_TIMELINE, CommandCase, FETCH_REPLY_DETAILS, GET_ROOM_MEMBERS,
    GET_ROOM_VOICE_PARTICIPANTS, OPEN_ROOM_TIMELINE, OPEN_ROOM_TIMELINE_AROUND_EVENT,
    PAGINATE_BACKWARD, PAGINATE_FORWARD, SEND_FULLY_READ_MARKER, SEND_TYPING_NOTICE,
    TOGGLE_REACTION, UNSUBSCRIBE, error, success,
};

const CLIENT_ID: &str = "missing-client";
const ROOM_ID: &str = "!missing:example.org";
const EVENT_ID: &str = "$event:example.org";
const SUBSCRIPTION_ID: &str = "00000000-0000-0000-0000-000000000000";

pub(super) fn command_cases() -> [CommandCase; 12] {
    [
        CommandCase::new(
            FETCH_REPLY_DETAILS,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "replyingEventId": EVENT_ID
            }),
            json!([CLIENT_ID, ROOM_ID, EVENT_ID]),
            error("RoomNotFound", "Failed to fetch reply details"),
        ),
        CommandCase::new(
            OPEN_ROOM_TIMELINE,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            json!([CLIENT_ID, ROOM_ID]),
            error("ClientNotFound", "Client not found"),
        ),
        CommandCase::new(
            OPEN_ROOM_TIMELINE_AROUND_EVENT,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "eventId": EVENT_ID,
                "numContextEvents": null
            }),
            json!([CLIENT_ID, ROOM_ID, EVENT_ID, null]),
            error("ClientNotFound", "Client not found"),
        ),
        CommandCase::new(
            CLOSE_ROOM_TIMELINE,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            json!([CLIENT_ID, ROOM_ID]),
            success(json!(null)),
        ),
        CommandCase::new(
            UNSUBSCRIBE,
            json!({ "subscriptionId": SUBSCRIPTION_ID }),
            json!([SUBSCRIPTION_ID]),
            success(json!(null)),
        ),
        CommandCase::new(
            PAGINATE_BACKWARD,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "options": null }),
            json!([CLIENT_ID, ROOM_ID, null]),
            error("RoomNotFound", "Failed to load more messages"),
        ),
        CommandCase::new(
            PAGINATE_FORWARD,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "options": null }),
            json!([CLIENT_ID, ROOM_ID, null]),
            error("RoomNotFound", "Failed to load more messages"),
        ),
        CommandCase::new(
            TOGGLE_REACTION,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "eventId": EVENT_ID,
                "key": "👍"
            }),
            json!([CLIENT_ID, ROOM_ID, EVENT_ID, "👍"]),
            error("Other", "Failed to toggle reaction"),
        ),
        CommandCase::new(
            SEND_TYPING_NOTICE,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "typing": true }),
            json!([CLIENT_ID, ROOM_ID, true]),
            success(json!(null)),
        ),
        CommandCase::new(
            SEND_FULLY_READ_MARKER,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "eventId": EVENT_ID }),
            json!([CLIENT_ID, ROOM_ID, EVENT_ID]),
            error("RoomNotFound", "Room not found"),
        ),
        CommandCase::new(
            GET_ROOM_MEMBERS,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            json!([CLIENT_ID, ROOM_ID]),
            error("RoomNotFound", "Room not found"),
        ),
        CommandCase::new(
            GET_ROOM_VOICE_PARTICIPANTS,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            json!([CLIENT_ID, ROOM_ID]),
            error("RoomNotFound", "Room not found"),
        ),
    ]
}
