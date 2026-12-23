use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::{
    commands::search::routing::HYDRATE_SEARCH_RESULTS, dispatcher::dispatch, state::AppState,
};

async fn assert_invalid_arguments(
    state: &std::sync::Arc<AppState>,
    args: Value,
    expected_message: &str,
) {
    let error = dispatch(state, HYDRATE_SEARCH_RESULTS, args)
        .await
        .expect_err("invalid hydration arguments should fail before the handler");
    assert!(matches!(error.kind, ErrorKind::InvalidArguments));
    assert_eq!(error.message, expected_message);
}

async fn assert_room_not_found(state: &std::sync::Arc<AppState>, args: Value) {
    let error = dispatch(state, HYDRATE_SEARCH_RESULTS, args)
        .await
        .expect_err("valid hydration arguments should reach room resolution");
    assert!(matches!(error.kind, ErrorKind::RoomNotFound));
    assert_eq!(error.message, "Room not found");
}

#[tokio::test]
async fn command_preserves_object_positional_unknown_and_empty_sequence_handling() {
    let (state, data_dir) = test_state("search-hydration-command-contract");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventIds": ["$event:example.org"]
        }),
        json!([
            "missing-client",
            "!room:example.org",
            ["$event:example.org"]
        ]),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventIds": ["$event:example.org"],
            "unknownField": true
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventIds": []
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "eventIds": ["not-an-event-id"]
        }),
    ] {
        assert_room_not_found(&state, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn command_preserves_exact_request_diagnostics() {
    let (state, data_dir) = test_state("search-hydration-diagnostic-contract");

    for (args, expected_message) in [
        (
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            json!(true),
            "Invalid arguments: invalid type: boolean `true`, expected struct A",
        ),
        (
            json!({ "clientId": "missing-client", "roomId": "!room:example.org" }),
            "Invalid arguments: missing field `eventIds`",
        ),
        (
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventIds": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a sequence",
        ),
        (
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventIds": [42]
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "event_ids": false
            }),
            "Invalid arguments: missing field `eventIds`",
        ),
        (
            json!(["missing-client", "!room:example.org"]),
            "Invalid arguments: invalid length 2, expected struct A with 3 elements",
        ),
        (
            json!([
                "missing-client",
                "!room:example.org",
                ["$event:example.org"],
                false
            ]),
            "Invalid arguments: invalid length 4, expected fewer elements in array",
        ),
    ] {
        assert_invalid_arguments(&state, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
