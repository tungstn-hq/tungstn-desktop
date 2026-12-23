use serde_json::json;

use super::super::super::{
    BAN_KNOCK_REQUEST, DECLINE_KNOCK_REQUEST, GET_MY_PROFILE, JOIN_ROOM_BY_ADDRESS,
    KNOCK_ROOM_BY_ADDRESS, PREVIEW_ROOM_BY_ADDRESS, test_state,
};
use super::super::assert_decodes_to_fixture_outcome;

#[tokio::test]
async fn optional_client_ids_preserve_omission_null_empty_ignore_and_positional_slot() {
    let (state, data_dir) = test_state("base-room-optional-client-options");

    for command in [JOIN_ROOM_BY_ADDRESS, PREVIEW_ROOM_BY_ADDRESS] {
        for args in [
            json!({ "address": "#room:example.org" }),
            json!({ "clientId": null, "address": "#room:example.org" }),
            json!({ "clientId": "", "address": "#room:example.org" }),
            json!({ "client_id": false, "address": "#room:example.org" }),
            json!([null, "#room:example.org"]),
            json!(["", "#room:example.org"]),
        ] {
            assert_decodes_to_fixture_outcome(&state, command, args).await;
        }
    }

    for args in [
        json!({ "address": "#room:example.org", "operationId": null }),
        json!({ "address": "#room:example.org", "operationId": "" }),
        json!({ "address": "#room:example.org", "operationId": "op-123" }),
        json!({ "clientId": "missing-client", "address": "#room:example.org", "operationId": "op-123" }),
        json!([null, "#room:example.org", null]),
        json!(["missing-client", "#room:example.org", "op-123"]),
    ] {
        assert_decodes_to_fixture_outcome(&state, JOIN_ROOM_BY_ADDRESS, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn knock_client_and_reason_options_preserve_map_forms_and_positional_slots() {
    let (state, data_dir) = test_state("base-room-knock-options");

    for args in [
        json!({ "address": "#room:example.org" }),
        json!({
            "clientId": null,
            "address": "#room:example.org",
            "reason": null
        }),
        json!({
            "clientId": "",
            "address": "#room:example.org",
            "reason": ""
        }),
        json!({
            "client_id": false,
            "address": "#room:example.org"
        }),
        json!([null, "#room:example.org", null]),
        json!(["", "#room:example.org", ""]),
    ] {
        assert_decodes_to_fixture_outcome(&state, KNOCK_ROOM_BY_ADDRESS, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn knock_moderation_reasons_preserve_omission_null_empty_and_positional_slots() {
    let (state, data_dir) = test_state("base-room-knock-reason-options");

    for command in [DECLINE_KNOCK_REQUEST, BAN_KNOCK_REQUEST] {
        for args in [
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org"
            }),
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "reason": null
            }),
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "reason": ""
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "@alice:example.org",
                null
            ]),
            json!([
                "missing-client",
                "!room:example.org",
                "@alice:example.org",
                ""
            ]),
        ] {
            assert_decodes_to_fixture_outcome(&state, command, args).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn profile_client_option_preserves_object_forms_and_required_positional_slot() {
    let (state, data_dir) = test_state("base-room-profile-client-options");

    for args in [
        json!({}),
        json!({ "clientId": null }),
        json!({ "clientId": "" }),
        json!({ "client_id": false }),
        json!([null]),
        json!([""]),
    ] {
        assert_decodes_to_fixture_outcome(&state, GET_MY_PROFILE, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
