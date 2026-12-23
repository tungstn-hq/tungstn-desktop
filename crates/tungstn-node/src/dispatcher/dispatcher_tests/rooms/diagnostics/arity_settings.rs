use serde_json::json;

use super::super::{
    ADD_ROOM_LOCAL_ALIAS, CANCEL_ROOM_JOIN, CREATE_DIRECT_MESSAGE, CREATE_ROOM_ENTRY,
    GET_MY_PROFILE, JOIN_ROOM_BY_ADDRESS, KNOCK_ROOM_BY_ADDRESS, SET_ROOM_CANONICAL_ALIAS,
    SET_ROOM_DIRECTORY_VISIBILITY, SET_ROOM_GUEST_ACCESS, SET_ROOM_HISTORY_VISIBILITY,
    SET_ROOM_JOIN_RULE, SET_ROOM_NOTIFICATION_MODE, SET_ROOM_NOTIFICATION_SETTING, UPGRADE_ROOM,
    test_state,
};
use super::assert_arity_bounds;

#[tokio::test]
async fn settings_and_discovery_identities_preserve_positional_bounds() {
    let (state, data_dir) = test_state("base-room-settings-arity-diagnostics");

    for (command, under, concrete_name, total_fields, max) in [
        (
            UPGRADE_ROOM,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "10"]),
        ),
        (
            SET_ROOM_JOIN_RULE,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "Invite"]),
        ),
        (
            SET_ROOM_GUEST_ACCESS,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "Forbidden"]),
        ),
        (
            SET_ROOM_HISTORY_VISIBILITY,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "Shared"]),
        ),
        (
            SET_ROOM_CANONICAL_ALIAS,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", null]),
        ),
        (
            ADD_ROOM_LOCAL_ALIAS,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "#alias:example.org"]),
        ),
        (
            SET_ROOM_DIRECTORY_VISIBILITY,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "Private"]),
        ),
        (
            SET_ROOM_NOTIFICATION_SETTING,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "Default"]),
        ),
        (
            SET_ROOM_NOTIFICATION_MODE,
            json!(["missing-client", "!room:example.org"]),
            "A",
            3,
            json!(["missing-client", "!room:example.org", "Notify"]),
        ),
        (
            CREATE_ROOM_ENTRY,
            json!(["missing-client"]),
            "A",
            2,
            json!([
                "missing-client",
                {
                    "name": "Room",
                    "room_type": "Default",
                    "visibility": "Private",
                    "enable_e2ee": true
                }
            ]),
        ),
        (
            JOIN_ROOM_BY_ADDRESS,
            json!([null]),
            "A",
            3,
            json!([null, "#room:example.org", null]),
        ),
        (CANCEL_ROOM_JOIN, json!([]), "A", 1, json!(["op-1"])),
        (
            KNOCK_ROOM_BY_ADDRESS,
            json!([null, "#room:example.org"]),
            "A",
            3,
            json!([null, "#room:example.org", null]),
        ),
        (
            CREATE_DIRECT_MESSAGE,
            json!(["missing-client"]),
            "A",
            2,
            json!(["missing-client", "@user:example.org"]),
        ),
        (GET_MY_PROFILE, json!([]), "A", 1, json!([null])),
    ] {
        assert_arity_bounds(&state, command, under, concrete_name, total_fields, max).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
