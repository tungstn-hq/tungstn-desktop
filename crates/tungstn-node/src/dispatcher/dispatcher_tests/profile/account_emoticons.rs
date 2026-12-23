use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::profile::routing::{
    ADD_GLOBAL_EMOTICON_PACK, CREATE_ACCOUNT_EMOTICON, CREATE_ACCOUNT_EMOTICON_PACK,
    DELETE_ACCOUNT_EMOTICON, DELETE_ACCOUNT_EMOTICON_PACK, GET_ACCOUNT_EMOTICON_STATE,
    REMOVE_GLOBAL_EMOTICON_PACK, UPDATE_ACCOUNT_EMOTICON, UPDATE_ACCOUNT_EMOTICON_PACK,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod cases;
mod diagnostics;
mod serialization;

use cases::command_cases;

pub(super) struct CommandCase {
    pub(super) command: &'static str,
    pub(super) object_args: Value,
    pub(super) positional_args: Value,
    pub(super) arity: usize,
    pub(super) dto_name: &'static str,
    pub(super) handler_error: &'static str,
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
    let (state, data_dir) = test_state("account-emoticon-command-contract");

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
async fn usage_fields_preserve_every_legacy_variant_spelling() {
    let (state, data_dir) = test_state("account-emoticon-usage-contract");

    for variant in ["Emoji", "Sticker", "All", "Inherit"] {
        for (command, mut args, expected_message) in [
            (
                CREATE_ACCOUNT_EMOTICON_PACK,
                json!({
                    "clientId": "missing-client",
                    "name": "Pack",
                    "usage": variant
                }),
                "Failed to create emoji pack",
            ),
            (
                UPDATE_ACCOUNT_EMOTICON_PACK,
                json!({
                    "clientId": "missing-client",
                    "stateKey": "pack",
                    "name": "Pack",
                    "usage": variant
                }),
                "Failed to update emoji pack",
            ),
            (
                CREATE_ACCOUNT_EMOTICON,
                json!({
                    "clientId": "missing-client",
                    "stateKey": "pack",
                    "shortcode": "wave",
                    "usage": variant,
                    "data": [],
                    "mimeType": "image/png"
                }),
                "Failed to create emoji",
            ),
            (
                UPDATE_ACCOUNT_EMOTICON,
                json!({
                    "clientId": "missing-client",
                    "stateKey": "pack",
                    "previousShortcode": "old",
                    "shortcode": "wave",
                    "usage": variant
                }),
                "Failed to update emoji",
            ),
        ] {
            args["usage"] = json!(variant);
            assert_handler_error(&state, command, args, expected_message).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn optional_media_pairs_preserve_omission_null_and_one_sided_behavior() {
    let (state, data_dir) = test_state("account-emoticon-option-contract");

    for (command, bytes_field, mime_field, base, expected_message) in [
        (
            CREATE_ACCOUNT_EMOTICON_PACK,
            "avatarBytes",
            "avatarMimeType",
            json!({
                "clientId": "missing-client",
                "name": "Pack",
                "usage": "Emoji"
            }),
            "Failed to create emoji pack",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON_PACK,
            "avatarBytes",
            "avatarMimeType",
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "name": "Pack",
                "usage": "Emoji"
            }),
            "Failed to update emoji pack",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            "data",
            "mimeType",
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
            "Failed to update emoji",
        ),
    ] {
        for (bytes, mime) in [
            (Value::Null, Value::Null),
            (json!([]), Value::Null),
            (Value::Null, json!("image/png")),
            (json!([0, 255]), json!("image/png")),
        ] {
            let mut args = base.clone();
            args[bytes_field] = bytes;
            args[mime_field] = mime;
            assert_handler_error(&state, command, args, expected_message).await;
        }
    }

    for (command, args, expected_message) in [
        (
            CREATE_ACCOUNT_EMOTICON_PACK,
            json!(["missing-client", "Pack", "Emoji", [0, 255], null]),
            "Failed to create emoji pack",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON_PACK,
            json!(["missing-client", "pack", "Pack", "Emoji", null, "image/png"]),
            "Failed to update emoji pack",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!([
                "missing-client",
                "pack",
                "old",
                "wave",
                "Emoji",
                [0, 255],
                null
            ]),
            "Failed to update emoji",
        ),
    ] {
        assert_handler_error(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn missing_client_lookup_precedes_media_validation() {
    let (state, data_dir) = test_state("account-emoticon-validation-order");

    for (command, args, expected_message) in [
        (
            CREATE_ACCOUNT_EMOTICON_PACK,
            json!({
                "clientId": "missing-client",
                "name": "Pack",
                "usage": "Emoji",
                "avatarBytes": [0, 255],
                "avatarMimeType": "not a MIME type"
            }),
            "Failed to create emoji pack",
        ),
        (
            CREATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": [0, 255],
                "mimeType": "not a MIME type"
            }),
            "Failed to create emoji",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": [0, 255],
                "mimeType": "not a MIME type"
            }),
            "Failed to update emoji",
        ),
    ] {
        assert_handler_error(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
