use serde_json::{Value, json};

use super::{
    GET_USER_PROFILE, SET_AVATAR, SET_DISPLAY_NAME, SET_PROFILE_BIO, SET_PROFILE_STATUS,
    assert_invalid_arguments, command_cases, test_state,
};

#[tokio::test]
async fn request_dtos_preserve_anonymous_struct_and_arity_diagnostics() {
    let (state, data_dir) = test_state("profile-request-contract");

    for case in command_cases() {
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        )
        .await;

        let mut snake_case = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        let client_id = snake_case
            .remove("clientId")
            .expect("fixture should contain clientId");
        snake_case.insert("client_id".to_owned(), client_id);
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Object(snake_case),
            "Invalid arguments: missing field `clientId`",
        )
        .await;

        let mut underlength = case
            .positional_args
            .as_array()
            .expect("fixture should be positional")
            .clone();
        assert_eq!(underlength.len(), case.arity, "{}", case.command);
        underlength.pop();
        let element_suffix = if case.arity == 1 {
            "element"
        } else {
            "elements"
        };
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Array(underlength),
            &format!(
                "Invalid arguments: invalid length {}, expected struct A with {} {element_suffix}",
                case.arity - 1,
                case.arity
            ),
        )
        .await;

        let mut overlength = case
            .positional_args
            .as_array()
            .expect("fixture should be positional")
            .clone();
        overlength.push(json!("extra"));
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Array(overlength),
            &format!(
                "Invalid arguments: invalid length {}, expected fewer elements in array",
                case.arity + 1
            ),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn required_map_fields_preserve_exact_missing_diagnostics() {
    let (state, data_dir) = test_state("profile-missing-field-contract");

    for (command, args, expected_message) in [
        (
            SET_DISPLAY_NAME,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `displayName`",
        ),
        (
            SET_DISPLAY_NAME,
            json!({
                "clientId": "missing-client",
                "display_name": "Alice"
            }),
            "Invalid arguments: missing field `displayName`",
        ),
        (
            SET_AVATAR,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `avatarBytes`",
        ),
        (
            SET_AVATAR,
            json!({
                "clientId": "missing-client",
                "avatar_bytes": [0, 1],
                "mimeType": "image/png"
            }),
            "Invalid arguments: missing field `avatarBytes`",
        ),
        (
            SET_AVATAR,
            json!({
                "clientId": "missing-client",
                "avatarBytes": [0, 1]
            }),
            "Invalid arguments: missing field `mimeType`",
        ),
        (
            SET_AVATAR,
            json!({
                "clientId": "missing-client",
                "avatarBytes": [0, 1],
                "mime_type": "image/png"
            }),
            "Invalid arguments: missing field `mimeType`",
        ),
        (
            GET_USER_PROFILE,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `userId`",
        ),
        (
            GET_USER_PROFILE,
            json!({
                "clientId": "missing-client",
                "user_id": "@alice:example.org"
            }),
            "Invalid arguments: missing field `userId`",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn scalar_string_and_optional_fields_preserve_exact_diagnostics() {
    let (state, data_dir) = test_state("profile-field-contract");

    for (command, args, expected_message) in [
        (
            SET_DISPLAY_NAME,
            json!(true),
            "Invalid arguments: invalid type: boolean `true`, expected struct A",
        ),
        (
            SET_DISPLAY_NAME,
            json!(42),
            "Invalid arguments: invalid type: integer `42`, expected struct A",
        ),
        (
            SET_DISPLAY_NAME,
            json!("ignored"),
            "Invalid arguments: invalid type: string \"ignored\", expected struct A",
        ),
        (
            SET_DISPLAY_NAME,
            json!({ "clientId": 42, "displayName": "Alice" }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            SET_DISPLAY_NAME,
            json!({ "clientId": "missing-client", "displayName": false }),
            "Invalid arguments: invalid type: boolean `false`, expected a string",
        ),
        (
            SET_PROFILE_STATUS,
            json!({ "clientId": "missing-client", "status": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            SET_PROFILE_BIO,
            json!({ "clientId": "missing-client", "bio": false }),
            "Invalid arguments: invalid type: boolean `false`, expected a string",
        ),
        (
            GET_USER_PROFILE,
            json!({ "clientId": "missing-client", "userId": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn avatar_bytes_preserve_sequence_and_u8_diagnostics() {
    let (state, data_dir) = test_state("profile-avatar-byte-contract");

    for (args, expected_message) in [
        (
            json!({
                "clientId": "missing-client",
                "avatarBytes": "AP8=",
                "mimeType": "image/png"
            }),
            "Invalid arguments: invalid type: string \"AP8=\", expected a sequence",
        ),
        (
            json!({
                "clientId": "missing-client",
                "avatarBytes": [0, 256],
                "mimeType": "image/png"
            }),
            "Invalid arguments: invalid value: integer `256`, expected u8",
        ),
        (
            json!({
                "clientId": "missing-client",
                "avatarBytes": [-1],
                "mimeType": "image/png"
            }),
            "Invalid arguments: invalid value: integer `-1`, expected u8",
        ),
        (
            json!({
                "clientId": "missing-client",
                "avatarBytes": [0],
                "mimeType": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, SET_AVATAR, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
