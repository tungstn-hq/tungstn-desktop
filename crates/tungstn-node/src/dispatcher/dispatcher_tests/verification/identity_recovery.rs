use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::{
    CANCEL_RESET_IDENTITY, CHANGE_RECOVERY_KEY, CONTINUE_RESET_IDENTITY_OAUTH,
    CONTINUE_RESET_IDENTITY_WITH_PASSWORD, DIAGNOSE_UNABLE_TO_DECRYPT, ENABLE_RECOVERY,
    RECOVER_WITH_RECOVERY_KEY, RESET_IDENTITY, RESTORE_ROOM_KEYS_FROM_BACKUP,
    assert_invalid_arguments, serialized_error, test_state,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod diagnostics;
mod serialization;
mod utd_serialization;

fn with_unknown_field(args: &Value) -> Value {
    let mut object: Map<String, Value> = args
        .as_object()
        .expect("fixture should be an object")
        .clone();
    object.insert("unknownField".to_owned(), json!(true));
    Value::Object(object)
}

fn expected_error(message: &str) -> Value {
    json!({
        "kind": "Other",
        "code": null,
        "matrixErrorCode": null,
        "httpStatusCode": null,
        "message": message
    })
}

async fn assert_exact_handler_error(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
    expected_message: &str,
) {
    let error = dispatch(state, command, args)
        .await
        .expect_err("valid arguments should reach a deterministic missing-client failure");
    assert_eq!(
        serialized_error(error),
        expected_error(expected_message),
        "{command}"
    );
}

#[tokio::test]
async fn commands_preserve_object_positional_unknown_and_error_contracts() {
    let (state, data_dir) = test_state("verification-identity-recovery-contracts");

    for (command, object_args, positional_args, expected_message) in [
        (
            ENABLE_RECOVERY,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            "Client not found: missing-client",
        ),
        (
            CHANGE_RECOVERY_KEY,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            "Client not found: missing-client",
        ),
        (
            RESET_IDENTITY,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            "Client not found: missing-client",
        ),
        (
            CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
            json!({ "clientId": "missing-client", "password": "secret" }),
            json!(["missing-client", "secret", null]),
            "Client not found: missing-client",
        ),
        (
            CONTINUE_RESET_IDENTITY_OAUTH,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            "Client not found: missing-client",
        ),
        (
            CANCEL_RESET_IDENTITY,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            "Client not found: missing-client",
        ),
        (
            RECOVER_WITH_RECOVERY_KEY,
            json!({ "clientId": "missing-client", "recoveryKey": "recovery" }),
            json!(["missing-client", "recovery"]),
            "Failed to recover with recovery key",
        ),
        (
            RESTORE_ROOM_KEYS_FROM_BACKUP,
            json!({ "clientId": "missing-client", "roomId": "!room:example.org" }),
            json!(["missing-client", "!room:example.org"]),
            "Failed to restore room keys from backup",
        ),
        (
            DIAGNOSE_UNABLE_TO_DECRYPT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": "$event"
            }),
            json!(["missing-client", "!room:example.org", "$event"]),
            "Failed to diagnose unable-to-decrypt event",
        ),
    ] {
        for args in [
            object_args.clone(),
            positional_args,
            with_unknown_field(&object_args),
        ] {
            assert_exact_handler_error(&state, command, args, expected_message).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn uiaa_session_preserves_omission_null_empty_snake_ignore_and_positional_slots() {
    let (state, data_dir) = test_state("verification-identity-recovery-options");

    for args in [
        json!({ "clientId": "missing-client", "password": "secret" }),
        json!({
            "clientId": "missing-client",
            "password": "secret",
            "uiaaSession": null
        }),
        json!({
            "clientId": "missing-client",
            "password": "secret",
            "uiaaSession": ""
        }),
        json!({
            "clientId": "missing-client",
            "password": "secret",
            "uiaa_session": "ignored"
        }),
        json!(["missing-client", "secret", null]),
        json!(["missing-client", "secret", ""]),
    ] {
        assert_exact_handler_error(
            &state,
            CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
            args,
            "Client not found: missing-client",
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn client_resolution_precedes_identity_handles_passwords_and_room_id_parsing() {
    let (state, data_dir) = test_state("verification-identity-recovery-order");

    for (command, args, expected_message) in [
        (
            CONTINUE_RESET_IDENTITY_WITH_PASSWORD,
            json!({ "clientId": "missing-client", "password": "" }),
            "Client not found: missing-client",
        ),
        (
            CONTINUE_RESET_IDENTITY_OAUTH,
            json!({ "clientId": "missing-client" }),
            "Client not found: missing-client",
        ),
        (
            CANCEL_RESET_IDENTITY,
            json!({ "clientId": "missing-client" }),
            "Client not found: missing-client",
        ),
        (
            RECOVER_WITH_RECOVERY_KEY,
            json!({ "clientId": "missing-client", "recoveryKey": "" }),
            "Failed to recover with recovery key",
        ),
        (
            RESTORE_ROOM_KEYS_FROM_BACKUP,
            json!({ "clientId": "missing-client", "roomId": "not-a-room-id" }),
            "Failed to restore room keys from backup",
        ),
        (
            DIAGNOSE_UNABLE_TO_DECRYPT,
            json!({
                "clientId": "missing-client",
                "roomId": "not-a-room-id",
                "eventId": "$event"
            }),
            "Failed to diagnose unable-to-decrypt event",
        ),
    ] {
        assert_exact_handler_error(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
