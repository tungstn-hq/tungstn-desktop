//! Deterministic handler validation-order coverage for Timeline commands.

use serde_json::json;

use super::{
    CLOSE_ROOM_TIMELINE, FETCH_REPLY_DETAILS, GET_ROOM_MEMBERS, GET_ROOM_VOICE_PARTICIPANTS,
    OPEN_ROOM_TIMELINE, OPEN_ROOM_TIMELINE_AROUND_EVENT, PAGINATE_BACKWARD, PAGINATE_FORWARD,
    SEND_FULLY_READ_MARKER, SEND_TYPING_NOTICE, TOGGLE_REACTION, UNSUBSCRIBE, assert_outcome,
    error, success, test_state,
};

#[tokio::test]
async fn visible_room_lookup_precedes_client_and_identifier_validation() {
    let (state, data_dir) = test_state("timeline-visible-room-lookup-order");
    let expected = error("RoomNotFound", "Room not found");

    for (command, args) in [
        (
            SEND_FULLY_READ_MARKER,
            json!({
                "clientId": "missing-client",
                "roomId": "not-a-room-id",
                "eventId": "not-an-event-id"
            }),
        ),
        (
            "mark_room_as_read",
            json!({
                "clientId": "missing-client",
                "roomId": "not-a-room-id",
                "receiptType": "m.read.private"
            }),
        ),
        (
            "set_room_marked_unread",
            json!({
                "clientId": "missing-client",
                "roomId": "not-a-room-id",
                "unread": true
            }),
        ),
        (
            "get_event_read_receipts",
            json!({
                "view": {
                    "clientId": "missing-client",
                    "roomId": "not-a-room-id",
                    "scope": { "kind": "room" }
                },
                "generation": 1,
                "eventId": "not-an-event-id"
            }),
        ),
        (
            GET_ROOM_MEMBERS,
            json!({ "clientId": "missing-client", "roomId": "not-a-room-id" }),
        ),
        (
            GET_ROOM_VOICE_PARTICIPANTS,
            json!({ "clientId": "missing-client", "roomId": "not-a-room-id" }),
        ),
    ] {
        assert_outcome(&state, command, args, &expected).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn opening_a_timeline_resolves_the_client_before_matrix_identifiers() {
    let (state, data_dir) = test_state("timeline-client-lookup-order");
    let expected = error("ClientNotFound", "Client not found");

    assert_outcome(
        &state,
        OPEN_ROOM_TIMELINE,
        json!({ "clientId": "missing-client", "roomId": "not-a-room-id" }),
        &expected,
    )
    .await;
    assert_outcome(
        &state,
        OPEN_ROOM_TIMELINE_AROUND_EVENT,
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "eventId": "not-an-event-id",
            "numContextEvents": 0
        }),
        &expected,
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn timeline_manager_lookup_precedes_event_and_room_id_validation() {
    let (state, data_dir) = test_state("timeline-manager-lookup-order");
    let pagination_error = error("RoomNotFound", "Failed to load more messages");

    for command in [PAGINATE_BACKWARD, PAGINATE_FORWARD] {
        assert_outcome(
            &state,
            command,
            json!({
                "clientId": "missing-client",
                "roomId": "not-a-room-id",
                "options": null
            }),
            &pagination_error,
        )
        .await;
    }

    assert_outcome(
        &state,
        FETCH_REPLY_DETAILS,
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "replyingEventId": "not-an-event-id"
        }),
        &error("RoomNotFound", "Failed to fetch reply details"),
    )
    .await;

    let reaction_error = error("Other", "Failed to toggle reaction");
    assert_outcome(
        &state,
        TOGGLE_REACTION,
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "eventId": "not-an-event-id",
            "key": ""
        }),
        &reaction_error,
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn best_effort_lifecycle_commands_preserve_their_legacy_success_policy() {
    let (state, data_dir) = test_state("timeline-best-effort-lifecycle");
    let unit = success(json!(null));

    assert_outcome(
        &state,
        CLOSE_ROOM_TIMELINE,
        json!({ "clientId": "missing-client", "roomId": "not-a-room-id" }),
        &unit,
    )
    .await;
    assert_outcome(
        &state,
        SEND_TYPING_NOTICE,
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "typing": true
        }),
        &unit,
    )
    .await;
    assert_outcome(
        &state,
        UNSUBSCRIBE,
        json!({ "subscriptionId": "00000000-0000-0000-0000-000000000000" }),
        &unit,
    )
    .await;

    let invalid = error("InvalidArguments", "Invalid subscription ID");
    assert_outcome(
        &state,
        UNSUBSCRIBE,
        json!({ "subscriptionId": "not-a-subscription-id" }),
        &invalid,
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn get_event_read_receipts_rejects_unknown_fields_and_invalid_payloads() {
    use super::dispatch;
    use tungstn_ipc_types::ErrorKind;

    let (state, data_dir) = test_state("timeline-get-event-read-receipts-contract");

    for invalid_args in [
        // Unknown top-level JSON field must be rejected (`deny_unknown_fields`).
        json!({
            "view": {
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "scope": { "kind": "room" }
            },
            "generation": 1,
            "eventId": "$ev:example.org",
            "extraField": true
        }),
        // Missing required `generation`.
        json!({
            "view": {
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "scope": { "kind": "room" }
            },
            "eventId": "$ev:example.org"
        }),
        // Negative offset rejected at deserialization.
        json!({
            "view": {
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "scope": { "kind": "room" }
            },
            "generation": 1,
            "eventId": "$ev:example.org",
            "offset": -1
        }),
    ] {
        let err = dispatch(&state, "get_event_read_receipts", invalid_args)
            .await
            .expect_err("invalid get_event_read_receipts payload must fail");
        assert!(
            matches!(err.kind, ErrorKind::InvalidArguments),
            "expected InvalidArguments, got {err:?}"
        );
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
