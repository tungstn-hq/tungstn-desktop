use serde_json::json;

use super::super::super::{
    BAN_ROOM_USER, KICK_ROOM_USER, SET_ROOM_EVENT_POWER_LEVEL, SET_ROOM_USER_POWER_LEVEL,
    test_state,
};
use super::super::assert_decodes_to_fixture_outcome;

#[tokio::test]
async fn event_power_level_option_preserves_map_forms_and_positional_slot() {
    let (state, data_dir) = test_state("base-room-event-power-options");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventType": "m.room.name"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventType": "m.room.name",
            "powerLevel": null
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventType": "m.room.name",
            "powerLevel": 50
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventType": "m.room.name",
            "power_level": false
        }),
        json!(["missing-client", "!room:example.org", "m.room.name", null]),
        json!(["missing-client", "!room:example.org", "m.room.name", 50]),
    ] {
        assert_decodes_to_fixture_outcome(&state, SET_ROOM_EVENT_POWER_LEVEL, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn user_power_level_option_preserves_map_forms_and_positional_slot() {
    let (state, data_dir) = test_state("base-room-user-power-options");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "userId": "@alice:example.org"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "userId": "@alice:example.org",
            "powerLevel": null
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "userId": "@alice:example.org",
            "powerLevel": 50
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "userId": "@alice:example.org",
            "power_level": false
        }),
        json!([
            "missing-client",
            "!room:example.org",
            "@alice:example.org",
            null
        ]),
        json!([
            "missing-client",
            "!room:example.org",
            "@alice:example.org",
            50
        ]),
    ] {
        assert_decodes_to_fixture_outcome(&state, SET_ROOM_USER_POWER_LEVEL, args).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn ban_reason_option_preserves_omission_null_empty_and_positional_slot() {
    let (state, data_dir) = test_state("base-room-ban-reason-options");

    for command in [KICK_ROOM_USER, BAN_ROOM_USER] {
        for args in [
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org"
            }),
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "reason": null
            }),
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "reason": ""
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "@alice:example.org",
                null
            ]),
            json!([
                "missing-client",
                "!room:example.org",
                "@alice:example.org",
                ""
            ]),
        ] {
            assert_decodes_to_fixture_outcome(&state, command, args).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
