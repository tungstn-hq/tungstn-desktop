use serde_json::json;

use super::super::{
    ACCEPT_INVITE, BAN_ROOM_USER, CommandCase, DECLINE_INVITE, GET_ROOM_MODERATION_STATE,
    GET_ROOM_PERMISSIONS, GET_ROOM_POWER_LEVEL_TAGS, GET_ROOM_POWER_LEVELS, INVITE_USER,
    KICK_ROOM_USER, LEAVE_ROOM, MUTE_ROOM_USER, REDACT_EVENT, SET_MEMBER_ROLE,
    SET_ROOM_EVENT_POWER_LEVEL, SET_ROOM_POWER_LEVEL_TAGS, SET_ROOM_USER_POWER_LEVEL,
    UNBAN_ROOM_USER, UNMUTE_ROOM_USER, UPDATE_ROOM_POWER_LEVEL_DEFAULTS,
    UPLOAD_POWER_LEVEL_TAG_ICON, error,
};

pub(super) fn command_cases() -> Vec<CommandCase> {
    vec![
        client_room_case(GET_ROOM_PERMISSIONS),
        CommandCase::new(
            REDACT_EVENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": "$event:example.org"
            }),
            json!(["missing-client", "!room:example.org", "$event:example.org"]),
            error("RoomNotFound", "Room not found"),
        ),
        CommandCase::new(
            SET_MEMBER_ROLE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "role": "Moderator"
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "@alice:example.org",
                "Moderator"
            ]),
            client_not_found(),
        ),
        client_room_case(GET_ROOM_POWER_LEVELS),
        CommandCase::new(
            UPDATE_ROOM_POWER_LEVEL_DEFAULTS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "patch": {
                    "users_default": 0,
                    "events_default": 1,
                    "state_default": 50,
                    "invite": 10,
                    "kick": 40,
                    "ban": 50,
                    "redact": 60,
                    "notifications_room": 70
                }
            }),
            json!([
                "missing-client",
                "!room:example.org",
                {
                    "users_default": 0,
                    "events_default": 1,
                    "state_default": 50,
                    "invite": 10,
                    "kick": 40,
                    "ban": 50,
                    "redact": 60,
                    "notifications_room": 70
                }
            ]),
            client_not_found(),
        ),
        CommandCase::new(
            SET_ROOM_EVENT_POWER_LEVEL,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventType": "m.room.topic",
                "powerLevel": 50
            }),
            json!(["missing-client", "!room:example.org", "m.room.topic", 50]),
            client_not_found(),
        ),
        CommandCase::new(
            SET_ROOM_USER_POWER_LEVEL,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "powerLevel": 50
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "@alice:example.org",
                50
            ]),
            client_not_found(),
        ),
        client_room_case(GET_ROOM_POWER_LEVEL_TAGS),
        CommandCase::new(
            SET_ROOM_POWER_LEVEL_TAGS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "tags": [{
                    "level": 25,
                    "name": "Helper",
                    "color": "#30a46c",
                    "icon": { "kind": "emoji", "value": "🛠️" }
                }]
            }),
            json!([
                "missing-client",
                "!room:example.org",
                [{
                    "level": 25,
                    "name": "Helper",
                    "color": "#30a46c",
                    "icon": { "kind": "emoji", "value": "🛠️" }
                }]
            ]),
            client_not_found(),
        ),
        CommandCase::new(
            UPLOAD_POWER_LEVEL_TAG_ICON,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "bytes": [137, 80, 78, 71],
                "mimeType": "image/png"
            }),
            json!([
                "missing-client",
                "!room:example.org",
                [137, 80, 78, 71],
                "image/png"
            ]),
            client_not_found(),
        ),
        client_room_case(GET_ROOM_MODERATION_STATE),
        client_room_user_case(MUTE_ROOM_USER),
        client_room_user_case(UNMUTE_ROOM_USER),
        CommandCase::new(
            KICK_ROOM_USER,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "reason": "disruptive"
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "@alice:example.org",
                "disruptive"
            ]),
            client_not_found(),
        ),
        CommandCase::new(
            BAN_ROOM_USER,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "reason": "policy violation"
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "@alice:example.org",
                "policy violation"
            ]),
            client_not_found(),
        ),
        client_room_user_case(UNBAN_ROOM_USER),
        CommandCase::new(
            LEAVE_ROOM,
            client_room_object(),
            client_room_positional(),
            error("Other", "Failed to leave room"),
        ),
        CommandCase::new(
            INVITE_USER,
            client_room_user_object(),
            client_room_user_positional(),
            error("Other", "Failed to invite user"),
        ),
        CommandCase::new(
            ACCEPT_INVITE,
            client_room_object(),
            client_room_positional(),
            error("Other", "Failed to accept invite"),
        ),
        CommandCase::new(
            DECLINE_INVITE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "blockSender": true
            }),
            json!(["missing-client", "!room:example.org", true]),
            error("Other", "Failed to decline invite"),
        ),
    ]
}

fn client_not_found() -> super::super::ExpectedOutcome {
    error("ClientNotFound", "Client not found")
}

fn client_room_case(command: &'static str) -> CommandCase {
    CommandCase::new(
        command,
        client_room_object(),
        client_room_positional(),
        client_not_found(),
    )
}

fn client_room_user_case(command: &'static str) -> CommandCase {
    CommandCase::new(
        command,
        client_room_user_object(),
        client_room_user_positional(),
        client_not_found(),
    )
}

fn client_room_object() -> serde_json::Value {
    json!({ "clientId": "missing-client", "roomId": "!room:example.org" })
}

fn client_room_positional() -> serde_json::Value {
    json!(["missing-client", "!room:example.org"])
}

fn client_room_user_object() -> serde_json::Value {
    json!({
        "clientId": "missing-client",
        "roomId": "!room:example.org",
        "userId": "@alice:example.org"
    })
}

fn client_room_user_positional() -> serde_json::Value {
    json!(["missing-client", "!room:example.org", "@alice:example.org"])
}
