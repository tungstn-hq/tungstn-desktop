use serde_json::{Value, json};

use super::{
    CANCEL_RESET_IDENTITY, CHANGE_RECOVERY_KEY, CONTINUE_RESET_IDENTITY_OAUTH,
    CONTINUE_RESET_IDENTITY_WITH_PASSWORD, DIAGNOSE_UNABLE_TO_DECRYPT, ENABLE_RECOVERY,
    RECOVER_WITH_RECOVERY_KEY, RESET_IDENTITY, RESTORE_ROOM_KEYS_FROM_BACKUP,
    assert_invalid_arguments, test_state,
};

#[tokio::test]
async fn anonymous_requests_preserve_top_level_scalar_diagnostics() {
    let (state, data_dir) = test_state("verification-identity-recovery-scalar-diagnostics");

    for command in [
        RESET_IDENTITY,
        ENABLE_RECOVERY,
        CHANGE_RECOVERY_KEY,
        CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
        CONTINUE_RESET_IDENTITY_OAUTH,
        CANCEL_RESET_IDENTITY,
        RECOVER_WITH_RECOVERY_KEY,
        RESTORE_ROOM_KEYS_FROM_BACKUP,
        DIAGNOSE_UNABLE_TO_DECRYPT,
    ] {
        for (args, expected_message) in [
            (
                Value::Null,
                "Invalid arguments: invalid type: null, expected struct A",
            ),
            (
                json!("invalid"),
                "Invalid arguments: invalid type: string \"invalid\", expected struct A",
            ),
        ] {
            assert_invalid_arguments(&state, command, args, expected_message).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn request_shapes_preserve_positional_arity_diagnostics() {
    let (state, data_dir) = test_state("verification-identity-recovery-arity-diagnostics");

    for (command, args, expected_message) in [
        (
            RESET_IDENTITY,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            RESET_IDENTITY,
            json!(["missing-client", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
        (
            CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
            json!(["missing-client", "secret"]),
            "Invalid arguments: invalid length 2, expected struct A with 3 elements",
        ),
        (
            CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
            json!(["missing-client", "secret", null, "extra"]),
            "Invalid arguments: invalid length 4, expected fewer elements in array",
        ),
        (
            CONTINUE_RESET_IDENTITY_OAUTH,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            CONTINUE_RESET_IDENTITY_OAUTH,
            json!(["missing-client", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
        (
            CANCEL_RESET_IDENTITY,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            CANCEL_RESET_IDENTITY,
            json!(["missing-client", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
        (
            RECOVER_WITH_RECOVERY_KEY,
            json!(["missing-client"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
        (
            RECOVER_WITH_RECOVERY_KEY,
            json!(["missing-client", "recovery", "extra"]),
            "Invalid arguments: invalid length 3, expected fewer elements in array",
        ),
        (
            RESTORE_ROOM_KEYS_FROM_BACKUP,
            json!(["missing-client"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
        (
            RESTORE_ROOM_KEYS_FROM_BACKUP,
            json!(["missing-client", "!room:example.org", "extra"]),
            "Invalid arguments: invalid length 3, expected fewer elements in array",
        ),
        (
            DIAGNOSE_UNABLE_TO_DECRYPT,
            json!(["missing-client", "!room:example.org"]),
            "Invalid arguments: invalid length 2, expected struct A with 3 elements",
        ),
        (
            DIAGNOSE_UNABLE_TO_DECRYPT,
            json!(["missing-client", "!room:example.org", "$event", "extra"]),
            "Invalid arguments: invalid length 4, expected fewer elements in array",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn request_shapes_preserve_camel_case_missing_field_diagnostics() {
    let (state, data_dir) = test_state("verification-identity-recovery-field-diagnostics");

    for (command, args, expected_message) in [
        (
            RESET_IDENTITY,
            json!({ "client_id": "missing-client" }),
            "Invalid arguments: missing field `clientId`",
        ),
        (
            CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `password`",
        ),
        (
            CONTINUE_RESET_IDENTITY_OAUTH,
            json!({ "client_id": "missing-client" }),
            "Invalid arguments: missing field `clientId`",
        ),
        (
            CANCEL_RESET_IDENTITY,
            json!({ "client_id": "missing-client" }),
            "Invalid arguments: missing field `clientId`",
        ),
        (
            RECOVER_WITH_RECOVERY_KEY,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `recoveryKey`",
        ),
        (
            RESTORE_ROOM_KEYS_FROM_BACKUP,
            json!({ "clientId": "missing-client", "room_id": "!room:example.org" }),
            "Invalid arguments: missing field `roomId`",
        ),
        (
            DIAGNOSE_UNABLE_TO_DECRYPT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "event_id": "$event"
            }),
            "Invalid arguments: missing field `eventId`",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn request_shapes_preserve_string_and_optional_field_diagnostics() {
    let (state, data_dir) = test_state("verification-identity-recovery-type-diagnostics");

    for (command, args, expected_message) in [
        (
            RESET_IDENTITY,
            json!({ "clientId": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
            json!({ "clientId": "missing-client", "password": false }),
            "Invalid arguments: invalid type: boolean `false`, expected a string",
        ),
        (
            CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
            json!({
                "clientId": "missing-client",
                "password": "secret",
                "uiaaSession": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            CANCEL_RESET_IDENTITY,
            json!({ "clientId": true }),
            "Invalid arguments: invalid type: boolean `true`, expected a string",
        ),
        (
            RECOVER_WITH_RECOVERY_KEY,
            json!({ "clientId": "missing-client", "recoveryKey": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            RESTORE_ROOM_KEYS_FROM_BACKUP,
            json!({ "clientId": "missing-client", "roomId": false }),
            "Invalid arguments: invalid type: boolean `false`, expected a string",
        ),
        (
            DIAGNOSE_UNABLE_TO_DECRYPT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
