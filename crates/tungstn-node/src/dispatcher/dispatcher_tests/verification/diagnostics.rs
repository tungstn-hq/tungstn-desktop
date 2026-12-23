use serde_json::{Value, json};

use super::{
    ACCEPT_VERIFICATION, CLEANUP_ALL_OTHER_SESSIONS, DELETE_DEVICE, GET_SECURITY_STATE,
    REQUEST_DEVICE_VERIFICATION, assert_invalid_arguments, test_state,
};

#[tokio::test]
async fn anonymous_requests_preserve_top_level_scalar_diagnostics() {
    let (state, data_dir) = test_state("verification-scalar-diagnostics");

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
            json!("invalid"),
            "Invalid arguments: invalid type: string \"invalid\", expected struct A",
        ),
    ] {
        assert_invalid_arguments(&state, GET_SECURITY_STATE, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn request_shapes_preserve_positional_arity_diagnostics() {
    let (state, data_dir) = test_state("verification-arity-diagnostics");

    for (command, args, expected_message) in [
        (
            GET_SECURITY_STATE,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            GET_SECURITY_STATE,
            json!(["missing-client", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
        (
            REQUEST_DEVICE_VERIFICATION,
            json!(["missing-client"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
        (
            REQUEST_DEVICE_VERIFICATION,
            json!(["missing-client", "DEVICE", "extra"]),
            "Invalid arguments: invalid length 3, expected fewer elements in array",
        ),
        (
            ACCEPT_VERIFICATION,
            json!(["missing-client"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
        (
            DELETE_DEVICE,
            json!(["missing-client", "DEVICE"]),
            "Invalid arguments: invalid length 2, expected struct A with 3 elements",
        ),
        (
            DELETE_DEVICE,
            json!(["missing-client", "DEVICE", null, "extra"]),
            "Invalid arguments: invalid length 4, expected fewer elements in array",
        ),
        (
            CLEANUP_ALL_OTHER_SESSIONS,
            json!(["missing-client"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn request_shapes_preserve_camel_case_missing_field_diagnostics() {
    let (state, data_dir) = test_state("verification-field-diagnostics");

    for (command, args, expected_message) in [
        (
            GET_SECURITY_STATE,
            json!({ "client_id": "missing-client" }),
            "Invalid arguments: missing field `clientId`",
        ),
        (
            REQUEST_DEVICE_VERIFICATION,
            json!({ "clientId": "missing-client", "device_id": "DEVICE" }),
            "Invalid arguments: missing field `deviceId`",
        ),
        (
            ACCEPT_VERIFICATION,
            json!({ "clientId": "missing-client", "flow_id": "flow" }),
            "Invalid arguments: missing field `flow`",
        ),
        (
            DELETE_DEVICE,
            json!({ "clientId": "missing-client", "device_id": "DEVICE" }),
            "Invalid arguments: missing field `deviceId`",
        ),
        (
            CLEANUP_ALL_OTHER_SESSIONS,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `password`",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn request_shapes_preserve_string_field_diagnostics() {
    let (state, data_dir) = test_state("verification-type-diagnostics");

    for (command, args, expected_message) in [
        (
            GET_SECURITY_STATE,
            json!({ "clientId": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            REQUEST_DEVICE_VERIFICATION,
            json!({ "clientId": "missing-client", "deviceId": false }),
            "Invalid arguments: invalid type: boolean `false`, expected a string",
        ),
        (
            ACCEPT_VERIFICATION,
            json!({ "clientId": "missing-client", "flow": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected struct VerificationFlowRef",
        ),
        (
            DELETE_DEVICE,
            json!({ "clientId": "missing-client", "deviceId": "DEVICE", "password": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            CLEANUP_ALL_OTHER_SESSIONS,
            json!({ "clientId": "missing-client", "password": false }),
            "Invalid arguments: invalid type: boolean `false`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
