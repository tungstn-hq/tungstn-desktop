use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::profile::routing::{
    GET_PROFILE_FIELD_SUPPORT, GET_USER_PROFILE, REMOVE_AVATAR, SET_AVATAR, SET_DISPLAY_NAME,
    SET_PROFILE_BIO, SET_PROFILE_STATUS,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod account_emoticons;
mod cache_repair;
mod diagnostics;
mod serialization;

pub(super) struct CommandCase {
    pub(super) command: &'static str,
    pub(super) object_args: Value,
    pub(super) positional_args: Value,
    pub(super) arity: usize,
    pub(super) handler_error: &'static str,
}

pub(super) fn command_cases() -> [CommandCase; 7] {
    [
        CommandCase {
            command: SET_DISPLAY_NAME,
            object_args: json!({
                "clientId": "missing-client",
                "displayName": "Alice"
            }),
            positional_args: json!(["missing-client", "Alice"]),
            arity: 2,
            handler_error: "Failed to update display name",
        },
        CommandCase {
            command: SET_AVATAR,
            object_args: json!({
                "clientId": "missing-client",
                "avatarBytes": [0, 127, 255],
                "mimeType": "image/png"
            }),
            positional_args: json!(["missing-client", [0, 127, 255], "image/png"]),
            arity: 3,
            handler_error: "Failed to upload avatar",
        },
        CommandCase {
            command: REMOVE_AVATAR,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client"]),
            arity: 1,
            handler_error: "Failed to remove avatar",
        },
        CommandCase {
            command: SET_PROFILE_STATUS,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client", null]),
            arity: 2,
            handler_error: "Failed to update profile status",
        },
        CommandCase {
            command: SET_PROFILE_BIO,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client", null]),
            arity: 2,
            handler_error: "Failed to update profile bio",
        },
        CommandCase {
            command: GET_USER_PROFILE,
            object_args: json!({
                "clientId": "missing-client",
                "userId": "@alice:example.org"
            }),
            positional_args: json!(["missing-client", "@alice:example.org"]),
            arity: 2,
            handler_error: "Failed to load user profile",
        },
        CommandCase {
            command: GET_PROFILE_FIELD_SUPPORT,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client"]),
            arity: 1,
            handler_error: "Failed to load profile field support",
        },
    ]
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

async fn assert_handler_error(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
    expected_message: &str,
) {
    let error = dispatch(state, command, args)
        .await
        .expect_err("valid arguments should reach the deterministic missing-client failure");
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

#[tokio::test]
async fn commands_preserve_object_positional_unknown_and_handler_error_contracts() {
    let (state, data_dir) = test_state("profile-command-contract");

    for case in command_cases() {
        assert_handler_error(
            &state,
            case.command,
            case.object_args.clone(),
            case.handler_error,
        )
        .await;
        assert_handler_error(
            &state,
            case.command,
            case.positional_args.clone(),
            case.handler_error,
        )
        .await;

        let mut with_unknown = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        with_unknown.insert("unknownField".to_owned(), json!(true));
        assert_handler_error(
            &state,
            case.command,
            Value::Object(with_unknown),
            case.handler_error,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn optional_status_and_bio_preserve_omission_null_and_positional_behavior() {
    let (state, data_dir) = test_state("profile-option-contract");

    for (command, field, value, expected_message) in [
        (
            SET_PROFILE_STATUS,
            "status",
            "Working remotely",
            "Failed to update profile status",
        ),
        (
            SET_PROFILE_BIO,
            "bio",
            "Matrix enthusiast",
            "Failed to update profile bio",
        ),
    ] {
        for field_value in [Value::Null, json!(value), json!("")] {
            let mut args = json!({ "clientId": "missing-client" });
            args[field] = field_value;
            assert_handler_error(&state, command, args, expected_message).await;
        }
        for positional_value in [value, ""] {
            assert_handler_error(
                &state,
                command,
                json!(["missing-client", positional_value]),
                expected_message,
            )
            .await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn avatar_bytes_preserve_empty_and_boundary_value_acceptance() {
    let (state, data_dir) = test_state("profile-avatar-value-contract");

    for args in [
        json!({
            "clientId": "missing-client",
            "avatarBytes": [],
            "mimeType": "image/png"
        }),
        json!(["missing-client", [0, 255], "image/png"]),
    ] {
        assert_handler_error(&state, SET_AVATAR, args, "Failed to upload avatar").await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn missing_client_lookup_precedes_user_id_and_mime_validation() {
    let (state, data_dir) = test_state("profile-validation-order-contract");

    assert_handler_error(
        &state,
        GET_USER_PROFILE,
        json!({
            "clientId": "missing-client",
            "userId": "not a Matrix user ID"
        }),
        "Failed to load user profile",
    )
    .await;
    assert_handler_error(
        &state,
        SET_AVATAR,
        json!({
            "clientId": "missing-client",
            "avatarBytes": [0, 255],
            "mimeType": "not a MIME type"
        }),
        "Failed to upload avatar",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn account_emoticon_file_commands_validate_staged_path_and_size_before_client_lookup() {
    let (state, data_dir) = test_state("profile-emoticon-file-order");
    let staged_job = data_dir
        .join("desktop-uploads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&staged_job).expect("create staged dir");
    let outside = data_dir.join("source");
    std::fs::write(&outside, b"GIF89a").expect("write outside");
    let valid = staged_job.join("source");
    std::fs::write(&valid, b"GIF89a").expect("write valid");

    let oversized_job = data_dir
        .join("desktop-uploads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&oversized_job).expect("create oversized dir");
    let oversized = oversized_job.join("source");
    std::fs::File::create(&oversized)
        .expect("create oversized")
        .set_len((tungstn_core::emoticons::MAX_EMOTICON_BYTES as u64) + 1)
        .expect("set oversized length");

    let build_cases = |path: String| -> Vec<(&'static str, Value, &'static str)> {
        vec![
            (
                "create_account_emoticon_pack_file",
                json!({
                    "clientId": "missing-client",
                    "name": "Personal",
                    "usage": "All",
                    "path": path,
                    "mimeType": "image/png"
                }),
                "Failed to create emoji pack",
            ),
            (
                "update_account_emoticon_pack_file",
                json!({
                    "clientId": "missing-client",
                    "stateKey": "Personal",
                    "name": "Personal",
                    "usage": "All",
                    "path": path,
                    "mimeType": "image/png"
                }),
                "Failed to update emoji pack",
            ),
            (
                "create_account_emoticon_file",
                json!({
                    "clientId": "missing-client",
                    "stateKey": "Personal",
                    "shortcode": "wave",
                    "usage": "Emoji",
                    "path": path,
                    "mimeType": "image/png"
                }),
                "Failed to create emoji",
            ),
            (
                "update_account_emoticon_file",
                json!({
                    "clientId": "missing-client",
                    "stateKey": "Personal",
                    "previousShortcode": "wave",
                    "shortcode": "hi",
                    "usage": "Emoji",
                    "path": path,
                    "mimeType": "image/png"
                }),
                "Failed to update emoji",
            ),
        ]
    };

    for bad_path in [
        "invalid\0path".to_owned(),
        outside.to_string_lossy().into_owned(),
        staged_job.join("missing").to_string_lossy().into_owned(),
    ] {
        for (command, args, _) in build_cases(bad_path) {
            let err = dispatch(&state, command, args)
                .await
                .expect_err("invalid staged path must fail before client lookup");
            assert!(matches!(
                err.kind,
                tungstn_ipc_types::ErrorKind::InvalidArguments
            ));
            assert_eq!(err.message, "Staged upload file is unavailable");
        }
    }

    for (command, args, _) in build_cases(oversized.to_string_lossy().into_owned()) {
        let err = dispatch(&state, command, args)
            .await
            .expect_err("oversized staged emoticon must fail before client lookup");
        assert!(matches!(
            err.kind,
            tungstn_ipc_types::ErrorKind::InvalidArguments
        ));
        assert_eq!(
            err.code,
            Some(tungstn_ipc_types::CommandErrorCode::EmoticonTooLarge)
        );
    }

    for (command, args, expected_message) in build_cases(valid.to_string_lossy().into_owned()) {
        assert_handler_error(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
