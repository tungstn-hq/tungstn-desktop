use serde_json::{Value, json};

use super::{
    PROBE_HOMESERVER, REQUEST_PASSWORD_RESET_EMAIL, assert_invalid_arguments, command_cases,
    test_state,
};

#[tokio::test]
async fn request_dtos_preserve_anonymous_struct_diagnostics() {
    let (state, data_dir) = test_state("auth-request-contract");

    for case in command_cases() {
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        )
        .await;

        let mut missing_field = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        let value = missing_field
            .remove(case.first_field)
            .expect("fixture should contain its first field");
        if let Some(snake_case_field) = case.snake_case_field {
            missing_field.insert(snake_case_field.to_owned(), value);
        }
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Object(missing_field),
            &format!("Invalid arguments: missing field `{}`", case.first_field),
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
async fn request_fields_preserve_string_and_unsigned_integer_diagnostics() {
    let (state, data_dir) = test_state("auth-field-contract");

    for (command, args, expected_message) in [
        (
            PROBE_HOMESERVER,
            json!({ "url": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            REQUEST_PASSWORD_RESET_EMAIL,
            json!({
                "homeserverUrl": "not a URL",
                "email": "alice@example.org",
                "clientSecret": "secret_1",
                "sendAttempt": -1
            }),
            "Invalid arguments: invalid value: integer `-1`, expected u32",
        ),
        (
            REQUEST_PASSWORD_RESET_EMAIL,
            json!({
                "homeserverUrl": "not a URL",
                "email": "alice@example.org",
                "clientSecret": "secret_1",
                "sendAttempt": 4_294_967_296_u64
            }),
            "Invalid arguments: invalid value: integer `4294967296`, expected u32",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    for (args, expected_message) in [
        (
            json!(true),
            "Invalid arguments: invalid type: boolean `true`, expected struct A",
        ),
        (
            json!(42),
            "Invalid arguments: invalid type: integer `42`, expected struct A",
        ),
        (
            json!("ignored"),
            "Invalid arguments: invalid type: string \"ignored\", expected struct A",
        ),
    ] {
        assert_invalid_arguments(&state, PROBE_HOMESERVER, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
