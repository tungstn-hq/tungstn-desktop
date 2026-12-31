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
        json!({ "key": "test.unset", "unknownField": true }),
    )
    .await
    .expect("unset preference should return its null default");
    assert_eq!(unset, Value::Null);

    for (key, value, expected) in [
        ("test.bool", json!(true), json!(true)),
        ("test.string", json!("value"), json!("value")),
        ("test.float", json!(1.5), json!(1.5)),
        ("test.integer", json!(42), json!(42.0)),
        ("test.null", Value::Null, Value::Null),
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
        json!(["test.positional", "value"]),
    )
    .await
    .expect("positional struct arguments remain accepted");
    let positional = dispatch(
        &state,
        preferences::routing::GET_PREFERENCE,
        json!(["test.positional"]),
    )
    .await
    .expect("positional get arguments remain accepted");
    assert_eq!(positional, json!("value"));

    let mut changes = state.app.preferences().subscribe();
    dispatch(
        &state,
        preferences::routing::SET_PREFERENCE,
        json!({ "key": "test.explicit-null", "value": null }),
    )
    .await
    .expect("explicit null preference should be stored");
    let explicit_null = changes
        .try_recv()
        .expect("setting explicit null should publish a preference change");
    assert_eq!(explicit_null.key, "test.explicit-null");
    assert_eq!(explicit_null.value, PreferenceValue::Null);

    let missing = dispatch(
        &state,
        preferences::routing::SET_PREFERENCE,
        json!({ "key": "test.missing" }),
    )
    .await
    .expect_err("missing value should retain the decoder error");
    assert!(matches!(missing.kind, ErrorKind::InvalidArguments));
    assert_eq!(missing.message, "Invalid arguments: missing field `value`");

    let invalid_value = dispatch(
        &state,
        preferences::routing::SET_PREFERENCE,
        json!({ "key": "test.invalid", "value": { "nested": true } }),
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
    const KEY: &str = "test.persisted-repeat";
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

#[tokio::test]
async fn prepare_attachment_file_strips_image_metadata_and_preserves_source_file() {
    let (state, data_dir) = test_state("prepare-attachment-file");
    let uploads_root = data_dir.join("desktop-uploads");

    let jpeg_fixture = std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tungstn-image-upload/tests/fixtures/arot-restarts.jpeg"),
    )
    .expect("read arot-restarts.jpeg fixture");
    let jpeg_job = uploads_root.join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&jpeg_job).expect("create jpeg job dir");
    let jpeg_source = jpeg_job.join("source");
    std::fs::write(&jpeg_source, &jpeg_fixture).expect("write jpeg source");

    let jpeg_result = dispatch(
        &state,
        "prepare_attachment_file",
        json!({
            "path": jpeg_source.to_string_lossy(),
            "mimeType": "image/jpeg",
            "uploadId": "prep-jpeg-1",
        }),
    )
    .await
    .expect("JPEG local preparation should succeed");
    let preview: tungstn_ipc_types::PreparedAttachmentPreview =
        serde_json::from_value(jpeg_result).expect("deserialize PreparedAttachmentPreview");
    assert_eq!(preview.mime_type, "image/jpeg");
    assert!(preview.size > 0);
    let report = preview
        .metadata_removal
        .expect("JPEG preparation should return a metadata removal report");
    assert!(report.removed_count > 0);
    assert!(report.retained_details.contains("JPEG.AROT"));
    assert_eq!(
        std::fs::read(&jpeg_source).expect("source remains readable"),
        jpeg_fixture,
        "local preparation must not modify the staged source file"
    );

    let text_job = uploads_root.join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&text_job).expect("create text job dir");
    let text_source = text_job.join("source");
    std::fs::write(&text_source, b"plain text attachment").expect("write text source");
    let text_result = dispatch(
        &state,
        "prepare_attachment_file",
        json!({
            "path": text_source.to_string_lossy(),
            "mimeType": "text/plain",
        }),
    )
    .await
    .expect("non-image preparation should succeed without stripping");
    let text_preview: tungstn_ipc_types::PreparedAttachmentPreview =
        serde_json::from_value(text_result).expect("deserialize non-image preview");
    assert_eq!(text_preview.mime_type, "text/plain");
    assert_eq!(text_preview.size, 21);
    assert!(text_preview.metadata_removal.is_none());

    let unsupported_job = uploads_root.join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&unsupported_job).expect("create unsupported job dir");
    let unsupported_source = unsupported_job.join("source");
    std::fs::write(
        &unsupported_source,
        b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
    )
    .expect("write svg source");
    let unsupported_err = dispatch(
        &state,
        "prepare_attachment_file",
        json!({
            "path": unsupported_source.to_string_lossy(),
            "mimeType": "image/svg+xml",
        }),
    )
    .await
    .expect_err("unsupported image should fail closed");
    assert_eq!(
        unsupported_err.code,
        Some(tungstn_ipc_types::CommandErrorCode::ImageUnsupported)
    );

    let bad_path = dispatch(
        &state,
        "prepare_attachment_file",
        json!({
            "path": data_dir.join("outside.jpeg").to_string_lossy(),
            "mimeType": "image/jpeg",
        }),
    )
    .await
    .expect_err("path outside staged desktop-uploads must fail");
    assert!(matches!(bad_path.kind, ErrorKind::InvalidArguments));

    let _ = std::fs::remove_dir_all(data_dir);
}
