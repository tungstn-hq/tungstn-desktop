use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::profile::routing::{
    EAGERLY_CACHE_ROOM_EMOJI, GET_EMOJI_CACHE_STATS, RUN_EMOJI_REPAIR_WORKER,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod diagnostics;
mod serialization;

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
        .expect_err("valid arguments should reach a deterministic empty-state failure");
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
async fn cache_stats_accepts_and_discards_every_json_argument_shape() {
    let (state, data_dir) = test_state("emoji-cache-stats-argument-contract");
    let expected = json!({
        "cached_count": 0,
        "total_size_bytes": 0
    });

    for args in [
        Value::Null,
        json!(true),
        json!(42),
        json!("ignored"),
        json!([]),
        json!(["ignored"]),
        json!({}),
        json!({ "currentlyIgnored": true }),
    ] {
        let response = dispatch(&state, GET_EMOJI_CACHE_STATS, args)
            .await
            .expect("cache stats should ignore every JSON argument shape");
        assert_eq!(response, expected);
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn eager_cache_preserves_object_positional_unknown_and_handler_error_contracts() {
    let (state, data_dir) = test_state("eager-emoji-cache-command-contract");
    let object_args = json!({
        "clientId": "missing-client",
        "roomId": "!room:example.org"
    });

    assert_handler_error(
        &state,
        EAGERLY_CACHE_ROOM_EMOJI,
        object_args.clone(),
        "Failed to cache room emoji",
    )
    .await;
    assert_handler_error(
        &state,
        EAGERLY_CACHE_ROOM_EMOJI,
        json!(["missing-client", "!room:example.org"]),
        "Failed to cache room emoji",
    )
    .await;

    let mut with_unknown = object_args
        .as_object()
        .expect("fixture should be an object")
        .clone();
    with_unknown.insert("unknownField".to_owned(), json!(true));
    assert_handler_error(
        &state,
        EAGERLY_CACHE_ROOM_EMOJI,
        Value::Object(with_unknown),
        "Failed to cache room emoji",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn repair_worker_preserves_option_and_empty_state_behavior() {
    let (state, data_dir) = test_state("emoji-repair-option-contract");
    let expected = json!({
        "claimed_count": 0,
        "published_count": 0,
        "failed_count": 0,
        "skipped_count": 0
    });

    for args in [
        json!({}),
        json!({ "clientId": null }),
        json!({ "unknownField": true }),
        json!({ "client_id": "missing-client" }),
        json!([null]),
    ] {
        let response = dispatch(&state, RUN_EMOJI_REPAIR_WORKER, args)
            .await
            .expect("None should run over the empty client set without session work");
        assert_eq!(response, expected);
    }

    for args in [
        json!({ "clientId": "missing-client" }),
        json!({ "clientId": "", "unknownField": true }),
        json!(["missing-client"]),
    ] {
        assert_handler_error(
            &state,
            RUN_EMOJI_REPAIR_WORKER,
            args,
            "Failed to run emoji repair worker",
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn missing_client_lookup_precedes_room_id_validation() {
    let (state, data_dir) = test_state("eager-emoji-cache-validation-order");

    assert_handler_error(
        &state,
        EAGERLY_CACHE_ROOM_EMOJI,
        json!({
            "clientId": "missing-client",
            "roomId": "not a Matrix room ID"
        }),
        "Failed to cache room emoji",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
