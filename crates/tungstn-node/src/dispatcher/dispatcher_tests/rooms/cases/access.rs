use serde_json::{Value, json};

use super::super::{
    ACCEPT_KNOCK_REQUEST, BAN_KNOCK_REQUEST, CANCEL_KNOCK_REQUEST, CANCEL_ROOM_JOIN,
    CREATE_DIRECT_MESSAGE, CREATE_ROOM_ENTRY, CommandCase, DECLINE_KNOCK_REQUEST, GET_MY_PROFILE,
    GET_ROOM_KNOCK_REQUESTS, JOIN_ROOM_BY_ADDRESS, KNOCK_ROOM_BY_ADDRESS, MARK_KNOCK_REQUEST_SEEN,
    PREVIEW_ROOM_BY_ADDRESS, error, ok_null,
};

const CLIENT_ID: &str = "missing-client";
const ROOM_ID: &str = "!room:example.org";
const USER_ID: &str = "@alice:example.org";

fn create_room_request(visibility: &str, room_alias_name: Option<&str>) -> Value {
    json!({
        "name": "General",
        "topic": "A topic",
        "room_type": "Default",
        "visibility": visibility,
        "enable_e2ee": true,
        "room_alias_name": room_alias_name,
        "parent_space_id": null
    })
}

pub(super) fn command_cases() -> Vec<CommandCase> {
    let create_request = create_room_request("Private", None);

    vec![
        CommandCase::new(
            CREATE_ROOM_ENTRY,
            json!({ "clientId": CLIENT_ID, "request": create_request }),
            json!([CLIENT_ID, create_request]),
            error(
                "Other",
                "Failed to create room or space: Client not found: missing-client",
            ),
        ),
        CommandCase::new(
            JOIN_ROOM_BY_ADDRESS,
            json!({ "clientId": CLIENT_ID, "address": ROOM_ID }),
            json!([CLIENT_ID, ROOM_ID]),
            error(
                "Other",
                "Failed to join room. Check the address and try again.",
            ),
        ),
        CommandCase::new(
            CANCEL_ROOM_JOIN,
            json!({ "operationId": "unknown-join-op" }),
            json!(["unknown-join-op"]),
            ok_null(),
        ),
        CommandCase::new(
            PREVIEW_ROOM_BY_ADDRESS,
            json!({ "clientId": CLIENT_ID, "address": ROOM_ID }),
            json!([CLIENT_ID, ROOM_ID]),
            error(
                "Other",
                "Failed to load room access details. Check the address and try again.",
            ),
        ),
        CommandCase::new(
            KNOCK_ROOM_BY_ADDRESS,
            json!({
                "clientId": CLIENT_ID,
                "address": ROOM_ID,
                "reason": "Please let me in"
            }),
            json!([CLIENT_ID, ROOM_ID, "Please let me in"]),
            error(
                "Other",
                "Failed to request access. Check the address and try again.",
            ),
        ),
        CommandCase::new(
            CANCEL_KNOCK_REQUEST,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            json!([CLIENT_ID, ROOM_ID]),
            error("Other", "Failed to cancel the access request."),
        ),
        CommandCase::new(
            GET_ROOM_KNOCK_REQUESTS,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            json!([CLIENT_ID, ROOM_ID]),
            error("Other", "Failed to load access requests."),
        ),
        CommandCase::new(
            ACCEPT_KNOCK_REQUEST,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "userId": USER_ID }),
            json!([CLIENT_ID, ROOM_ID, USER_ID]),
            error("Other", "Failed to accept the access request."),
        ),
        CommandCase::new(
            DECLINE_KNOCK_REQUEST,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "userId": USER_ID,
                "reason": "Not now"
            }),
            json!([CLIENT_ID, ROOM_ID, USER_ID, "Not now"]),
            error("Other", "Failed to decline the access request."),
        ),
        CommandCase::new(
            BAN_KNOCK_REQUEST,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "userId": USER_ID,
                "reason": "Abuse"
            }),
            json!([CLIENT_ID, ROOM_ID, USER_ID, "Abuse"]),
            error("Other", "Failed to ban the requester."),
        ),
        CommandCase::new(
            MARK_KNOCK_REQUEST_SEEN,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "userId": USER_ID }),
            json!([CLIENT_ID, ROOM_ID, USER_ID]),
            error("Other", "Failed to update the access request."),
        ),
        CommandCase::new(
            CREATE_DIRECT_MESSAGE,
            json!({ "clientId": CLIENT_ID, "userId": USER_ID }),
            json!([CLIENT_ID, USER_ID]),
            error(
                "Other",
                "Failed to start chat. Check the user ID and try again.",
            ),
        ),
        CommandCase::new(
            GET_MY_PROFILE,
            json!({ "clientId": CLIENT_ID }),
            json!([CLIENT_ID]),
            error("Other", "Failed to get profile"),
        ),
    ]
}
