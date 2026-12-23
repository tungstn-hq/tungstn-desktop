use std::sync::Arc;

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::verification::routing::{
    ACCEPT_VERIFICATION, CANCEL_RESET_IDENTITY, CANCEL_VERIFICATION, CHANGE_RECOVERY_KEY,
    CLEANUP_ALL_OTHER_SESSIONS, CONFIRM_SAS_VERIFICATION, CONTINUE_RESET_IDENTITY_OAUTH,
    CONTINUE_RESET_IDENTITY_WITH_PASSWORD, DELETE_DEVICE, DIAGNOSE_UNABLE_TO_DECRYPT,
    ENABLE_RECOVERY, GET_DEVICES, GET_IGNORED_DEVICE_TRUST_OVERRIDES, GET_SAS_EMOJIS,
    GET_SECURITY_STATE, GET_VERIFICATION_FLOW_STATE, RECOVER_WITH_RECOVERY_KEY,
    REQUEST_DEVICE_VERIFICATION, REQUEST_SELF_VERIFICATION, REQUEST_USER_VERIFICATION,
    RESET_IDENTITY, RESET_IGNORED_DEVICE_TRUST, RESTORE_ROOM_KEYS_FROM_BACKUP,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod diagnostics;
mod identity_recovery;
mod serialization;

fn assert_verification_wire_round_trip<T>(value: T, expected: Value)
where
    T: Serialize + DeserializeOwned,
{
    let serialized =
        serde_json::to_value(&value).expect("verification wire value should serialize");
    assert_eq!(serialized, expected);

    let decoded: T = serde_json::from_value(expected.clone())
        .expect("verification wire value should deserialize");
    assert_eq!(
        serde_json::to_value(decoded).expect("decoded verification wire value should serialize"),
        expected,
    );
}

fn serialized_error(error: crate::error::CommandError) -> Value {
    serde_json::to_value(error).expect("command errors should serialize")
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

pub(super) async fn assert_handler_error(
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

pub(super) async fn assert_invalid_arguments(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
    expected_message: &str,
) {
    let error = dispatch(state, command, args)
        .await
        .expect_err("invalid arguments should fail before the handler");
    assert!(
        matches!(error.kind, ErrorKind::InvalidArguments),
        "{command}"
    );
    assert_eq!(error.message, expected_message, "{command}");
}

fn with_unknown_field(args: &Value) -> Value {
    let mut object: Map<String, Value> = args
        .as_object()
        .expect("fixture should be an object")
        .clone();
    object.insert("unknownField".to_owned(), json!(true));
    Value::Object(object)
}

#[tokio::test]
async fn device_session_commands_preserve_object_positional_unknown_and_error_contracts() {
    let (state, data_dir) = test_state("verification-device-session-contracts");

    for (command, object_args, positional_args, expected_message) in [
        (
            GET_SECURITY_STATE,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            "Failed to get security state",
        ),
        (
            GET_DEVICES,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            "Failed to get devices",
        ),
        (
            GET_IGNORED_DEVICE_TRUST_OVERRIDES,
            json!({ "clientId": "missing-client", "userId": "@alice:example.org" }),
            json!(["missing-client", "@alice:example.org"]),
            "Failed to get ignored device trust overrides",
        ),
        (
            REQUEST_SELF_VERIFICATION,
            json!({ "clientId": "missing-client" }),
            json!(["missing-client"]),
            "Failed to request verification",
        ),
        (
            REQUEST_DEVICE_VERIFICATION,
            json!({ "clientId": "missing-client", "deviceId": "DEVICE" }),
            json!(["missing-client", "DEVICE"]),
            "Failed to request device verification",
        ),
        (
            REQUEST_USER_VERIFICATION,
            json!({ "clientId": "missing-client", "userId": "@alice:example.org" }),
            json!(["missing-client", "@alice:example.org"]),
            "Failed to request user verification",
        ),
        (
            ACCEPT_VERIFICATION,
            json!({
                "clientId": "missing-client",
                "flow": {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            }),
            json!([
                "missing-client",
                {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            ]),
            "Failed to accept verification",
        ),
        (
            CONFIRM_SAS_VERIFICATION,
            json!({
                "clientId": "missing-client",
                "flow": {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            }),
            json!([
                "missing-client",
                {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            ]),
            "Failed to confirm verification",
        ),
        (
            CANCEL_VERIFICATION,
            json!({
                "clientId": "missing-client",
                "flow": {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            }),
            json!([
                "missing-client",
                {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            ]),
            "Failed to cancel verification",
        ),
        (
            GET_SAS_EMOJIS,
            json!({
                "clientId": "missing-client",
                "flow": {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            }),
            json!([
                "missing-client",
                {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            ]),
            "Failed to get SAS emojis",
        ),
        (
            GET_VERIFICATION_FLOW_STATE,
            json!({
                "clientId": "missing-client",
                "flow": {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            }),
            json!([
                "missing-client",
                {
                    "other_user_id": "@alice:example.org",
                    "flow_id": "flow"
                }
            ]),
            "Failed to get verification flow state",
        ),
        (
            RESET_IGNORED_DEVICE_TRUST,
            json!({
                "clientId": "missing-client",
                "userId": "@alice:example.org",
                "deviceId": "DEVICE"
            }),
            json!(["missing-client", "@alice:example.org", "DEVICE"]),
            "Failed to reset ignored device trust",
        ),
        (
            DELETE_DEVICE,
            json!({ "clientId": "missing-client", "deviceId": "DEVICE" }),
            json!(["missing-client", "DEVICE", null]),
            "Failed to delete device",
        ),
        (
            CLEANUP_ALL_OTHER_SESSIONS,
            json!({ "clientId": "missing-client", "password": "secret" }),
            json!(["missing-client", "secret"]),
            "Failed to remove all other sessions",
        ),
    ] {
        for args in [
            object_args.clone(),
            positional_args,
            with_unknown_field(&object_args),
        ] {
            assert_handler_error(&state, command, args, expected_message).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn delete_device_preserves_optional_password_map_and_sequence_behavior() {
    let (state, data_dir) = test_state("verification-delete-device-option");

    for args in [
        json!({ "clientId": "missing-client", "deviceId": "DEVICE" }),
        json!({ "clientId": "missing-client", "deviceId": "DEVICE", "password": null }),
        json!({ "clientId": "missing-client", "deviceId": "DEVICE", "password": "secret" }),
        json!(["missing-client", "DEVICE", null]),
        json!(["missing-client", "DEVICE", "secret"]),
    ] {
        assert_handler_error(&state, DELETE_DEVICE, args, "Failed to delete device").await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn missing_client_lookup_precedes_device_and_flow_semantics() {
    let (state, data_dir) = test_state("verification-validation-order");

    for (command, args, expected_message) in [
        (
            REQUEST_DEVICE_VERIFICATION,
            json!({ "clientId": "missing-client", "deviceId": "" }),
            "Failed to request device verification",
        ),
        (
            REQUEST_USER_VERIFICATION,
            json!({ "clientId": "missing-client", "userId": "" }),
            "Failed to request user verification",
        ),
        (
            GET_IGNORED_DEVICE_TRUST_OVERRIDES,
            json!({ "clientId": "missing-client", "userId": "" }),
            "Failed to get ignored device trust overrides",
        ),
        (
            DELETE_DEVICE,
            json!({ "clientId": "missing-client", "deviceId": "" }),
            "Failed to delete device",
        ),
        (
            RESET_IGNORED_DEVICE_TRUST,
            json!({ "clientId": "missing-client", "userId": "", "deviceId": "" }),
            "Failed to reset ignored device trust",
        ),
        (
            ACCEPT_VERIFICATION,
            json!({
                "clientId": "missing-client",
                "flow": { "other_user_id": "", "flow_id": "" }
            }),
            "Failed to accept verification",
        ),
        (
            GET_SAS_EMOJIS,
            json!({
                "clientId": "missing-client",
                "flow": { "other_user_id": "", "flow_id": "" }
            }),
            "Failed to get SAS emojis",
        ),
        (
            GET_VERIFICATION_FLOW_STATE,
            json!({
                "clientId": "missing-client",
                "flow": { "other_user_id": "", "flow_id": "" }
            }),
            "Failed to get verification flow state",
        ),
    ] {
        assert_handler_error(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
