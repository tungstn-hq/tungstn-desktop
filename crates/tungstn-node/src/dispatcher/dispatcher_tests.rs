use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_core::{App, config::PreferenceStore};
use tungstn_ipc_types::{ErrorKind, GlobalNotificationState, PreferenceValue};

use super::dispatch;
use crate::commands::{notifications, preferences, sync};
use crate::state::AppState;

mod auth;
mod avatar_files;
mod desktop_integration;
mod ignored_users;
mod media;
mod profile;
mod registry;
mod room_emoticons;
mod room_resolution;
mod rooms;
mod search;
mod spaces;
mod timeline;
mod verification;
mod voip;

fn unique_temp_dir(name: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!("tungstn-{name}-{}", uuid::Uuid::new_v4()))
}

fn test_state(name: &str) -> (Arc<AppState>, std::path::PathBuf) {
    let data_dir = unique_temp_dir(name);
    let app = App::new(data_dir.clone()).expect("create test app");
    (
        Arc::new(AppState::new_for_test(app).with_image_staging_dir(data_dir.clone())),
        data_dir,
    )
}

#[tokio::test]
async fn command_boundary_preserves_exposure_and_argument_policies() {
    let (state, data_dir) = test_state("command-boundary");

    let unknown = dispatch(&state, "not_a_command", json!({}))
        .await
        .expect_err("unknown command should fail");
    assert!(matches!(unknown.kind, ErrorKind::InvalidArguments));
    assert_eq!(unknown.message, "Unknown command: not_a_command");

    let private = dispatch(&state, "upload_attachment_file", json!({}))
        .await
        .expect_err("private command should be routed before decoding fails");
    assert!(matches!(private.kind, ErrorKind::InvalidArguments));
    assert_eq!(
        private.message,
        "Invalid arguments: missing field `clientId`"
    );

    let camel_case = dispatch(
        &state,
        sync::routing::GET_CLIENT_SYNC_STATUS,
        json!({ "clientId": "missing-client", "unknownField": true }),
    )
    .await
    .expect_err("known missing client should fail after decoding");
    assert_eq!(camel_case.message, "Failed to get client sync status");

    let snake_case = dispatch(
        &state,
        sync::routing::GET_CLIENT_SYNC_STATUS,
        json!({ "client_id": "missing-client" }),
    )
    .await
    .expect_err("snake_case wire field should not replace camelCase");
    assert!(matches!(snake_case.kind, ErrorKind::InvalidArguments));
    assert_eq!(
        snake_case.message,
        "Invalid arguments: missing field `clientId`"
    );

    for (invalid_args, expected_message) in [
        (
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            json!(true),
            "Invalid arguments: invalid type: boolean `true`, expected struct A",
        ),
    ] {
        let invalid_shape = dispatch(&state, sync::routing::GET_CLIENT_SYNC_STATUS, invalid_args)
            .await
            .expect_err("non-object arguments should fail decoding");
        assert!(matches!(invalid_shape.kind, ErrorKind::InvalidArguments));
        assert_eq!(invalid_shape.message, expected_message);
    }

    let positional_args = dispatch(
        &state,
        sync::routing::GET_CLIENT_SYNC_STATUS,
        json!(["missing-client"]),
    )
    .await
    .expect_err("serde currently accepts positional struct arguments");
    assert_eq!(positional_args.message, "Failed to get client sync status");

    let defaults_and_optionals = dispatch(
        &state,
        "send_message",
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "body": "hello"
        }),
    )
    .await
    .expect_err("missing client should fail after defaults and optionals decode");
    assert!(!matches!(
        defaults_and_optionals.kind,
        ErrorKind::InvalidArguments
    ));

    let expected = dispatch(&state, "get_global_shortcuts_status", json!({}))
        .await
        .expect("no-argument command should succeed");
    for ignored_args in [
        Value::Null,
        json!(true),
        json!(42),
        json!("ignored"),
        json!(["ignored"]),
        json!({ "currentlyIgnored": true }),
    ] {
        let actual = dispatch(&state, "get_global_shortcuts_status", ignored_args)
            .await
            .expect("no-argument command should ignore every JSON shape");
        assert_eq!(actual, expected);
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn notification_command_preserves_decode_and_result_contract() {
    const COMMAND: &str = notifications::routing::GET_NOTIFICATION_STATE;

    let (state, data_dir) = test_state("notification-command-contract");

    let camel_case = dispatch(
        &state,
        COMMAND,
        json!({ "clientId": "missing-client", "unknownField": true }),
    )
    .await
    .expect_err("known missing client should fail after decoding");
    assert!(matches!(camel_case.kind, ErrorKind::Other));
    assert_eq!(camel_case.message, "Client not found: missing-client");

    for (args, expected_message) in [
        (
            json!({ "client_id": "missing-client" }),
            "Invalid arguments: missing field `clientId`",
        ),
        (
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            json!(true),
            "Invalid arguments: invalid type: boolean `true`, expected struct A",
        ),
        (
            json!({ "clientId": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        let error = dispatch(&state, COMMAND, args)
            .await
            .expect_err("invalid notification arguments should fail decoding");
        assert!(matches!(error.kind, ErrorKind::InvalidArguments));
        assert_eq!(error.message, expected_message);
    }

    let positional = dispatch(&state, COMMAND, json!(["missing-client"]))
        .await
        .expect_err("positional struct arguments remain accepted");
    assert!(matches!(positional.kind, ErrorKind::Other));
    assert_eq!(positional.message, "Client not found: missing-client");

    let empty_success = serde_json::to_value(GlobalNotificationState::new(Vec::new(), Vec::new()))
        .expect("notification state should serialize");
    assert_eq!(empty_success, json!({ "rooms": [], "spaces": [] }));

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn preference_registry_preserves_decode_and_response_behavior() {
    let (state, data_dir) = test_state("preference-command-registry");

    let unset = dispatch(
        &state,
        preferences::routing::GET_PREFERENCE,
        json!({ "key": "pilot.unset", "unknownField": true }),
    )
    .await
    .expect("unset preference should return its null default");
    assert_eq!(unset, Value::Null);

    for (key, value, expected) in [
        ("pilot.bool", json!(true), json!(true)),
        ("pilot.string", json!("value"), json!("value")),
        ("pilot.float", json!(1.5), json!(1.5)),
        ("pilot.integer", json!(42), json!(42.0)),
        ("pilot.null", Value::Null, Value::Null),
    ] {
        let set = dispatch(
            &state,
            preferences::routing::SET_PREFERENCE,
            json!({ "key": key, "value": value, "unknownField": true }),
        )
        .await
        .expect("setting a preference should succeed");
        assert_eq!(set, Value::Null);

        let get = dispatch(
            &state,
            preferences::routing::GET_PREFERENCE,
            json!({ "key": key }),
        )
        .await
        .expect("stored preference should be returned");
        assert_eq!(get, expected);
    }

    dispatch(
        &state,
        preferences::routing::SET_PREFERENCE,
        json!(["pilot.positional", "value"]),
    )
    .await
    .expect("positional struct arguments remain accepted");
    let positional = dispatch(
        &state,
        preferences::routing::GET_PREFERENCE,
        json!(["pilot.positional"]),
    )
    .await
    .expect("positional get arguments remain accepted");
    assert_eq!(positional, json!("value"));

    let mut changes = state.app.preferences().subscribe();
    dispatch(
        &state,
        preferences::routing::SET_PREFERENCE,
        json!({ "key": "pilot.explicit-null", "value": null }),
    )
    .await
    .expect("explicit null preference should be stored");
    let explicit_null = changes
        .try_recv()
        .expect("setting explicit null should publish a preference change");
    assert_eq!(explicit_null.key, "pilot.explicit-null");
    assert_eq!(explicit_null.value, PreferenceValue::Null);

    let missing = dispatch(
        &state,
        preferences::routing::SET_PREFERENCE,
        json!({ "key": "pilot.missing" }),
    )
    .await
    .expect_err("missing value should retain the decoder error");
    assert!(matches!(missing.kind, ErrorKind::InvalidArguments));
    assert_eq!(missing.message, "Invalid arguments: missing field `value`");

    let invalid_value = dispatch(
        &state,
        preferences::routing::SET_PREFERENCE,
        json!({ "key": "pilot.invalid", "value": { "nested": true } }),
    )
    .await
    .expect_err("structured preference values should remain invalid");
    assert!(matches!(invalid_value.kind, ErrorKind::InvalidArguments));
    assert_eq!(
        invalid_value.message,
        "Invalid arguments: data did not match any variant of untagged enum PreferenceValue"
    );

    let wrong_key_type = dispatch(
        &state,
        preferences::routing::GET_PREFERENCE,
        json!({ "key": 42 }),
    )
    .await
    .expect_err("non-string preference keys should remain invalid");
    assert!(matches!(wrong_key_type.kind, ErrorKind::InvalidArguments));
    assert_eq!(
        wrong_key_type.message,
        "Invalid arguments: invalid type: integer `42`, expected a string"
    );

    let null_args = dispatch(&state, preferences::routing::GET_PREFERENCE, Value::Null)
        .await
        .expect_err("null arguments should retain the anonymous DTO expectation");
    assert!(matches!(null_args.kind, ErrorKind::InvalidArguments));
    assert_eq!(
        null_args.message,
        "Invalid arguments: invalid type: null, expected struct A"
    );

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn preference_dispatch_persists_repeated_identical_writes_and_events() {
    const KEY: &str = "pilot.persisted-repeat";
    const VALUE: &str = "stable";

    let (state, data_dir) = test_state("preference-command-persistence");
    let preferences_path = state.app.store().preferences_path();
    let mut changes = state.app.preferences().subscribe();

    for _ in 0..2 {
        let response = dispatch(
            &state,
            preferences::routing::SET_PREFERENCE,
            json!({ "key": KEY, "value": VALUE }),
        )
        .await
        .expect("setting an identical preference should succeed");
        assert_eq!(response, Value::Null);
    }

    for _ in 0..2 {
        let change = changes
            .try_recv()
            .expect("each identical write should publish a preference change");
        assert_eq!(change.key, KEY);
        assert_eq!(change.value, PreferenceValue::String(VALUE.to_owned()));
    }
    assert!(matches!(
        changes.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));

    drop(changes);
    drop(state);

    let reopened = PreferenceStore::open(&preferences_path).expect("reopen persisted preferences");
    assert_eq!(reopened.get(KEY), PreferenceValue::String(VALUE.to_owned()));

    drop(reopened);
    let _ = std::fs::remove_dir_all(data_dir);
}
