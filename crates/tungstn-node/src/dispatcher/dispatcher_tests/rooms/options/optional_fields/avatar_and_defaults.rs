use serde_json::json;

use super::super::super::{
    DECLINE_INVITE, SET_ROOM_AVATAR, SET_ROOM_CANONICAL_ALIAS, assert_invalid_arguments, test_state,
};
use super::super::assert_decodes_to_fixture_outcome;

#[tokio::test]
async fn avatar_options_preserve_omission_null_empty_one_sided_and_positional_slots() {
    let (state, data_dir) = test_state("base-room-avatar-options");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "avatarBytes": null,
            "avatarMimeType": null
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "avatarBytes": [0, 255]
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "avatarMimeType": "image/png"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "avatarBytes": [],
            "avatarMimeType": ""
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "avatar_bytes": false,
            "avatar_mime_type": false
        }),
        json!(["missing-client", "!room:example.org", null, null]),
        json!(["missing-client", "!room:example.org", [0, 255], "image/png"]),
        json!(["missing-client", "!room:example.org", [], ""]),
    ] {
        assert_decodes_to_fixture_outcome(&state, SET_ROOM_AVATAR, args).await;
    }

    for (avatar_bytes, expected_message) in [
        (
            json!([256]),
            "Invalid arguments: invalid value: integer `256`, expected u8",
        ),
        (
            json!([-1]),
            "Invalid arguments: invalid value: integer `-1`, expected u8",
        ),
    ] {
        assert_invalid_arguments(
            &state,
            SET_ROOM_AVATAR,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "avatarBytes": avatar_bytes,
                "avatarMimeType": "image/png"
            }),
            expected_message,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn canonical_alias_option_preserves_omission_null_empty_ignore_and_positional_slot() {
    let (state, data_dir) = test_state("base-room-canonical-alias-options");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "canonicalAlias": null
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "canonicalAlias": ""
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "canonical_alias": false
        }),
        json!(["missing-client", "!room:example.org", null]),
        json!(["missing-client", "!room:example.org", ""]),
    ] {
        assert_decodes_to_fixture_outcome(&state, SET_ROOM_CANONICAL_ALIAS, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn decline_invite_bool_default_preserves_objects_and_two_or_three_positional_slots() {
    let (state, data_dir) = test_state("base-room-decline-invite-default-options");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "blockSender": false
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "blockSender": true
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "block_sender": "not a boolean"
        }),
        json!(["missing-client", "!room:example.org"]),
        json!(["missing-client", "!room:example.org", false]),
        json!(["missing-client", "!room:example.org", true]),
    ] {
        assert_decodes_to_fixture_outcome(&state, DECLINE_INVITE, args).await;
    }

    assert_invalid_arguments(
        &state,
        DECLINE_INVITE,
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "blockSender": null
        }),
        "Invalid arguments: invalid type: null, expected a boolean",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
