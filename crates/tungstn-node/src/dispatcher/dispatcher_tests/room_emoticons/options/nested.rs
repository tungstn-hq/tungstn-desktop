use serde_json::{Value, json};

use super::super::{
    UPSERT_ROOM_EMOTICON_METADATA, UPSERT_ROOM_EMOTICON_REPAIR, assert_invalid_arguments,
    assert_outcome, room_not_found, test_state,
};
use crate::dispatcher::dispatcher_tests::room_emoticons::cases::{metadata, repair};

const CLIENT_ID: &str = "missing-client";
const ROOM_ID: &str = "!missing:example.org";

fn metadata_args(value: Value) -> Value {
    json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "metadata": value })
}

fn repair_args(value: Value) -> Value {
    json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID, "repair": value })
}

#[tokio::test]
async fn nested_core_dtos_preserve_snake_case_and_positional_layouts() {
    let (state, data_dir) = test_state("room-emoticon-nested-layout-contract");

    assert_outcome(
        &state,
        UPSERT_ROOM_EMOTICON_METADATA,
        metadata_args(json!([
            "emoji-1",
            [ROOM_ID, "pack", "wave"],
            "wave",
            "base64:hash",
            "image/png",
            64,
            null,
            false
        ])),
        &room_not_found(),
    )
    .await;
    assert_outcome(
        &state,
        UPSERT_ROOM_EMOTICON_REPAIR,
        repair_args(json!([
            "emoji-1",
            "base64:hash",
            "mxc://example.org/wave",
            ["mxc://mirror.example.org/wave"],
            "@alice:example.org",
            10,
            null
        ])),
        &room_not_found(),
    )
    .await;

    for (command, args, message) in [
        (
            UPSERT_ROOM_EMOTICON_METADATA,
            metadata_args(json!({
                "emojiId": "emoji-1",
                "pack_ref": {
                    "room_id": ROOM_ID,
                    "pack_state_key": "pack",
                    "image_key": "wave"
                },
                "shortcode": "wave",
                "sha256": "base64:hash",
                "mime": "image/png",
                "deleted": false
            })),
            "Invalid arguments: missing field `emoji_id`",
        ),
        (
            UPSERT_ROOM_EMOTICON_METADATA,
            metadata_args(json!({
                "emoji_id": "emoji-1",
                "packRef": {
                    "room_id": ROOM_ID,
                    "pack_state_key": "pack",
                    "image_key": "wave"
                },
                "shortcode": "wave",
                "sha256": "base64:hash",
                "mime": "image/png",
                "deleted": false
            })),
            "Invalid arguments: missing field `pack_ref`",
        ),
        (
            UPSERT_ROOM_EMOTICON_METADATA,
            metadata_args(json!({
                "emoji_id": "emoji-1",
                "pack_ref": {
                    "roomId": ROOM_ID,
                    "pack_state_key": "pack",
                    "image_key": "wave"
                },
                "shortcode": "wave",
                "sha256": "base64:hash",
                "mime": "image/png",
                "deleted": false
            })),
            "Invalid arguments: missing field `room_id`",
        ),
        (
            UPSERT_ROOM_EMOTICON_REPAIR,
            repair_args(json!({
                "emoji_id": "emoji-1",
                "sha256": "base64:hash",
                "mxcUrl": "mxc://example.org/wave",
                "mirrors": [],
                "uploaded_by": "@alice:example.org",
                "uploaded_at": 10
            })),
            "Invalid arguments: missing field `mxc_url`",
        ),
        (
            UPSERT_ROOM_EMOTICON_REPAIR,
            repair_args(json!({
                "emoji_id": "emoji-1",
                "sha256": "base64:hash",
                "mxc_url": "mxc://example.org/wave",
                "mirrors": [],
                "uploaded_by": "@alice:example.org",
                "uploadedAt": 10
            })),
            "Invalid arguments: missing field `uploaded_at`",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, message).await;
    }

    let mut repair_with_lookalike = repair();
    repair_with_lookalike
        .as_object_mut()
        .expect("repair should be an object")
        .remove("verified_at");
    repair_with_lookalike["verifiedAt"] = json!("ignored lookalike");
    assert_outcome(
        &state,
        UPSERT_ROOM_EMOTICON_REPAIR,
        repair_args(repair_with_lookalike),
        &room_not_found(),
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn nested_unknown_fields_and_collection_shapes_remain_accepted() {
    let (state, data_dir) = test_state("room-emoticon-nested-collection-contract");

    let mut metadata_with_unknown = metadata();
    metadata_with_unknown["unknown_field"] = json!(true);
    metadata_with_unknown["pack_ref"]["unknown_field"] = json!(true);
    assert_outcome(
        &state,
        UPSERT_ROOM_EMOTICON_METADATA,
        metadata_args(metadata_with_unknown),
        &room_not_found(),
    )
    .await;

    for mirrors in [json!([]), json!(["mxc://a", "mxc://a", "mxc://b"])] {
        let mut value = repair();
        value["mirrors"] = mirrors;
        value["unknown_field"] = json!(true);
        assert_outcome(
            &state,
            UPSERT_ROOM_EMOTICON_REPAIR,
            repair_args(value),
            &room_not_found(),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn metadata_dimensions_preserve_optional_u32_boundaries() {
    let (state, data_dir) = test_state("room-emoticon-metadata-integer-contract");

    let mut omitted = metadata();
    let object = omitted
        .as_object_mut()
        .expect("metadata should be an object");
    object.remove("width");
    object.remove("height");
    assert_outcome(
        &state,
        UPSERT_ROOM_EMOTICON_METADATA,
        metadata_args(omitted),
        &room_not_found(),
    )
    .await;

    for (width, height) in [
        (Value::Null, Value::Null),
        (json!(0), json!(u32::MAX)),
        (json!(u32::MAX), json!(0)),
    ] {
        let mut value = metadata();
        value["width"] = width;
        value["height"] = height;
        assert_outcome(
            &state,
            UPSERT_ROOM_EMOTICON_METADATA,
            metadata_args(value),
            &room_not_found(),
        )
        .await;
    }

    for (invalid, message) in [
        (
            json!(-1),
            "Invalid arguments: invalid value: integer `-1`, expected u32",
        ),
        (
            json!(4_294_967_296_u64),
            "Invalid arguments: invalid value: integer `4294967296`, expected u32",
        ),
    ] {
        let mut value = metadata();
        value["width"] = invalid;
        assert_invalid_arguments(
            &state,
            UPSERT_ROOM_EMOTICON_METADATA,
            metadata_args(value),
            message,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn repair_timestamps_preserve_i64_boundaries_and_optional_forms() {
    let (state, data_dir) = test_state("room-emoticon-repair-integer-contract");

    for (uploaded_at, verified_at) in [
        (Value::from(i64::MIN), Value::Null),
        (Value::from(i64::MAX), Value::from(i64::MIN)),
        (json!(0), Value::from(i64::MAX)),
    ] {
        let mut value = repair();
        value["uploaded_at"] = uploaded_at;
        value["verified_at"] = verified_at;
        assert_outcome(
            &state,
            UPSERT_ROOM_EMOTICON_REPAIR,
            repair_args(value),
            &room_not_found(),
        )
        .await;
    }

    let mut omitted = repair();
    omitted
        .as_object_mut()
        .expect("repair should be an object")
        .remove("verified_at");
    assert_outcome(
        &state,
        UPSERT_ROOM_EMOTICON_REPAIR,
        repair_args(omitted),
        &room_not_found(),
    )
    .await;

    let mut overflow = repair();
    overflow["uploaded_at"] = Value::from(9_223_372_036_854_775_808_u64);
    assert_invalid_arguments(
        &state,
        UPSERT_ROOM_EMOTICON_REPAIR,
        repair_args(overflow),
        "Invalid arguments: invalid value: integer `9223372036854775808`, expected i64",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
