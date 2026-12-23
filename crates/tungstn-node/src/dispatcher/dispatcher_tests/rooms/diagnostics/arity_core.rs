use serde_json::json;

use super::super::{
    BAN_ROOM_USER, DECLINE_INVITE, GET_ROOM, GET_ROOMS, KICK_ROOM_USER, MUTE_ROOM_USER,
    REDACT_EVENT, RETRY_LOCAL_MESSAGE, SEND_MESSAGE, SEND_MESSAGE_EDIT, SEND_REACTION,
    SEND_UPLOADED_ATTACHMENT, SET_MEMBER_ROLE, SET_ROOM_AVATAR, SET_ROOM_EVENT_POWER_LEVEL,
    SET_ROOM_NAME, SET_ROOM_TOPIC, SET_ROOM_USER_POWER_LEVEL, UPDATE_ROOM_POWER_LEVEL_DEFAULTS,
    UPLOAD_ATTACHMENT, UPLOAD_ATTACHMENT_FILE, test_state,
};
use super::assert_arity_bounds;

#[tokio::test]
async fn messaging_identities_preserve_positional_bounds() {
    let (state, data_dir) = test_state("base-room-messaging-arity-diagnostics");

    for (command, under, concrete_name, total_fields, max) in [
        (GET_ROOMS, json!([]), "A", 1, json!(["missing-client"])),
        (
            GET_ROOM,
            json!(["missing-client"]),
            "A",
            2,
            json!(["missing-client", "!room:example.org"]),
        ),
        (
            SEND_MESSAGE,
            json!(["missing-client", "!room:example.org", "body", null]),
            "A",
            7,
            json!([
                "missing-client",
                "!room:example.org",
                "body",
                null,
                null,
                [],
                false
            ]),
        ),
        (
            SEND_MESSAGE_EDIT,
            json!(["missing-client", "!room:example.org", "$event", "body"]),
            "SendMessageEditRequest",
            7,
            json!([
                "missing-client",
                "!room:example.org",
                "$event",
                "body",
                null,
                [],
                []
            ]),
        ),
        (
            UPLOAD_ATTACHMENT,
            json!([
                "missing-client",
                "!room:example.org",
                "file.txt",
                "text/plain"
            ]),
            "A",
            7,
            json!([
                "missing-client",
                "!room:example.org",
                "file.txt",
                "text/plain",
                "AA==",
                "$root:example.org",
                false
            ]),
        ),
        (
            SEND_UPLOADED_ATTACHMENT,
            json!([
                "missing-client",
                "!room:example.org",
                {
                    "filename": "file.txt",
                    "mime_type": "text/plain",
                    "size": 1,
                    "url": null,
                    "source_json": null
                }
            ]),
            "A",
            7,
            json!([
                "missing-client",
                "!room:example.org",
                {
                    "filename": "file.txt",
                    "mime_type": "text/plain",
                    "size": 1,
                    "url": null,
                    "source_json": null
                },
                null,
                null,
                null,
                []
            ]),
        ),
        (
            UPLOAD_ATTACHMENT_FILE,
            json!([
                "missing-client",
                "!room:example.org",
                "/tmp/file",
                "file.txt"
            ]),
            "A",
            8,
            json!([
                "missing-client",
                "!room:example.org",
                "/tmp/file",
                "file.txt",
                "text/plain",
                "$root:example.org",
                false,
                "upload-id"
            ]),
        ),
        (
            RETRY_LOCAL_MESSAGE,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "txn"]),
        ),
        (
            SEND_REACTION,
            json!(["missing-client", "!room:example.org", "$event"]),
            "A",
            4,
            json!(["missing-client", "!room:example.org", "$event", "👍"]),
        ),
        (
            REDACT_EVENT,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "$event"]),
        ),
    ] {
        assert_arity_bounds(&state, command, under, concrete_name, total_fields, max).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn power_and_settings_identities_preserve_positional_bounds() {
    let (state, data_dir) = test_state("base-room-power-arity-diagnostics");

    for (command, under, concrete_name, total_fields, max) in [
        (
            SET_MEMBER_ROLE,
            json!(["missing-client", "!room:example.org", "@user:example.org"]),
            "A",
            4,
            json!([
                "missing-client",
                "!room:example.org",
                "@user:example.org",
                "Member"
            ]),
        ),
        (
            UPDATE_ROOM_POWER_LEVEL_DEFAULTS,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", {}]),
        ),
        (
            SET_ROOM_EVENT_POWER_LEVEL,
            json!(["missing-client", "!room:example.org", "m.room.name"]),
            "A",
            4,
            json!(["missing-client", "!room:example.org", "m.room.name", null]),
        ),
        (
            SET_ROOM_USER_POWER_LEVEL,
            json!(["missing-client", "!room:example.org", "@user:example.org"]),
            "A",
            4,
            json!([
                "missing-client",
                "!room:example.org",
                "@user:example.org",
                null
            ]),
        ),
        (
            MUTE_ROOM_USER,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "@user:example.org"]),
        ),
        (
            KICK_ROOM_USER,
            json!(["missing-client", "!room:example.org", "@user:example.org"]),
            "A",
            4,
            json!([
                "missing-client",
                "!room:example.org",
                "@user:example.org",
                null
            ]),
        ),
        (
            BAN_ROOM_USER,
            json!(["missing-client", "!room:example.org", "@user:example.org"]),
            "A",
            4,
            json!([
                "missing-client",
                "!room:example.org",
                "@user:example.org",
                null
            ]),
        ),
        (
            DECLINE_INVITE,
            json!(["missing-client"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", false]),
        ),
        (
            SET_ROOM_NAME,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "Room"]),
        ),
        (
            SET_ROOM_TOPIC,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "Topic"]),
        ),
        (
            SET_ROOM_AVATAR,
            json!(["missing-client", "!room:example.org", null]),
            "A",
            4,
            json!(["missing-client", "!room:example.org", null, null]),
        ),
    ] {
        assert_arity_bounds(&state, command, under, concrete_name, total_fields, max).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
