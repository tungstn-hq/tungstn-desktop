use serde_json::{Value, json};

use super::super::{
    SEND_MESSAGE, SEND_MESSAGE_EDIT, SEND_UPLOADED_ATTACHMENT, assert_invalid_arguments, test_state,
};
use super::assert_decodes_to_fixture_outcome;

fn uploaded_attachment() -> Value {
    json!({
        "filename": "file.txt",
        "mime_type": "text/plain",
        "size": 4,
        "url": "mxc://example.org/plain",
        "source_json": null
    })
}

#[tokio::test]
async fn send_message_options_preserve_omission_null_empty_and_snake_ignore() {
    let (state, data_dir) = test_state("base-room-send-message-options");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "body": "hello"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "body": "hello",
            "formattedBody": null,
            "replyToEventId": null,
            "mentionedUserIds": [],
            "isEmote": false
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "body": "",
            "formattedBody": "",
            "replyToEventId": "",
            "mentionedUserIds": ["@alice:example.org"],
            "isEmote": true
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "body": "hello",
            "formatted_body": false,
            "reply_to_event_id": false,
            "mentioned_user_ids": false,
            "is_emote": "not-a-bool"
        }),
    ] {
        assert_decodes_to_fixture_outcome(&state, SEND_MESSAGE, args).await;
    }

    assert_invalid_arguments(
        &state,
        SEND_MESSAGE,
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "body": "hello",
            "mentionedUserIds": null
        }),
        "Invalid arguments: invalid type: null, expected a sequence",
    )
    .await;
    assert_invalid_arguments(
        &state,
        SEND_MESSAGE,
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "body": "hello",
            "isEmote": null
        }),
        "Invalid arguments: invalid type: null, expected a boolean",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn send_message_positional_shape_accepts_five_to_seven_slots() {
    let (state, data_dir) = test_state("base-room-send-message-positional-options");

    for args in [
        json!(["missing-client", "!room:example.org", "hello", null, null]),
        json!([
            "missing-client",
            "!room:example.org",
            "hello",
            "",
            "",
            ["@alice:example.org"]
        ]),
        json!([
            "missing-client",
            "!room:example.org",
            "hello",
            "",
            "",
            ["@alice:example.org"],
            true
        ]),
    ] {
        assert_decodes_to_fixture_outcome(&state, SEND_MESSAGE, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn named_message_edit_defaults_preserve_objects_and_five_to_seven_positional_slots() {
    let (state, data_dir) = test_state("base-room-message-edit-options");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "targetEventId": "$event:example.org",
            "body": "edited"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "targetEventId": "$event:example.org",
            "body": "edited",
            "formattedBody": null,
            "mentionedUserIds": [],
            "previousMentionedUserIds": []
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "targetEventId": "$event:example.org",
            "body": "",
            "formattedBody": "",
            "mentionedUserIds": ["@alice:example.org"],
            "previousMentionedUserIds": ["@bob:example.org"]
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "targetEventId": "$event:example.org",
            "body": "edited",
            "formatted_body": false,
            "mentioned_user_ids": false,
            "previous_mentioned_user_ids": false
        }),
        json!([
            "missing-client",
            "!room:example.org",
            "$event:example.org",
            "edited",
            null
        ]),
        json!([
            "missing-client",
            "!room:example.org",
            "$event:example.org",
            "edited",
            null,
            []
        ]),
        json!([
            "missing-client",
            "!room:example.org",
            "$event:example.org",
            "edited",
            "",
            ["@alice:example.org"],
            ["@bob:example.org"]
        ]),
    ] {
        assert_decodes_to_fixture_outcome(&state, SEND_MESSAGE_EDIT, args).await;
    }

    assert_invalid_arguments(
        &state,
        SEND_MESSAGE_EDIT,
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "targetEventId": "$event:example.org",
            "body": "edited",
            "previousMentionedUserIds": null
        }),
        "Invalid arguments: invalid type: null, expected a sequence",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn uploaded_attachment_defaults_preserve_objects_and_four_to_seven_positional_slots() {
    let (state, data_dir) = test_state("base-room-uploaded-attachment-options");
    let attachment = uploaded_attachment();

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "attachment": attachment
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "attachment": attachment,
            "replyToEventId": null,
            "caption": null,
            "formattedCaption": null,
            "mentionedUserIds": []
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "attachment": attachment,
            "replyToEventId": "",
            "caption": "",
            "formattedCaption": "",
            "mentionedUserIds": ["@alice:example.org"]
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "attachment": attachment,
            "reply_to_event_id": false,
            "formatted_caption": false,
            "mentioned_user_ids": false
        }),
        json!(["missing-client", "!room:example.org", attachment, null]),
        json!([
            "missing-client",
            "!room:example.org",
            attachment,
            null,
            null
        ]),
        json!([
            "missing-client",
            "!room:example.org",
            attachment,
            null,
            null,
            null
        ]),
        json!([
            "missing-client",
            "!room:example.org",
            attachment,
            "",
            "",
            "",
            ["@alice:example.org"]
        ]),
    ] {
        assert_decodes_to_fixture_outcome(&state, SEND_UPLOADED_ATTACHMENT, args).await;
    }

    assert_invalid_arguments(
        &state,
        SEND_UPLOADED_ATTACHMENT,
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "attachment": uploaded_attachment(),
            "mentionedUserIds": null
        }),
        "Invalid arguments: invalid type: null, expected a sequence",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
