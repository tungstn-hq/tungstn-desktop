use serde_json::{Value, json};

use super::{
    CREATE_ROOM_EMOTICON, CREATE_ROOM_EMOTICON_PACK, PUBLISH_ROOM_REPAIR_LOCATION,
    UPDATE_ROOM_EMOTICON, UPDATE_ROOM_EMOTICON_PACK, assert_invalid_arguments, assert_outcome,
    room_not_found, test_state,
};

mod nested;

const CLIENT_ID: &str = "missing-client";
const ROOM_ID: &str = "!missing:example.org";

#[tokio::test]
async fn usage_fields_preserve_every_enum_variant_and_exact_invalid_diagnostic() {
    let (state, data_dir) = test_state("room-emoticon-usage-contract");

    for variant in ["Emoji", "Sticker", "All", "Inherit"] {
        for (command, args) in usage_requests(variant) {
            assert_outcome(&state, command, args, &room_not_found()).await;
        }
    }

    const INVALID: &str = "Invalid arguments: unknown variant `emoji`, expected one of `Emoji`, `Sticker`, `All`, `Inherit`";
    for (command, args) in usage_requests("emoji") {
        assert_invalid_arguments(&state, command, args, INVALID).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

fn usage_requests(usage: &str) -> [(&'static str, Value); 4] {
    [
        (
            CREATE_ROOM_EMOTICON_PACK,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "name": "Pack",
                "usage": usage
            }),
        ),
        (
            UPDATE_ROOM_EMOTICON_PACK,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "name": "Pack",
                "usage": usage
            }),
        ),
        (
            CREATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": usage,
                "data": [],
                "mimeType": "image/png"
            }),
        ),
        (
            UPDATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": usage
            }),
        ),
    ]
}

#[tokio::test]
async fn optional_media_pairs_preserve_omission_null_and_one_sided_behavior() {
    let (state, data_dir) = test_state("room-emoticon-media-option-contract");

    for (command, bytes_field, mime_field, base) in [
        (
            CREATE_ROOM_EMOTICON_PACK,
            "avatarBytes",
            "avatarMimeType",
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "name": "Pack",
                "usage": "Emoji"
            }),
        ),
        (
            UPDATE_ROOM_EMOTICON_PACK,
            "avatarBytes",
            "avatarMimeType",
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "name": "Pack",
                "usage": "Emoji"
            }),
        ),
        (
            UPDATE_ROOM_EMOTICON,
            "data",
            "mimeType",
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
        ),
    ] {
        assert_outcome(&state, command, base.clone(), &room_not_found()).await;
        for (bytes, mime) in [
            (Value::Null, Value::Null),
            (json!([]), Value::Null),
            (Value::Null, json!("image/png")),
            (json!([0, 255]), json!("image/png")),
        ] {
            let mut args = base.clone();
            args[bytes_field] = bytes;
            args[mime_field] = mime;
            assert_outcome(&state, command, args, &room_not_found()).await;
        }
    }

    for (command, args) in [
        (
            CREATE_ROOM_EMOTICON_PACK,
            json!([CLIENT_ID, ROOM_ID, "Pack", "Emoji", [0, 255], null]),
        ),
        (
            UPDATE_ROOM_EMOTICON_PACK,
            json!([
                CLIENT_ID,
                ROOM_ID,
                "pack",
                "Pack",
                "Emoji",
                null,
                "image/png"
            ]),
        ),
        (
            UPDATE_ROOM_EMOTICON,
            json!([
                CLIENT_ID,
                ROOM_ID,
                "pack",
                "old",
                "wave",
                "Emoji",
                [0, 255],
                null
            ]),
        ),
    ] {
        assert_outcome(&state, command, args, &room_not_found()).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn byte_fields_preserve_u8_boundaries_and_sequence_diagnostics() {
    let (state, data_dir) = test_state("room-emoticon-byte-contract");

    for (command, mut args, field) in [
        (
            CREATE_ROOM_EMOTICON_PACK,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "name": "Pack",
                "usage": "Emoji"
            }),
            "avatarBytes",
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
            UPDATE_ROOM_EMOTICON_PACK,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "name": "Pack",
                "usage": "Emoji"
            }),
            "avatarBytes",
        ),
        (
            UPDATE_ROOM_EMOTICON,
            json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
            "data",
        ),
    ] {
        args[field] = json!([0, 255]);
        assert_outcome(&state, command, args.clone(), &room_not_found()).await;

        args[field] = json!([-1]);
        assert_invalid_arguments(
            &state,
            command,
            args.clone(),
            "Invalid arguments: invalid value: integer `-1`, expected u8",
        )
        .await;

        args[field] = json!([256]);
        assert_invalid_arguments(
            &state,
            command,
            args.clone(),
            "Invalid arguments: invalid value: integer `256`, expected u8",
        )
        .await;

        args[field] = json!("AP8=");
        assert_invalid_arguments(
            &state,
            command,
            args,
            "Invalid arguments: invalid type: string \"AP8=\", expected a sequence",
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn publish_mirrors_preserve_map_default_and_positional_asymmetry() {
    let (state, data_dir) = test_state("room-emoticon-mirror-default-contract");
    let base = json!({
        "clientId": CLIENT_ID,
        "roomId": ROOM_ID,
        "emojiId": "emoji-1",
        "mxcUrl": "mxc://example.org/wave"
    });

    assert_outcome(
        &state,
        PUBLISH_ROOM_REPAIR_LOCATION,
        base.clone(),
        &room_not_found(),
    )
    .await;
    assert_outcome(
        &state,
        PUBLISH_ROOM_REPAIR_LOCATION,
        json!([CLIENT_ID, ROOM_ID, "emoji-1", "mxc://example.org/wave"]),
        &room_not_found(),
    )
    .await;

    for mirrors in [json!([]), json!(["mxc://a", "mxc://a", "mxc://b"])] {
        let mut args = base.clone();
        args["mirrors"] = mirrors;
        assert_outcome(
            &state,
            PUBLISH_ROOM_REPAIR_LOCATION,
            args,
            &room_not_found(),
        )
        .await;
    }

    let mut explicit_null = base;
    explicit_null["mirrors"] = Value::Null;
    assert_invalid_arguments(
        &state,
        PUBLISH_ROOM_REPAIR_LOCATION,
        explicit_null,
        "Invalid arguments: invalid type: null, expected a sequence",
    )
    .await;

    let mut non_string = json!({
        "clientId": CLIENT_ID,
        "roomId": ROOM_ID,
        "emojiId": "emoji-1",
        "mxcUrl": "mxc://example.org/wave"
    });
    non_string["mirrors"] = json!([42]);
    assert_invalid_arguments(
        &state,
        PUBLISH_ROOM_REPAIR_LOCATION,
        non_string,
        "Invalid arguments: invalid type: integer `42`, expected a string",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
