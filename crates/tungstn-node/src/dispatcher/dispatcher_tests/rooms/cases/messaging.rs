use serde_json::json;

use super::super::{
    CommandCase, DISCARD_LOCAL_MESSAGE, GET_MEDIA_UPLOAD_CONFIG, GET_ROOM,
    GET_ROOM_VERSIONS_CAPABILITY, GET_ROOMS, RETRY_LOCAL_MESSAGE, SEND_MESSAGE, SEND_MESSAGE_EDIT,
    SEND_REACTION, SEND_UPLOADED_ATTACHMENT, UPLOAD_ATTACHMENT, UPLOAD_ATTACHMENT_FILE, error,
};

pub(super) fn command_cases() -> Vec<CommandCase> {
    vec![
        CommandCase::new(
            GET_ROOMS,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            error("Other", "Client not found: missing-client"),
        ),
        CommandCase::new(
            GET_ROOM_VERSIONS_CAPABILITY,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            error("Other", "Failed to get room version support"),
        ),
        CommandCase::new(
            GET_ROOM,
            json!({ "clientId": "missing-client", "roomId": "!room:example.org" }),
            json!(["missing-client", "!room:example.org"]),
            error("RoomNotFound", "Room not found"),
        ),
        CommandCase::new(
            GET_MEDIA_UPLOAD_CONFIG,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            error("ClientNotFound", "Client not found"),
        ),
        CommandCase::new(
            SEND_MESSAGE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "body": "hello",
                "formattedBody": "<strong>hello</strong>",
                "replyToEventId": "$reply:example.org",
                "mentionedUserIds": ["@alice:example.org"]
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "hello",
                "<strong>hello</strong>",
                "$reply:example.org",
                ["@alice:example.org"]
            ]),
            error("RoomNotFound", "Room not found"),
        ),
        CommandCase::new(
            SEND_MESSAGE_EDIT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "targetEventId": "$target:example.org",
                "body": "edited",
                "formattedBody": "<em>edited</em>",
                "mentionedUserIds": ["@alice:example.org"],
                "previousMentionedUserIds": ["@bob:example.org"]
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "$target:example.org",
                "edited",
                "<em>edited</em>",
                ["@alice:example.org"],
                ["@bob:example.org"]
            ]),
            error("RoomNotFound", "Room not found"),
        ),
        CommandCase::new(
            UPLOAD_ATTACHMENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "filename": "image.png",
                "mimeType": "image/png",
                "dataBase64": "AAE="
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "image.png",
                "image/png",
                "AAE="
            ]),
            error("RoomNotFound", "Room not found"),
        ),
        CommandCase::new(
            SEND_UPLOADED_ATTACHMENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "attachment": {
                    "filename": "image.png",
                    "mime_type": "image/png",
                    "size": 2,
                    "url": "mxc://example.org/media",
                    "source_json": null
                },
                "replyToEventId": "$reply:example.org",
                "caption": "caption",
                "formattedCaption": "<strong>caption</strong>",
                "mentionedUserIds": ["@alice:example.org"]
            }),
            json!([
                "missing-client",
                "!room:example.org",
                {
                    "filename": "image.png",
                    "mime_type": "image/png",
                    "size": 2,
                    "url": "mxc://example.org/media",
                    "source_json": null
                },
                "$reply:example.org",
                "caption",
                "<strong>caption</strong>",
                ["@alice:example.org"]
            ]),
            error("RoomNotFound", "Room not found"),
        ),
        CommandCase::new(
            UPLOAD_ATTACHMENT_FILE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "path": "invalid\u{0}path",
                "filename": "image.png",
                "mimeType": "image/png"
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "invalid\u{0}path",
                "image.png",
                "image/png"
            ]),
            error("InvalidArguments", "Staged upload file is unavailable"),
        ),
        CommandCase::new(
            RETRY_LOCAL_MESSAGE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "transactionId": "txn-retry"
            }),
            json!(["missing-client", "!room:example.org", "txn-retry"]),
            error("Other", "Failed to retry message"),
        ),
        CommandCase::new(
            DISCARD_LOCAL_MESSAGE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "transactionId": "txn-discard"
            }),
            json!(["missing-client", "!room:example.org", "txn-discard"]),
            error("Other", "Failed to discard message"),
        ),
        CommandCase::new(
            SEND_REACTION,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": "$event:example.org",
                "key": "👍"
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "$event:example.org",
                "👍"
            ]),
            error("RoomNotFound", "Room not found"),
        ),
    ]
}
