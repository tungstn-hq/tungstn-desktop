use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::auth::routing::{
    CHANGE_PASSWORD, IS_LOGGED_IN, LOGIN_PASSWORD, LOGIN_SSO_TOKEN, LOGOUT, PROBE_HOMESERVER,
    REQUEST_PASSWORD_RESET_EMAIL, RESET_PASSWORD_WITH_EMAIL_TOKEN, RESTORE_SESSIONS,
    SUBMIT_PASSWORD_RESET_TOKEN,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod diagnostics;
mod qr;
mod serialization;

#[tokio::test]
async fn sso_preparation_decodes_intent_and_rejects_retired_attempts() {
    let (state, data_dir) = test_state("sso-preparation-contract");
    let mut request = json!({
        "attemptId": "retired", "homeserverUrl": "https://example.org",
        "redirectUrl": "tungstn://sso/callback?state=fixture", "idpId": null,
    });
    for registration in [None, Some(false), Some(true)] {
        if let Some(value) = registration {
            request["registration"] = json!(value);
        }
        let error = dispatch(&state, "prepare_sso_login", request.clone())
            .await
            .expect_err("retired attempt");
        assert_eq!(
            serialized_error(error)["message"],
            "Unable to prepare browser sign-in"
        );
    }
    request["registration"] = json!("register");
    assert_invalid_arguments(
        &state,
        "prepare_sso_login",
        request,
        "Invalid arguments: invalid type: string \"register\", expected a boolean",
    )
    .await;
    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn sso_attempt_commands_cancel_before_exchange_and_reject_legacy_requests() {
    let (state, data_dir) = test_state("sso-attempt-contract");
    let attempt = dispatch(&state, "begin_sso_login", Value::Null)
        .await
        .expect("begin attempt");
    assert!(attempt.as_str().is_some_and(|id| !id.is_empty()));
    assert_eq!(
        dispatch(&state, "cancel_sso_login", json!({ "attemptId": attempt }))
            .await
            .expect("cancel attempt"),
        Value::Null
    );
    assert_eq!(
        dispatch(
            &state,
            LOGIN_SSO_TOKEN,
            json!({
                "attemptId": attempt, "homeserverUrl": "https://example.org", "loginToken": "unused"
            })
        )
        .await
        .expect("cancelled exchange"),
        json!("Cancelled")
    );
    assert_invalid_arguments(
        &state,
        LOGIN_SSO_TOKEN,
        json!({
            "homeserverUrl": "https://example.org", "loginToken": "unused"
        }),
        "Invalid arguments: missing field `attemptId`",
    )
    .await;
    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

struct CommandCase {
    command: &'static str,
    object_args: Value,
    positional_args: Value,
    arity: usize,
    first_field: &'static str,
    snake_case_field: Option<&'static str>,
    handler_error_kind: &'static str,
    handler_error_message: &'static str,
}

fn command_cases() -> [CommandCase; 8] {
    [
        CommandCase {
            command: PROBE_HOMESERVER,
            object_args: json!({ "url": "not a URL" }),
            positional_args: json!(["not a URL"]),
            arity: 1,
            first_field: "url",
            snake_case_field: None,
            handler_error_kind: "Other",
            handler_error_message: "Failed to probe homeserver",
        },
        CommandCase {
            command: LOGIN_PASSWORD,
            object_args: json!({
                "homeserverUrl": "not a URL",
                "username": "alice",
                "password": "secret"
            }),
            positional_args: json!(["not a URL", "alice", "secret"]),
            arity: 3,
            first_field: "homeserverUrl",
            snake_case_field: Some("homeserver_url"),
            handler_error_kind: "Other",
            handler_error_message: "Login failed",
        },
        CommandCase {
            command: LOGIN_SSO_TOKEN,
            object_args: json!({
                "attemptId": "fixture-attempt",
                "homeserverUrl": "not a URL",
                "loginToken": "token"
            }),
            positional_args: json!(["fixture-attempt", "not a URL", "token"]),
            arity: 3,
            first_field: "attemptId",
            snake_case_field: Some("attempt_id"),
            handler_error_kind: "Other",
            handler_error_message: "Login failed",
        },
        CommandCase {
            command: REQUEST_PASSWORD_RESET_EMAIL,
            object_args: json!({
                "homeserverUrl": "not a URL",
                "email": "alice@example.org",
                "clientSecret": "secret_1",
                "sendAttempt": 0
            }),
            positional_args: json!(["not a URL", "alice@example.org", "secret_1", 0]),
            arity: 4,
            first_field: "homeserverUrl",
            snake_case_field: Some("homeserver_url"),
            handler_error_kind: "Other",
            handler_error_message: "Failed to send password reset email",
        },
        CommandCase {
            command: RESET_PASSWORD_WITH_EMAIL_TOKEN,
            object_args: json!({
                "homeserverUrl": "not a URL",
                "newPassword": "new-secret",
                "clientSecret": "secret_1",
                "sid": "sid_1"
            }),
            positional_args: json!(["not a URL", "new-secret", "secret_1", "sid_1"]),
            arity: 4,
            first_field: "homeserverUrl",
            snake_case_field: Some("homeserver_url"),
            handler_error_kind: "Other",
            handler_error_message: "Failed to reset password",
        },
        CommandCase {
            command: SUBMIT_PASSWORD_RESET_TOKEN,
            object_args: json!({
                "submitUrl": "not a URL",
                "clientSecret": "secret_1",
                "sid": "sid_1",
                "token": "token"
            }),
            positional_args: json!(["not a URL", "secret_1", "sid_1", "token"]),
            arity: 4,
            first_field: "submitUrl",
            snake_case_field: Some("submit_url"),
            handler_error_kind: "Other",
            handler_error_message: "Failed to validate password reset token",
        },
        CommandCase {
            command: CHANGE_PASSWORD,
            object_args: json!({
                "clientId": "missing-client",
                "currentPassword": "current-secret",
                "newPassword": "new-secret"
            }),
            positional_args: json!(["missing-client", "current-secret", "new-secret"]),
            arity: 3,
            first_field: "clientId",
            snake_case_field: Some("client_id"),
            handler_error_kind: "ClientNotFound",
            handler_error_message: "Client not found: missing-client",
        },
        CommandCase {
            command: LOGOUT,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client"]),
            arity: 1,
            first_field: "clientId",
            snake_case_field: Some("client_id"),
            handler_error_kind: "Other",
            handler_error_message: "Logout failed",
        },
    ]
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

async fn assert_handler_error(state: &Arc<AppState>, case: &CommandCase, mut args: Value) {
    if case.command == LOGIN_SSO_TOKEN {
        let attempt_id = state.app.clients().begin_sso_login();
        match &mut args {
            Value::Object(fields) => {
                fields.insert("attemptId".to_owned(), json!(attempt_id));
            }
            Value::Array(fields) => {
                fields[0] = json!(attempt_id);
            }
            _ => panic!("SSO handler fixture must contain arguments"),
        }
    }
    let error = dispatch(state, case.command, args)
        .await
        .expect_err("valid arguments should reach the deterministic handler failure");
    assert_eq!(
        serialized_error(error),
        expected_error(case.handler_error_kind, case.handler_error_message),
        "{}",
        case.command
    );
}

async fn assert_invalid_arguments(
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
    let (state, data_dir) = test_state("auth-command-contract");

    for case in command_cases() {
        assert_handler_error(&state, &case, case.object_args.clone()).await;
        assert_handler_error(&state, &case, case.positional_args.clone()).await;

        let mut with_unknown = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        with_unknown.insert("unknownField".to_owned(), json!(true));
        assert_handler_error(&state, &case, Value::Object(with_unknown)).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn no_argument_commands_ignore_every_json_shape() {
    let (state, data_dir) = test_state("auth-no-argument-contract");

    for args in [
        Value::Null,
        json!(true),
        json!(42),
        json!("ignored"),
        json!(["ignored"]),
        json!([true]),
        json!({ "currentlyIgnored": true }),
    ] {
        assert_eq!(
            dispatch(&state, IS_LOGGED_IN, args.clone())
                .await
                .expect("login-state query should ignore arguments"),
            json!(false)
        );
        assert_eq!(
            dispatch(&state, RESTORE_SESSIONS, args)
                .await
                .expect("session restoration should ignore arguments"),
            json!([])
        );
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn restore_status_distinguishes_unreadable_manifest_from_signed_out() -> anyhow::Result<()> {
    let (state, data_dir) = test_state("auth-restore-status");
    let status = json!({ "includeStatus": true });
    assert_eq!(
        dispatch(&state, RESTORE_SESSIONS, status.clone()).await?,
        json!({ "client_ids": [], "needs_retry": false, "soft_logout_client_ids": [] })
    );
    std::fs::write(data_dir.join("sessions.json"), "{corrupt")?;
    assert_eq!(
        dispatch(&state, RESTORE_SESSIONS, status).await?,
        json!({ "client_ids": [], "needs_retry": true, "soft_logout_client_ids": [] })
    );
    let error = dispatch(&state, RESTORE_SESSIONS, Value::Null)
        .await
        .expect_err("legacy failure");
    assert!(matches!(error.kind, ErrorKind::Storage));
    assert_eq!(std::fs::read(data_dir.join("sessions.json"))?, b"{corrupt");
    drop(state);
    std::fs::remove_dir_all(data_dir)?;
    Ok(())
}

#[tokio::test]
async fn change_password_preserves_validation_order_and_unsanitized_errors() {
    let (state, data_dir) = test_state("auth-change-password-contract");

    for (args, expected_kind, expected_message) in [
        (
            json!({
                "clientId": "missing-client",
                "currentPassword": "",
                "newPassword": "new-secret"
            }),
            "Other",
            "Current password is required",
        ),
        (
            json!({
                "clientId": "missing-client",
                "currentPassword": "current-secret",
                "newPassword": ""
            }),
            "Other",
            "New password is required",
        ),
        (
            json!({
                "clientId": "missing-client",
                "currentPassword": "current-secret",
                "newPassword": "new-secret"
            }),
            "ClientNotFound",
            "Client not found: missing-client",
        ),
        (
            json!(["missing-client", "", "new-secret"]),
            "Other",
            "Current password is required",
        ),
        (
            json!(["missing-client", "current-secret", ""]),
            "Other",
            "New password is required",
        ),
    ] {
        let error = dispatch(&state, CHANGE_PASSWORD, args)
            .await
            .expect_err("password validation should fail deterministically");
        assert_eq!(
            serialized_error(error),
            expected_error(expected_kind, expected_message)
        );
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
