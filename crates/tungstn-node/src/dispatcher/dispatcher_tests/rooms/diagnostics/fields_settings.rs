use serde_json::json;

use super::super::{
    ADD_ROOM_LOCAL_ALIAS, CANCEL_ROOM_JOIN, CREATE_DIRECT_MESSAGE, CREATE_ROOM_ENTRY,
    GET_MY_PROFILE, JOIN_ROOM_BY_ADDRESS, KNOCK_ROOM_BY_ADDRESS, SET_ROOM_CANONICAL_ALIAS,
    SET_ROOM_DIRECTORY_VISIBILITY, SET_ROOM_GUEST_ACCESS, SET_ROOM_HISTORY_VISIBILITY,
    SET_ROOM_JOIN_RULE, SET_ROOM_NOTIFICATION_MODE, SET_ROOM_NOTIFICATION_SETTING, UPGRADE_ROOM,
    assert_invalid_arguments, test_state,
};
use super::assert_missing_and_type;

#[tokio::test]
async fn room_settings_preserve_camel_case_field_diagnostics() {
    let (state, data_dir) = test_state("base-room-settings-field-diagnostics");

    for (command, missing, missing_field, wrong_type, type_diagnostic) in [
        (
            UPGRADE_ROOM,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "newVersion",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "newVersion": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SET_ROOM_JOIN_RULE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "joinRule",
            json!({
                "clientId": 7,
                "roomId": "!room:example.org",
                "joinRule": "Invite"
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SET_ROOM_GUEST_ACCESS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "guestAccess",
            json!({
                "clientId": 7,
                "roomId": "!room:example.org",
                "guestAccess": "Forbidden"
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SET_ROOM_HISTORY_VISIBILITY,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "historyVisibility",
            json!({
                "clientId": 7,
                "roomId": "!room:example.org",
                "historyVisibility": "Shared"
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SET_ROOM_CANONICAL_ALIAS,
            json!({ "clientId": "missing-client" }),
            "roomId",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "canonicalAlias": false
            }),
            "invalid type: boolean `false`, expected a string",
        ),
        (
            ADD_ROOM_LOCAL_ALIAS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "alias",
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "alias": 7
            }),
            "invalid type: integer `7`, expected a string",
        ),
    ] {
        assert_missing_and_type(
            &state,
            command,
            missing,
            missing_field,
            wrong_type,
            type_diagnostic,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn notification_settings_preserve_camel_case_field_diagnostics() {
    let (state, data_dir) = test_state("base-room-notification-field-diagnostics");

    for (command, missing, missing_field, wrong_type, type_diagnostic) in [
        (
            SET_ROOM_DIRECTORY_VISIBILITY,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "visibility",
            json!({
                "clientId": 7,
                "roomId": "!room:example.org",
                "visibility": "Private"
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SET_ROOM_NOTIFICATION_SETTING,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "mode",
            json!({
                "clientId": 7,
                "roomId": "!room:example.org",
                "mode": "Default"
            }),
            "invalid type: integer `7`, expected a string",
        ),
        (
            SET_ROOM_NOTIFICATION_MODE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            "mode",
            json!({
                "clientId": 7,
                "roomId": "!room:example.org",
                "mode": "Notify"
            }),
            "invalid type: integer `7`, expected a string",
        ),
    ] {
        assert_missing_and_type(
            &state,
            command,
            missing,
            missing_field,
            wrong_type,
            type_diagnostic,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn discovery_identities_preserve_camel_case_field_diagnostics() {
    let (state, data_dir) = test_state("base-room-discovery-field-diagnostics");

    for (command, missing, missing_field, wrong_type, type_diagnostic) in [
        (
            CREATE_ROOM_ENTRY,
            json!({ "clientId": "missing-client" }),
            "request",
            json!({ "clientId": "missing-client", "request": false }),
            "invalid type: boolean `false`, expected struct CreateRoomRequest",
        ),
        (
            JOIN_ROOM_BY_ADDRESS,
            json!({}),
            "address",
            json!({ "address": false }),
            "invalid type: boolean `false`, expected a string",
        ),
        (
            CANCEL_ROOM_JOIN,
            json!({}),
            "operationId",
            json!({ "operationId": false }),
            "invalid type: boolean `false`, expected a string",
        ),
        (
            KNOCK_ROOM_BY_ADDRESS,
            json!({}),
            "address",
            json!({ "address": "#room:example.org", "reason": false }),
            "invalid type: boolean `false`, expected a string",
        ),
        (
            CREATE_DIRECT_MESSAGE,
            json!({ "clientId": "missing-client" }),
            "userId",
            json!({ "clientId": "missing-client", "userId": 7 }),
            "invalid type: integer `7`, expected a string",
        ),
    ] {
        assert_missing_and_type(
            &state,
            command,
            missing,
            missing_field,
            wrong_type,
            type_diagnostic,
        )
        .await;
    }

    assert_invalid_arguments(
        &state,
        GET_MY_PROFILE,
        json!({ "clientId": false }),
        "Invalid arguments: invalid type: boolean `false`, expected a string",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
