use serde_json::{Value, json};

use super::{
    CREATE_ACCOUNT_EMOTICON, CREATE_ACCOUNT_EMOTICON_PACK, GET_ACCOUNT_EMOTICON_STATE,
    UPDATE_ACCOUNT_EMOTICON, UPDATE_ACCOUNT_EMOTICON_PACK, assert_invalid_arguments, command_cases,
    test_state,
};

#[tokio::test]
async fn request_dtos_preserve_concrete_names_and_arity_diagnostics() {
    let (state, data_dir) = test_state("account-emoticon-request-contract");

    for case in command_cases() {
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Null,
            &format!(
                "Invalid arguments: invalid type: null, expected struct {}",
                case.dto_name
            ),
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
                "Invalid arguments: invalid length {}, expected struct {} with {} {element_suffix}",
                case.arity - 1,
                case.dto_name,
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
async fn anonymous_and_named_dtos_preserve_top_level_scalar_diagnostics() {
    let (state, data_dir) = test_state("account-emoticon-scalar-contract");

    for (command, args, dto_name) in [
        (GET_ACCOUNT_EMOTICON_STATE, json!(true), "A"),
        (GET_ACCOUNT_EMOTICON_STATE, json!(42), "A"),
        (GET_ACCOUNT_EMOTICON_STATE, json!("ignored"), "A"),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!(true),
            "UpdateAccountEmoticonRequest",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!("ignored"),
            "UpdateAccountEmoticonRequest",
        ),
    ] {
        let type_name = match &args {
            Value::Bool(true) => "boolean `true`".to_owned(),
            Value::Number(value) => format!("integer `{value}`"),
            Value::String(value) => format!("string \"{value}\""),
            _ => unreachable!("fixture should be a scalar"),
        };
        assert_invalid_arguments(
            &state,
            command,
            args,
            &format!("Invalid arguments: invalid type: {type_name}, expected struct {dto_name}"),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn camel_case_fields_preserve_exact_missing_and_snake_case_diagnostics() {
    let (state, data_dir) = test_state("account-emoticon-field-name-contract");

    for (command, args, expected_field) in [
        (
            CREATE_ACCOUNT_EMOTICON_PACK,
            json!({ "clientId": "missing-client", "usage": "Emoji" }),
            "name",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON_PACK,
            json!({
                "clientId": "missing-client",
                "state_key": "pack",
                "name": "Pack",
                "usage": "Emoji"
            }),
            "stateKey",
        ),
        (
            CREATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "state_key": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": [],
                "mimeType": "image/png"
            }),
            "stateKey",
        ),
        (
            CREATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": []
            }),
            "mimeType",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "previous_shortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
            "previousShortcode",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "state_key": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
            "stateKey",
        ),
    ] {
        assert_invalid_arguments(
            &state,
            command,
            args,
            &format!("Invalid arguments: missing field `{expected_field}`"),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn usage_fields_preserve_exact_invalid_variant_diagnostics() {
    let (state, data_dir) = test_state("account-emoticon-usage-diagnostic-contract");
    const EXPECTED: &str = "Invalid arguments: unknown variant `emoji`, expected one of `Emoji`, `Sticker`, `All`, `Inherit`";

    for (command, args) in [
        (
            CREATE_ACCOUNT_EMOTICON_PACK,
            json!({
                "clientId": "missing-client",
                "name": "Pack",
                "usage": "emoji"
            }),
        ),
        (
            UPDATE_ACCOUNT_EMOTICON_PACK,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "name": "Pack",
                "usage": "emoji"
            }),
        ),
        (
            CREATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "emoji",
                "data": [],
                "mimeType": "image/png"
            }),
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "emoji"
            }),
        ),
    ] {
        assert_invalid_arguments(&state, command, args, EXPECTED).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn byte_fields_preserve_sequence_and_u8_diagnostics() {
    let (state, data_dir) = test_state("account-emoticon-byte-contract");

    for (command, args, expected_message) in [
        (
            CREATE_ACCOUNT_EMOTICON_PACK,
            json!({
                "clientId": "missing-client",
                "name": "Pack",
                "usage": "Emoji",
                "avatarBytes": "AP8="
            }),
            "Invalid arguments: invalid type: string \"AP8=\", expected a sequence",
        ),
        (
            CREATE_ACCOUNT_EMOTICON_PACK,
            json!({
                "clientId": "missing-client",
                "name": "Pack",
                "usage": "Emoji",
                "avatarBytes": [256]
            }),
            "Invalid arguments: invalid value: integer `256`, expected u8",
        ),
        (
            CREATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": [-1],
                "mimeType": "image/png"
            }),
            "Invalid arguments: invalid value: integer `-1`, expected u8",
        ),
        (
            CREATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": "AP8=",
                "mimeType": "image/png"
            }),
            "Invalid arguments: invalid type: string \"AP8=\", expected a sequence",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": [0, 256]
            }),
            "Invalid arguments: invalid value: integer `256`, expected u8",
        ),
        (
            UPDATE_ACCOUNT_EMOTICON,
            json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji",
                "mimeType": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
