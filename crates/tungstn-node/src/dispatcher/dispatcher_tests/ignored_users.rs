use serde_json::{Value, json};
use tungstn_ipc_types::{ErrorKind, IgnoredUsersState};

use super::test_state;
use crate::commands::ignored_users;
use crate::dispatcher::dispatch;

const GET_IGNORED_USERS: &str = ignored_users::routing::GET_IGNORED_USERS;
const IGNORE_USER: &str = ignored_users::routing::IGNORE_USER;
const UNIGNORE_USER: &str = ignored_users::routing::UNIGNORE_USER;
const IS_USER_IGNORED: &str = ignored_users::routing::IS_USER_IGNORED;

#[tokio::test]
async fn commands_preserve_decode_error_and_response_contracts() {
    let (state, data_dir) = test_state("ignored-users-command-contract");

    let get = dispatch(
        &state,
        GET_IGNORED_USERS,
        json!({ "clientId": "missing-client", "unknownField": true }),
    )
    .await
    .expect_err("known missing client should fail after decoding");
    assert!(matches!(get.kind, ErrorKind::Other));
    assert_eq!(get.message, "Failed to load ignored users");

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
        let error = dispatch(&state, GET_IGNORED_USERS, args)
            .await
            .expect_err("invalid get arguments should fail decoding");
        assert!(matches!(error.kind, ErrorKind::InvalidArguments));
        assert_eq!(error.message, expected_message);
    }

    let positional_get = dispatch(&state, GET_IGNORED_USERS, json!(["missing-client"]))
        .await
        .expect_err("positional get arguments remain accepted");
    assert_eq!(positional_get.message, "Failed to load ignored users");

    let is_ignored = dispatch(
        &state,
        IS_USER_IGNORED,
        json!({
            "clientId": "missing-client",
            "userId": "@alice:example.org",
            "unknownField": true
        }),
    )
    .await
    .expect_err("known missing client should fail after two-field decoding");
    assert!(matches!(is_ignored.kind, ErrorKind::Other));
    assert_eq!(is_ignored.message, "Failed to check ignored user");

    for (args, expected_message) in [
        (
            json!({ "clientId": "missing-client", "user_id": "@alice:example.org" }),
            "Invalid arguments: missing field `userId`",
        ),
        (
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            json!({ "clientId": "missing-client", "userId": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        let error = dispatch(&state, IS_USER_IGNORED, args)
            .await
            .expect_err("invalid two-field arguments should fail decoding");
        assert!(matches!(error.kind, ErrorKind::InvalidArguments));
        assert_eq!(error.message, expected_message);
    }

    let positional_is_ignored = dispatch(
        &state,
        IS_USER_IGNORED,
        json!(["missing-client", "@alice:example.org"]),
    )
    .await
    .expect_err("positional two-field arguments remain accepted");
    assert_eq!(
        positional_is_ignored.message,
        "Failed to check ignored user"
    );

    for (command, expected_message) in [
        (IGNORE_USER, "Failed to ignore user"),
        (UNIGNORE_USER, "Failed to unignore user"),
    ] {
        let error = dispatch(
            &state,
            command,
            json!({
                "clientId": "missing-client",
                "userId": "@alice:example.org"
            }),
        )
        .await
        .expect_err("missing client should preserve command-specific context");
        assert!(matches!(error.kind, ErrorKind::Other));
        assert_eq!(error.message, expected_message);
    }

    let response_json = json!({
        "client_id": "client",
        "users": [{
            "client_id": "client",
            "user_id": "@alice:example.org",
            "display_name": "Alice",
            "avatar_url": null
        }]
    });
    let response: IgnoredUsersState = serde_json::from_value(response_json.clone())
        .expect("ignored users state should deserialize");
    assert_eq!(
        serde_json::to_value(response).expect("ignored users state should serialize"),
        response_json
    );

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
