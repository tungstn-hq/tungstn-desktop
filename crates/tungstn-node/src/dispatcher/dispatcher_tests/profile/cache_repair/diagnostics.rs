use serde_json::{Value, json};

use super::{
    EAGERLY_CACHE_ROOM_EMOJI, RUN_EMOJI_REPAIR_WORKER, assert_invalid_arguments, test_state,
};

#[tokio::test]
async fn eager_request_preserves_anonymous_struct_and_positional_arity_diagnostics() {
    let (state, data_dir) = test_state("eager-emoji-cache-request-contract");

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
            json!(42),
            "Invalid arguments: invalid type: integer `42`, expected struct A",
        ),
        (
            json!("ignored"),
            "Invalid arguments: invalid type: string \"ignored\", expected struct A",
        ),
        (
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 2 elements",
        ),
        (
            json!(["missing-client"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
        (
            json!(["missing-client", "!room:example.org", "extra"]),
            "Invalid arguments: invalid length 3, expected fewer elements in array",
        ),
    ] {
        assert_invalid_arguments(&state, EAGERLY_CACHE_ROOM_EMOJI, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn eager_request_preserves_camel_case_and_string_field_diagnostics() {
    let (state, data_dir) = test_state("eager-emoji-cache-field-contract");

    for (args, expected_message) in [
        (
            json!({
                "client_id": "missing-client",
                "roomId": "!room:example.org"
            }),
            "Invalid arguments: missing field `clientId`",
        ),
        (
            json!({
                "clientId": "missing-client",
                "room_id": "!room:example.org"
            }),
            "Invalid arguments: missing field `roomId`",
        ),
        (
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `roomId`",
        ),
        (
            json!({
                "clientId": 42,
                "roomId": "!room:example.org"
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            json!({
                "clientId": "missing-client",
                "roomId": false
            }),
            "Invalid arguments: invalid type: boolean `false`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, EAGERLY_CACHE_ROOM_EMOJI, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn repair_request_preserves_anonymous_struct_scalar_and_field_diagnostics() {
    let (state, data_dir) = test_state("emoji-repair-request-contract");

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
            json!(42),
            "Invalid arguments: invalid type: integer `42`, expected struct A",
        ),
        (
            json!("ignored"),
            "Invalid arguments: invalid type: string \"ignored\", expected struct A",
        ),
        (
            json!({ "clientId": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            json!([42]),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            json!([null, null]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
    ] {
        assert_invalid_arguments(&state, RUN_EMOJI_REPAIR_WORKER, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
