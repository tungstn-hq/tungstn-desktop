use serde_json::json;

use super::super::{
    BAN_ROOM_USER, DECLINE_INVITE, GET_ROOM, GET_ROOMS, KICK_ROOM_USER, MUTE_ROOM_USER,
    REDACT_EVENT, RETRY_LOCAL_MESSAGE, SEND_MESSAGE, SEND_MESSAGE_EDIT, SEND_REACTION,
    SEND_UPLOADED_ATTACHMENT, SET_MEMBER_ROLE, SET_ROOM_AVATAR, SET_ROOM_EVENT_POWER_LEVEL,
    SET_ROOM_NAME, SET_ROOM_TOPIC, SET_ROOM_USER_POWER_LEVEL, UPDATE_ROOM_POWER_LEVEL_DEFAULTS,
    UPLOAD_ATTACHMENT, UPLOAD_ATTACHMENT_FILE, test_state,
};
use super::assert_missing_and_type;

#[tokio::test]
async fn messaging_identities_preserve_camel_case_field_diagnostics() {
    let (state, data_dir) = test_state("base-room-messaging-field-diagnostics");

    for (command, missing, missing_field, wrong_type, type_diagnostic) in [
        (
            GET_ROOMS,
            json!({}),
            "clientId",
            json!({ "clientId": 7 }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            GET_ROOM,
            json!({ "clientId": "missing-client" }),
            "roomId",
            json!({ "clientId": "missing-client", "roomId": 7 }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SEND_MESSAGE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "body",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "body": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SEND_MESSAGE_EDIT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "targetEventId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "targetEventId": 7,
                "body": "edited"
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            UPLOAD_ATTACHMENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "filename": "file.txt",
                "mimeType": "text/plain"
            }),
            "dataBase64",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "filename": "file.txt",
                "mimeType": "text/plain",
                "dataBase64": [0, 255]
            }),
            "invalid type: sequence, expected a string",
        ),
        (
            SEND_UPLOADED_ATTACHMENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "attachment",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "attachment": "file",
                "replyToEventId": null
            }),
            "invalid type: string \"file\", expected struct RoomUploadedAttachment",
        ),
        (
            UPLOAD_ATTACHMENT_FILE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "path",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "path": 7,
                "filename": "file.txt",
                "mimeType": "text/plain"
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            RETRY_LOCAL_MESSAGE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "transactionId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "transactionId": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SEND_REACTION,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": "$event:example.org"
            }),
            "key",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": "$event:example.org",
                "key": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            REDACT_EVENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "eventId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
    ] {
        assert_missing_and_type(
            &state,
            command,
            missing,
            missing_field,
            wrong_type,
            type_diagnostic,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn moderation_and_settings_preserve_camel_case_field_diagnostics() {
    let (state, data_dir) = test_state("base-room-moderation-field-diagnostics");

    for (command, missing, missing_field, wrong_type, type_diagnostic) in [
        (
            SET_MEMBER_ROLE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@user:example.org"
            }),
            "role",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": 7,
                "role": "Member"
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            UPDATE_ROOM_POWER_LEVEL_DEFAULTS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "patch",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "patch": false
            }),
            "invalid type: boolean `false`, expected struct RoomPowerLevelDefaultsPatch",
        ),
        (
            SET_ROOM_EVENT_POWER_LEVEL,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "eventType",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventType": "m.room.name",
                "powerLevel": "50"
            }),
            "invalid type: string \"50\", expected i64",
        ),
        (
            SET_ROOM_USER_POWER_LEVEL,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "userId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@user:example.org",
                "powerLevel": "50"
            }),
            "invalid type: string \"50\", expected i64",
        ),
        (
            MUTE_ROOM_USER,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "userId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            KICK_ROOM_USER,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "userId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@user:example.org",
                "reason": false
            }),
            "invalid type: boolean `false`, expected a string",
        ),
        (
            BAN_ROOM_USER,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "userId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@user:example.org",
                "reason": false
            }),
            "invalid type: boolean `false`, expected a string",
        ),
        (
            DECLINE_INVITE,
            json!({ "clientId": "missing-client" }),
            "roomId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "blockSender": "false"
            }),
            "invalid type: string \"false\", expected a boolean",
        ),
        (
            SET_ROOM_NAME,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "name",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "name": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SET_ROOM_TOPIC,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "topic",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "topic": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SET_ROOM_AVATAR,
            json!({ "clientId": "missing-client" }),
            "roomId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "avatarBytes": "AA=="
            }),
            "invalid type: string \"AA==\", expected a sequence",
        ),
    ] {
        assert_missing_and_type(
            &state,
            command,
            missing,
            missing_field,
            wrong_type,
            type_diagnostic,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
