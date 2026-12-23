use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_core::search::SearchResponse;
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::search::routing::{
    CANCEL_SEARCH_INDEX_JOB, GET_SEARCH_INDEX_STATUS, REBUILD_SEARCH_INDEX, SEARCH_MESSAGES,
    SEARCH_MESSAGES_NEXT,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod hydration;
mod serialization;

async fn assert_missing_client(state: &Arc<AppState>, command: &str, args: Value) {
    let error = dispatch(state, command, args)
        .await
        .expect_err("known missing client should fail after decoding");
    assert!(
        matches!(error.kind, ErrorKind::ClientNotFound),
        "{command} returned {error:?}"
    );
    assert_eq!(error.message, "Client not found", "{command}");
}

#[tokio::test]
async fn commands_preserve_decode_error_and_response_contracts() {
    let (state, data_dir) = test_state("search-command-contract");

    for (command, args) in [
        (
            SEARCH_MESSAGES,
            json!({
                "clientId": "missing-client",
                "query": "needle",
                "scope": { "kind": "all" },
                "limit": 20,
                "unknownField": true
            }),
        ),
        (
            SEARCH_MESSAGES,
            json!({
                "clientId": "missing-client",
                "query": "needle",
                "scope": { "kind": "room", "roomId": "!room:example.org" },
                "limit": 20,
                "unknownField": true
            }),
        ),
        (
            SEARCH_MESSAGES_NEXT,
            json!({
                "clientId": "missing-client",
                "searchHandle": "handle",
                "unknownField": true
            }),
        ),
        (
            GET_SEARCH_INDEX_STATUS,
            json!({ "clientId": "missing-client", "unknownField": true }),
        ),
        (
            REBUILD_SEARCH_INDEX,
            json!({
                "clientId": "missing-client",
                "roomIds": null,
                "unknownField": true
            }),
        ),
        (
            REBUILD_SEARCH_INDEX,
            json!({
                "clientId": "missing-client",
                "roomIds": ["!room:example.org"],
                "unknownField": true
            }),
        ),
        (
            CANCEL_SEARCH_INDEX_JOB,
            json!({
                "clientId": "missing-client",
                "jobId": "job",
                "unknownField": true
            }),
        ),
    ] {
        assert_missing_client(&state, command, args).await;
    }

    for (command, args) in [
        (
            SEARCH_MESSAGES,
            json!(["missing-client", "needle", { "kind": "all" }, 20]),
        ),
        (SEARCH_MESSAGES_NEXT, json!(["missing-client", "handle"])),
        (GET_SEARCH_INDEX_STATUS, json!(["missing-client"])),
        (REBUILD_SEARCH_INDEX, json!(["missing-client", null])),
        (CANCEL_SEARCH_INDEX_JOB, json!(["missing-client", "job"])),
    ] {
        assert_missing_client(&state, command, args).await;
    }

    for (command, args, expected_message) in [
        (
            SEARCH_MESSAGES,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            SEARCH_MESSAGES,
            json!({
                "client_id": "missing-client",
                "query": "needle",
                "scope": { "kind": "all" },
                "limit": 20
            }),
            "Invalid arguments: missing field `clientId`",
        ),
        (
            SEARCH_MESSAGES,
            json!({
                "clientId": "missing-client",
                "query": 42,
                "scope": { "kind": "all" },
                "limit": 20
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            SEARCH_MESSAGES_NEXT,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            SEARCH_MESSAGES_NEXT,
            json!({ "clientId": "missing-client", "search_handle": "handle" }),
            "Invalid arguments: missing field `searchHandle`",
        ),
        (
            GET_SEARCH_INDEX_STATUS,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            CANCEL_SEARCH_INDEX_JOB,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            CANCEL_SEARCH_INDEX_JOB,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `jobId`",
        ),
        (
            REBUILD_SEARCH_INDEX,
            json!({ "clientId": "missing-client", "roomIds": "!room:example.org" }),
            "Invalid arguments: invalid type: string \"!room:example.org\", expected a sequence",
        ),
        (
            REBUILD_SEARCH_INDEX,
            json!(["missing-client"]),
            "Invalid arguments: invalid length 1, expected struct A with 3 elements",
        ),
        (
            REBUILD_SEARCH_INDEX,
            json!({ "clientId": "missing-client", "includeOlder": "true" }),
            "Invalid arguments: invalid type: string \"true\", expected a boolean",
        ),
    ] {
        let error = dispatch(&state, command, args)
            .await
            .expect_err("invalid search arguments should fail decoding");
        assert!(matches!(error.kind, ErrorKind::InvalidArguments));
        assert_eq!(error.message, expected_message);
    }

    assert_missing_client(
        &state,
        REBUILD_SEARCH_INDEX,
        json!({ "clientId": "missing-client" }),
    )
    .await;

    let response = SearchResponse {
        handle: None,
        results: Vec::new(),
        has_more: false,
        estimated_total: Some(0),
        index_incomplete: false,
        warnings: Vec::new(),
    };
    assert_eq!(
        serde_json::to_value(response).expect("search response should serialize"),
        json!({
            "handle": null,
            "results": [],
            "hasMore": false,
            "estimatedTotal": 0,
            "indexIncomplete": false,
            "warnings": []
        })
    );

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
