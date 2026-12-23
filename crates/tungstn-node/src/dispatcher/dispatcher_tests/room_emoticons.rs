use std::sync::Arc;

use serde_json::{Value, json};

pub(super) use super::test_state;
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod cases;
mod diagnostics;
mod options;
mod serialization;
mod validation_order;

use cases::command_cases;

pub(super) const GET_ROOM_EMOTICON_STATE: &str = "get_room_emoticon_state";
pub(super) const CREATE_ROOM_EMOTICON_PACK: &str = "create_room_emoticon_pack";
pub(super) const UPDATE_ROOM_EMOTICON_PACK: &str = "update_room_emoticon_pack";
pub(super) const DELETE_ROOM_EMOTICON_PACK: &str = "delete_room_emoticon_pack";
pub(super) const CREATE_ROOM_EMOTICON: &str = "create_room_emoticon";
pub(super) const UPDATE_ROOM_EMOTICON: &str = "update_room_emoticon";
pub(super) const DELETE_ROOM_EMOTICON: &str = "delete_room_emoticon";
pub(super) const UPSERT_ROOM_EMOTICON_METADATA: &str = "upsert_room_emoticon_metadata";
pub(super) const DELETE_ROOM_EMOTICON_METADATA: &str = "delete_room_emoticon_metadata";
pub(super) const UPSERT_ROOM_EMOTICON_REPAIR: &str = "upsert_room_emoticon_repair";
pub(super) const DELETE_ROOM_EMOTICON_REPAIR: &str = "delete_room_emoticon_repair";
pub(super) const REQUEST_ROOM_EMOTICON_REPAIR: &str = "request_room_emoticon_repair";
pub(super) const DELETE_ROOM_EMOTICON_REPAIR_REQUEST: &str = "delete_room_emoticon_repair_request";
pub(super) const SYNTHESIZE_ROOM_MISSING_EMOTICON_SIDECARS: &str =
    "synthesize_room_missing_emoticon_sidecars";
pub(super) const PUBLISH_ROOM_REPAIR_LOCATION: &str = "publish_room_repair_location";
pub(super) const RELINK_ROOM_EMOTICON_METADATA: &str = "relink_room_emoticon_metadata";
pub(super) const RECORD_ROOM_EMOTICON_FETCH_FAILURE: &str = "record_room_emoticon_fetch_failure";
pub(super) const RECORD_ROOM_EMOTICON_VALIDATED: &str = "record_room_emoticon_validated";

pub(super) const ROOM_EMOTICON_COMMANDS: [&str; 18] = [
    GET_ROOM_EMOTICON_STATE,
    CREATE_ROOM_EMOTICON_PACK,
    UPDATE_ROOM_EMOTICON_PACK,
    DELETE_ROOM_EMOTICON_PACK,
    CREATE_ROOM_EMOTICON,
    UPDATE_ROOM_EMOTICON,
    DELETE_ROOM_EMOTICON,
    UPSERT_ROOM_EMOTICON_METADATA,
    DELETE_ROOM_EMOTICON_METADATA,
    UPSERT_ROOM_EMOTICON_REPAIR,
    DELETE_ROOM_EMOTICON_REPAIR,
    REQUEST_ROOM_EMOTICON_REPAIR,
    DELETE_ROOM_EMOTICON_REPAIR_REQUEST,
    SYNTHESIZE_ROOM_MISSING_EMOTICON_SIDECARS,
    PUBLISH_ROOM_REPAIR_LOCATION,
    RELINK_ROOM_EMOTICON_METADATA,
    RECORD_ROOM_EMOTICON_FETCH_FAILURE,
    RECORD_ROOM_EMOTICON_VALIDATED,
];

pub(super) enum ExpectedOutcome {
    Error {
        kind: &'static str,
        message: &'static str,
    },
    Success(Value),
}

pub(super) struct CommandCase {
    pub(super) command: &'static str,
    pub(super) object_args: Value,
    pub(super) positional_args: Value,
    pub(super) dto_name: &'static str,
    pub(super) min_arity: usize,
    pub(super) max_arity: usize,
    pub(super) outcome: ExpectedOutcome,
}

pub(super) const fn room_not_found() -> ExpectedOutcome {
    ExpectedOutcome::Error {
        kind: "RoomNotFound",
        message: "Room not found",
    }
}

pub(super) fn unit_success() -> ExpectedOutcome {
    ExpectedOutcome::Success(Value::Null)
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

pub(super) async fn assert_outcome(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
    expected: &ExpectedOutcome,
) {
    match expected {
        ExpectedOutcome::Error { kind, message } => {
            let error = dispatch(state, command, args)
                .await
                .expect_err("valid arguments should reach the deterministic handler outcome");
            assert_eq!(
                serialized_error(error),
                expected_error(kind, message),
                "{command}"
            );
        }
        ExpectedOutcome::Success(expected) => {
            let value = dispatch(state, command, args)
                .await
                .expect("valid arguments should preserve the deterministic success");
            assert_eq!(&value, expected, "{command}");
        }
    }
}

pub(super) async fn assert_invalid_arguments(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
    message: &str,
) {
    let error = dispatch(state, command, args)
        .await
        .expect_err("invalid arguments should fail before the handler");
    assert_eq!(
        serialized_error(error),
        expected_error("InvalidArguments", message),
        "{command}"
    );
}

#[test]
fn cases_preserve_the_exact_legacy_route_set_and_relative_catalog_order() {
    let cases = command_cases();
    let case_commands: Vec<_> = cases.iter().map(|case| case.command).collect();
    assert_eq!(case_commands, ROOM_EMOTICON_COMMANDS);

    let catalog_commands: Vec<_> = crate::command_catalog::CORE_COMMAND_IDS
        .iter()
        .copied()
        .filter(|command| ROOM_EMOTICON_COMMANDS.contains(command))
        .collect();
    assert_eq!(catalog_commands, ROOM_EMOTICON_COMMANDS);
}

#[tokio::test]
async fn commands_preserve_object_positional_unknown_and_handler_outcomes() {
    let (state, data_dir) = test_state("room-emoticon-command-contract");
    let cases = command_cases();
    assert_eq!(
        cases.len(),
        18,
        "every legacy room-emoticon route needs a fixture"
    );

    for case in cases {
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
