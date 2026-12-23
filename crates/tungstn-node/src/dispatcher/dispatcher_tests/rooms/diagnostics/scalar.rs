use serde_json::Value;

use super::super::{
    ADD_ROOM_LOCAL_ALIAS, BAN_ROOM_USER, CANCEL_ROOM_JOIN, CREATE_DIRECT_MESSAGE,
    CREATE_ROOM_ENTRY, DECLINE_INVITE, GET_MY_PROFILE, GET_ROOM, GET_ROOMS, JOIN_ROOM_BY_ADDRESS,
    KNOCK_ROOM_BY_ADDRESS, MUTE_ROOM_USER, REDACT_EVENT, RETRY_LOCAL_MESSAGE, SEND_MESSAGE,
    SEND_MESSAGE_EDIT, SEND_REACTION, SEND_UPLOADED_ATTACHMENT, SET_MEMBER_ROLE, SET_ROOM_AVATAR,
    SET_ROOM_CANONICAL_ALIAS, SET_ROOM_DIRECTORY_VISIBILITY, SET_ROOM_EVENT_POWER_LEVEL,
    SET_ROOM_GUEST_ACCESS, SET_ROOM_HISTORY_VISIBILITY, SET_ROOM_JOIN_RULE, SET_ROOM_NAME,
    SET_ROOM_NOTIFICATION_MODE, SET_ROOM_NOTIFICATION_SETTING, SET_ROOM_TOPIC,
    SET_ROOM_USER_POWER_LEVEL, UPDATE_ROOM_POWER_LEVEL_DEFAULTS, UPGRADE_ROOM, UPLOAD_ATTACHMENT,
    UPLOAD_ATTACHMENT_FILE, assert_invalid_arguments, test_state,
};

#[tokio::test]
async fn every_request_identity_preserves_its_concrete_top_level_name() {
    let (state, data_dir) = test_state("base-room-scalar-diagnostics");

    for (command, concrete_name) in [
        (GET_ROOMS, "A"),
        (GET_ROOM, "A"),
        (SEND_MESSAGE, "A"),
        (SEND_MESSAGE_EDIT, "SendMessageEditRequest"),
        (UPLOAD_ATTACHMENT, "A"),
        (SEND_UPLOADED_ATTACHMENT, "A"),
        (UPLOAD_ATTACHMENT_FILE, "A"),
        (RETRY_LOCAL_MESSAGE, "A"),
        (SEND_REACTION, "A"),
        (REDACT_EVENT, "A"),
        (SET_MEMBER_ROLE, "A"),
        (UPDATE_ROOM_POWER_LEVEL_DEFAULTS, "A"),
        (SET_ROOM_EVENT_POWER_LEVEL, "A"),
        (SET_ROOM_USER_POWER_LEVEL, "A"),
        (MUTE_ROOM_USER, "A"),
        (BAN_ROOM_USER, "A"),
        (DECLINE_INVITE, "A"),
        (SET_ROOM_NAME, "A"),
        (SET_ROOM_TOPIC, "A"),
        (SET_ROOM_AVATAR, "A"),
        (UPGRADE_ROOM, "A"),
        (SET_ROOM_JOIN_RULE, "A"),
        (SET_ROOM_GUEST_ACCESS, "A"),
        (SET_ROOM_HISTORY_VISIBILITY, "A"),
        (SET_ROOM_CANONICAL_ALIAS, "A"),
        (ADD_ROOM_LOCAL_ALIAS, "A"),
        (SET_ROOM_DIRECTORY_VISIBILITY, "A"),
        (SET_ROOM_NOTIFICATION_SETTING, "A"),
        (SET_ROOM_NOTIFICATION_MODE, "A"),
        (CREATE_ROOM_ENTRY, "A"),
        (JOIN_ROOM_BY_ADDRESS, "A"),
        (CANCEL_ROOM_JOIN, "A"),
        (KNOCK_ROOM_BY_ADDRESS, "A"),
        (CREATE_DIRECT_MESSAGE, "A"),
        (GET_MY_PROFILE, "A"),
    ] {
        assert_invalid_arguments(
            &state,
            command,
            Value::Null,
            &format!("Invalid arguments: invalid type: null, expected struct {concrete_name}"),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
