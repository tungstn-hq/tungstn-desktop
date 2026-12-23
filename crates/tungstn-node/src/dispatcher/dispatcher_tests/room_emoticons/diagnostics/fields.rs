use serde_json::json;

use super::super::{
    CREATE_ROOM_EMOTICON, CREATE_ROOM_EMOTICON_PACK, DELETE_ROOM_EMOTICON,
    DELETE_ROOM_EMOTICON_METADATA, GET_ROOM_EMOTICON_STATE, PUBLISH_ROOM_REPAIR_LOCATION,
    RELINK_ROOM_EMOTICON_METADATA, UPDATE_ROOM_EMOTICON, UPDATE_ROOM_EMOTICON_PACK,
    UPSERT_ROOM_EMOTICON_METADATA, UPSERT_ROOM_EMOTICON_REPAIR, assert_invalid_arguments,
    test_state,
};
use crate::dispatcher::dispatcher_tests::room_emoticons::cases::{metadata, repair};

const CLIENT_ID: &str = "missing-client";
const ROOM_ID: &str = "!missing:example.org";

#[tokio::test]
async fn required_outer_fields_preserve_exact_missing_diagnostics() {
    let (state, data_dir) = test_state("room-emoticon-missing-field-contract");

    for (command, args, field) in [
        (
            GET_ROOM_EMOTICON_STATE,
            json!({ "clientId": CLIENT_ID }),
            "roomId",
        ),
        (
            CREATE_ROOM_EMOTICON_PACK,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "usage": "Emoji"
            }),
            "name",
        ),
        (
            CREATE_ROOM_EMOTICON_PACK,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "name": "Pack"
            }),
            "usage",
        ),
        (
            DELETE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "shortcode": "wave"
            }),
            "stateKey",
        ),
        (
            DELETE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack"
            }),
            "shortcode",
        ),
        (
            CREATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "mimeType": "image/png"
            }),
            "data",
        ),
        (
            CREATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": []
            }),
            "mimeType",
        ),
        (
            UPDATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
            "previousShortcode",
        ),
        (
            UPSERT_ROOM_EMOTICON_METADATA,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            "metadata",
        ),
        (
            DELETE_ROOM_EMOTICON_METADATA,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            "emojiId",
        ),
        (
            UPSERT_ROOM_EMOTICON_REPAIR,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            "repair",
        ),
        (
            PUBLISH_ROOM_REPAIR_LOCATION,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emojiId": "emoji-1"
            }),
            "mxcUrl",
        ),
        (
            RELINK_ROOM_EMOTICON_METADATA,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emojiId": "emoji-1"
            }),
            "newImageKey",
        ),
    ] {
        assert_invalid_arguments(
            &state,
            command,
            args,
            &format!("Invalid arguments: missing field `{field}`"),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn renamed_outer_fields_reject_snake_case_lookalikes() {
    let (state, data_dir) = test_state("room-emoticon-outer-snake-contract");

    for (command, args, field) in [
        (
            GET_ROOM_EMOTICON_STATE,
            json!({ "clientId": CLIENT_ID, "room_id": ROOM_ID }),
            "roomId",
        ),
        (
            UPDATE_ROOM_EMOTICON_PACK,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "state_key": "pack",
                "name": "Pack",
                "usage": "Emoji"
            }),
            "stateKey",
        ),
        (
            UPDATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "previous_shortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
            "previousShortcode",
        ),
        (
            CREATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": [],
                "mime_type": "image/png"
            }),
            "mimeType",
        ),
        (
            DELETE_ROOM_EMOTICON_METADATA,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emoji_id": "emoji-1"
            }),
            "emojiId",
        ),
        (
            PUBLISH_ROOM_REPAIR_LOCATION,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emojiId": "emoji-1",
                "mxc_url": "mxc://example.org/wave"
            }),
            "mxcUrl",
        ),
        (
            RELINK_ROOM_EMOTICON_METADATA,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emojiId": "emoji-1",
                "new_image_key": "wave-2"
            }),
            "newImageKey",
        ),
    ] {
        assert_invalid_arguments(
            &state,
            command,
            args,
            &format!("Invalid arguments: missing field `{field}`"),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn required_outer_fields_preserve_string_boolean_and_sequence_diagnostics() {
    let (state, data_dir) = test_state("room-emoticon-outer-type-contract");

    for (command, args, message) in [
        (
            GET_ROOM_EMOTICON_STATE,
            json!({ "clientId": 42, "roomId": ROOM_ID }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            CREATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": 42,
                "mimeType": "image/png"
            }),
            "Invalid arguments: invalid type: integer `42`, expected a sequence",
        ),
        (
            UPSERT_ROOM_EMOTICON_METADATA,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "metadata": false }),
            "Invalid arguments: invalid type: boolean `false`, expected struct TungstnEmojiMeta",
        ),
        (
            UPSERT_ROOM_EMOTICON_REPAIR,
            json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "repair": [] }),
            "Invalid arguments: invalid length 0, expected struct TungstnEmojiRepair with 7 elements",
        ),
        (
            PUBLISH_ROOM_REPAIR_LOCATION,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emojiId": "emoji-1",
                "mxcUrl": "mxc://example.org/wave",
                "mirrors": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a sequence",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, message).await;
    }

    let mut metadata_with_bad_deleted = metadata();
    metadata_with_bad_deleted["deleted"] = json!(1);
    assert_invalid_arguments(
        &state,
        UPSERT_ROOM_EMOTICON_METADATA,
        json!({
            "clientId": CLIENT_ID,
            "roomId": ROOM_ID,
            "metadata": metadata_with_bad_deleted
        }),
        "Invalid arguments: invalid type: integer `1`, expected a boolean",
    )
    .await;

    let mut repair_with_bad_mirror = repair();
    repair_with_bad_mirror["mirrors"] = json!([42]);
    assert_invalid_arguments(
        &state,
        UPSERT_ROOM_EMOTICON_REPAIR,
        json!({
            "clientId": CLIENT_ID,
            "roomId": ROOM_ID,
            "repair": repair_with_bad_mirror
        }),
        "Invalid arguments: invalid type: integer `42`, expected a string",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
