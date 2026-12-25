use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

pub(super) use super::test_state;
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod cases;
mod diagnostics;
mod options;
mod serialization;
mod validation_order;
mod wire_diffs;
mod wire_types;

use cases::command_cases;

pub(super) const FETCH_REPLY_DETAILS: &str = "fetch_reply_details";
pub(super) const OPEN_ROOM_TIMELINE: &str = "open_room_timeline";
pub(super) const OPEN_ROOM_TIMELINE_AROUND_EVENT: &str = "open_room_timeline_around_event";
pub(super) const CLOSE_ROOM_TIMELINE: &str = "close_room_timeline";
pub(super) const UNSUBSCRIBE: &str = "unsubscribe";
pub(super) const PAGINATE_BACKWARD: &str = "paginate_backward";
pub(super) const PAGINATE_FORWARD: &str = "paginate_forward";
pub(super) const TOGGLE_REACTION: &str = "toggle_reaction";
pub(super) const SEND_TYPING_NOTICE: &str = "send_typing_notice";
pub(super) const SEND_FULLY_READ_MARKER: &str = "send_fully_read_marker";
pub(super) const GET_ROOM_MEMBERS: &str = "get_room_members";
pub(super) const GET_ROOM_VOICE_PARTICIPANTS: &str = "get_room_voice_participants";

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
    pub(super) outcome: ExpectedOutcome,
}

impl CommandCase {
    pub(super) fn new(
        command: &'static str,
        object_args: Value,
        positional_args: Value,
        outcome: ExpectedOutcome,
    ) -> Self {
        Self {
            command,
            object_args,
            positional_args,
            outcome,
        }
    }
}

pub(super) const fn error(kind: &'static str, message: &'static str) -> ExpectedOutcome {
    ExpectedOutcome::Error { kind, message }
}

pub(super) fn success(value: Value) -> ExpectedOutcome {
    ExpectedOutcome::Success(value)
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
            let actual = dispatch(state, command, args)
                .await
                .expect_err("valid arguments should reach the deterministic handler failure");
            assert_eq!(
                serialized_error(actual),
                expected_error(kind, message),
                "{command}"
            );
        }
        ExpectedOutcome::Success(expected) => {
            let actual = dispatch(state, command, args)
                .await
                .expect("valid arguments should preserve the deterministic success");
            assert_eq!(&actual, expected, "{command}");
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
        "{command}: {error:?}"
    );
    assert_eq!(error.message, expected_message, "{command}");
}

#[tokio::test]
async fn commands_preserve_object_positional_unknown_and_handler_outcomes() {
    let (state, data_dir) = test_state("timeline-command-contract");
    let cases = command_cases();
    assert_eq!(cases.len(), 12, "every Timeline route needs a fixture");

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
        if case.command == SEND_FULLY_READ_MARKER {
            let err = dispatch(&state, case.command, Value::Object(with_unknown))
                .await
                .expect_err("send_fully_read_marker must reject unknown object fields");
            assert!(
                matches!(err.kind, ErrorKind::InvalidArguments),
                "{}: {err:?}",
                case.command
            );
        } else {
            assert_outcome(
                &state,
                case.command,
                Value::Object(with_unknown),
                &case.outcome,
            )
            .await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
