use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::spaces::routing::{
    ADD_SPACE_CHILD, ADD_SPACE_LOCAL_ALIAS, BAN_SPACE_USER, CLOSE_SPACE_BRANCH,
    GET_SPACE_BRANCH_SNAPSHOT, GET_SPACE_MEMBERS, GET_SPACE_MODERATION_STATE,
    GET_SPACE_RAIL_SNAPSHOT, GET_SPACE_ROOM_FILTERS, GET_SPACE_SETTINGS, GET_SPACES,
    KICK_SPACE_USER, MUTE_SPACE_USER, OPEN_SPACE_BRANCH, PAGINATE_SPACE_BRANCH, REMOVE_SPACE_CHILD,
    REMOVE_SPACE_LOCAL_ALIAS, RESET_SPACE_BRANCH, SET_SPACE_AVATAR, SET_SPACE_BANNER,
    SET_SPACE_CANONICAL_ALIAS, SET_SPACE_DIRECTORY_VISIBILITY, SET_SPACE_GUEST_ACCESS,
    SET_SPACE_HISTORY_VISIBILITY, SET_SPACE_JOIN_RULE, SET_SPACE_NOTIFICATION_SETTING,
    SET_SPACE_ORDER, UNBAN_SPACE_USER, UNMUTE_SPACE_USER,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod cases;
mod diagnostics;
mod serialization;
mod startup_fixture;

use cases::command_cases;

pub(super) enum ExpectedOutcome {
    Success(Value),
    Error {
        kind: &'static str,
        message: &'static str,
    },
}

pub(super) struct CommandCase {
    pub(super) command: &'static str,
    pub(super) object_args: Value,
    pub(super) positional_args: Value,
    pub(super) arity: usize,
    pub(super) outcome: ExpectedOutcome,
}

fn serialized_error(error: crate::error::CommandError) -> Value {
    serde_json::to_value(error).expect("command errors should serialize")
}

fn expected_error(kind: &str, message: &str) -> Value {
    json!({
        "kind": kind,
        "code": null,
        "matrixErrorCode": null,
        "httpStatusCode": null,
        "message": message
    })
}

async fn assert_outcome(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
    expected: &ExpectedOutcome,
) {
    match expected {
        ExpectedOutcome::Success(expected_value) => {
            let actual = dispatch(state, command, args)
                .await
                .expect("valid arguments should reach the deterministic handler success");
            assert_eq!(&actual, expected_value, "{command}");
        }
        ExpectedOutcome::Error { kind, message } => {
            let error = dispatch(state, command, args)
                .await
                .expect_err("valid arguments should reach the deterministic handler failure");
            assert_eq!(
                serialized_error(error),
                expected_error(kind, message),
                "{command}"
            );
        }
    }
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

async fn assert_client_not_found(state: &Arc<AppState>, command: &str, args: Value) {
    assert_outcome(
        state,
        command,
        args,
        &ExpectedOutcome::Error {
            kind: "ClientNotFound",
            message: "Client not found",
        },
    )
    .await;
}

#[tokio::test]
async fn commands_preserve_object_positional_unknown_and_handler_outcomes() {
    let (state, data_dir) = test_state("spaces-command-contract");

    for case in command_cases() {
        assert_outcome(
            &state,
            case.command,
            case.object_args.clone(),
            &case.outcome,
        )
        .await;
        assert_outcome(
            &state,
            case.command,
            case.positional_args.clone(),
            &case.outcome,
        )
        .await;

        let mut with_unknown = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        with_unknown.insert("unknownField".to_owned(), json!(true));
        assert_outcome(
            &state,
            case.command,
            Value::Object(with_unknown),
            &case.outcome,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn space_order_preserves_empty_success_and_nonempty_lookup_behavior() {
    let (state, data_dir) = test_state("space-order-contract");

    for args in [
        json!({
            "clientId": "missing-client",
            "orderedSpaceIds": ["!space:example.org"]
        }),
        json!(["missing-client", ["!space:example.org"]]),
    ] {
        assert_client_not_found(&state, SET_SPACE_ORDER, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn option_and_default_fields_preserve_object_and_positional_behavior() {
    let (state, data_dir) = test_state("space-option-contract");

    for (command, args) in [
        (
            KICK_SPACE_USER,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org",
                "reason": null
            }),
        ),
        (
            KICK_SPACE_USER,
            json!([
                "missing-client",
                "!space:example.org",
                "@alice:example.org",
                "cleanup"
            ]),
        ),
        (
            BAN_SPACE_USER,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org",
                "reason": null
            }),
        ),
        (
            BAN_SPACE_USER,
            json!([
                "missing-client",
                "!space:example.org",
                "@alice:example.org",
                "policy violation"
            ]),
        ),
        (
            SET_SPACE_AVATAR,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "avatarBytes": [0, 127, 255],
                "avatarMimeType": "image/png"
            }),
        ),
        (
            SET_SPACE_AVATAR,
            json!(["missing-client", "!space:example.org", null, null]),
        ),
        (
            SET_SPACE_BANNER,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "bannerBytes": [1, 2, 3]
            }),
        ),
        (
            SET_SPACE_CANONICAL_ALIAS,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "canonicalAlias": "#space:example.org"
            }),
        ),
        (
            SET_SPACE_CANONICAL_ALIAS,
            json!(["missing-client", "!space:example.org", null]),
        ),
    ] {
        assert_client_not_found(&state, command, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn enum_fields_preserve_every_legacy_variant_spelling() {
    let (state, data_dir) = test_state("space-enum-contract");

    for (command, field, variants) in [
        (
            SET_SPACE_JOIN_RULE,
            "joinRule",
            &[
                "Public",
                "Invite",
                "Knock",
                "Private",
                "Restricted",
                "KnockRestricted",
                "Custom",
            ][..],
        ),
        (
            SET_SPACE_GUEST_ACCESS,
            "guestAccess",
            &["CanJoin", "Forbidden", "Custom"][..],
        ),
        (
            SET_SPACE_HISTORY_VISIBILITY,
            "historyVisibility",
            &["WorldReadable", "Shared", "Invited", "Joined", "Custom"][..],
        ),
        (
            SET_SPACE_DIRECTORY_VISIBILITY,
            "visibility",
            &["Public", "Private", "Unsupported", "Unknown"][..],
        ),
        (
            SET_SPACE_NOTIFICATION_SETTING,
            "mode",
            &["Default", "Notify", "MentionsOnly", "DontNotify"][..],
        ),
    ] {
        for variant in variants {
            let mut args = json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org"
            });
            args[field] = json!(variant);
            assert_client_not_found(&state, command, args).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn set_space_banner_file_validates_staged_path_before_client_lookup() {
    let (state, data_dir) = test_state("space-banner-file-order");
    let staged_job = data_dir
        .join("desktop-uploads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&staged_job).expect("create staged dir");
    let outside = data_dir.join("avatar-image");
    std::fs::write(&outside, b"banner").expect("write outside banner");
    let valid = staged_job.join("avatar-image");
    std::fs::write(&valid, b"banner").expect("write staged banner");

    for bad_path in [
        "invalid\0path".to_owned(),
        outside.to_string_lossy().into_owned(),
        staged_job.join("source").to_string_lossy().into_owned(),
    ] {
        let err = dispatch(
            &state,
            "set_space_banner_file",
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "path": bad_path,
                "mimeType": "image/webp"
            }),
        )
        .await
        .expect_err("invalid staged banner path must fail before lookup");
        assert!(matches!(
            err.kind,
            tungstn_ipc_types::ErrorKind::InvalidArguments
        ));
        assert_eq!(err.message, "Staged upload file is unavailable");
    }

    assert_client_not_found(
        &state,
        "set_space_banner_file",
        json!({
            "clientId": "missing-client",
            "spaceId": "!space:example.org",
            "path": valid.to_string_lossy().into_owned(),
            "mimeType": "image/webp",
            "skipMetadataStripping": true
        }),
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
