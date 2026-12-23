use serde_json::json;

use super::super::{
    CREATE_ROOM_ENTRY, SEND_UPLOADED_ATTACHMENT, UPDATE_ROOM_POWER_LEVEL_DEFAULTS,
    assert_invalid_arguments, test_state,
};
use super::assert_decodes_to_fixture_outcome;

#[tokio::test]
async fn create_room_request_preserves_raw_snake_case_and_optional_map_fields() {
    let (state, data_dir) = test_state("base-room-create-request-options");

    for request in [
        json!({
            "name": "Room",
            "room_type": "Default",
            "visibility": "Private",
            "enable_e2ee": true
        }),
        json!({
            "name": "Room",
            "topic": null,
            "room_type": "Default",
            "visibility": "Private",
            "enable_e2ee": false,
            "room_alias_name": null,
            "parent_space_id": null
        }),
        json!({
            "name": "",
            "topic": "",
            "room_type": "Default",
            "visibility": "Private",
            "enable_e2ee": true,
            "room_alias_name": "",
            "parent_space_id": "",
            "unknownField": true
        }),
    ] {
        assert_decodes_to_fixture_outcome(
            &state,
            CREATE_ROOM_ENTRY,
            json!({ "clientId": "missing-client", "request": request }),
        )
        .await;
    }

    assert_invalid_arguments(
        &state,
        CREATE_ROOM_ENTRY,
        json!({
            "clientId": "missing-client",
            "request": {
                "name": "Room",
                "roomType": "Default",
                "visibility": "Private",
                "enableE2ee": true
            }
        }),
        "Invalid arguments: missing field `room_type`",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn uploaded_attachment_preserves_raw_snake_case_and_optional_map_fields() {
    let (state, data_dir) = test_state("base-room-uploaded-attachment-nested-options");

    for attachment in [
        json!({
            "filename": "plain.txt",
            "mime_type": "text/plain",
            "size": 4
        }),
        json!({
            "filename": "plain.txt",
            "mime_type": "text/plain",
            "size": 4,
            "url": null,
            "source_json": null
        }),
        json!({
            "filename": "",
            "mime_type": "",
            "size": 0,
            "url": "",
            "source_json": "",
            "unknownField": true
        }),
    ] {
        assert_decodes_to_fixture_outcome(
            &state,
            SEND_UPLOADED_ATTACHMENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "attachment": attachment
            }),
        )
        .await;
    }

    assert_invalid_arguments(
        &state,
        SEND_UPLOADED_ATTACHMENT,
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "attachment": {
                "filename": "plain.txt",
                "mimeType": "text/plain",
                "size": 4,
                "sourceJson": null
            }
        }),
        "Invalid arguments: missing field `mime_type`",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn power_level_patch_preserves_raw_snake_case_nulls_and_camel_case_ignore() {
    let (state, data_dir) = test_state("base-room-power-patch-nested-options");

    for patch in [
        json!({}),
        json!({
            "users_default": null,
            "events_default": null,
            "state_default": null,
            "invite": null,
            "kick": null,
            "ban": null,
            "redact": null,
            "notifications_room": null
        }),
        json!({
            "users_default": 0,
            "events_default": 1,
            "state_default": 50,
            "invite": 10,
            "kick": 40,
            "ban": 50,
            "redact": 60,
            "notifications_room": 70,
            "unknownField": true
        }),
        json!({
            "usersDefault": false,
            "eventsDefault": false,
            "stateDefault": false,
            "notificationsRoom": false
        }),
    ] {
        assert_decodes_to_fixture_outcome(
            &state,
            UPDATE_ROOM_POWER_LEVEL_DEFAULTS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "patch": patch
            }),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
