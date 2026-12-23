use serde_json::{Value, json};

use super::{assert_invalid_arguments, command_cases, test_state};

mod fields;

#[tokio::test]
async fn every_request_identity_preserves_top_level_scalar_diagnostics() {
    let (state, data_dir) = test_state("room-emoticon-scalar-contract");

    for case in command_cases() {
        for (args, value_name) in [
            (Value::Null, "null"),
            (json!(true), "boolean `true`"),
            (json!(42), "integer `42`"),
            (json!("ignored"), "string \"ignored\""),
        ] {
            assert_invalid_arguments(
                &state,
                case.command,
                args,
                &format!(
                    "Invalid arguments: invalid type: {value_name}, expected struct {}",
                    case.dto_name
                ),
            )
            .await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn every_request_identity_preserves_positional_under_and_over_bounds() {
    let (state, data_dir) = test_state("room-emoticon-arity-contract");

    for case in command_cases() {
        let full_args = case
            .positional_args
            .as_array()
            .expect("fixture should be positional");
        assert_eq!(full_args.len(), case.max_arity, "{}", case.command);

        let underlength = full_args[..case.min_arity - 1].to_vec();
        let element_suffix = if case.max_arity == 1 {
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
                case.min_arity - 1,
                case.dto_name,
                case.max_arity
            ),
        )
        .await;

        let mut overlength = full_args.clone();
        overlength.push(json!("extra"));
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Array(overlength),
            &format!(
                "Invalid arguments: invalid length {}, expected fewer elements in array",
                case.max_arity + 1
            ),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn every_request_preserves_client_id_missing_and_snake_lookalike_diagnostics() {
    let (state, data_dir) = test_state("room-emoticon-client-field-contract");

    for case in command_cases() {
        let mut args = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        let client_id = args
            .remove("clientId")
            .expect("fixture should contain clientId");
        args.insert("client_id".to_owned(), client_id);
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Object(args),
            "Invalid arguments: missing field `clientId`",
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
