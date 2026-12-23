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

use cases::command_cases;

pub(super) const GET_ROOMS: &str = "get_rooms";
pub(super) const GET_ROOM_VERSIONS_CAPABILITY: &str = "get_room_versions_capability";
pub(super) const GET_ROOM: &str = "get_room";
pub(super) const GET_MEDIA_UPLOAD_CONFIG: &str = "get_media_upload_config";
pub(super) const SEND_MESSAGE: &str = "send_message";
pub(super) const SEND_MESSAGE_EDIT: &str = "send_message_edit";
pub(super) const UPLOAD_ATTACHMENT: &str = "upload_attachment";
pub(super) const SEND_UPLOADED_ATTACHMENT: &str = "send_uploaded_attachment";
pub(super) const UPLOAD_ATTACHMENT_FILE: &str = "upload_attachment_file";
pub(super) const RETRY_LOCAL_MESSAGE: &str = "retry_local_message";
pub(super) const DISCARD_LOCAL_MESSAGE: &str = "discard_local_message";
pub(super) const SEND_REACTION: &str = "send_reaction";
pub(super) const GET_ROOM_PERMISSIONS: &str = "get_room_permissions";
pub(super) const REDACT_EVENT: &str = "redact_event";
pub(super) const SET_MEMBER_ROLE: &str = "set_member_role";
pub(super) const GET_ROOM_POWER_LEVELS: &str = "get_room_power_levels";
pub(super) const UPDATE_ROOM_POWER_LEVEL_DEFAULTS: &str = "update_room_power_level_defaults";
pub(super) const SET_ROOM_EVENT_POWER_LEVEL: &str = "set_room_event_power_level";
pub(super) const SET_ROOM_USER_POWER_LEVEL: &str = "set_room_user_power_level";
pub(super) const GET_ROOM_POWER_LEVEL_TAGS: &str = "get_room_power_level_tags";
pub(super) const SET_ROOM_POWER_LEVEL_TAGS: &str = "set_room_power_level_tags";
pub(super) const UPLOAD_POWER_LEVEL_TAG_ICON: &str = "upload_power_level_tag_icon";
pub(super) const GET_ROOM_MODERATION_STATE: &str = "get_room_moderation_state";
pub(super) const MUTE_ROOM_USER: &str = "mute_room_user";
pub(super) const UNMUTE_ROOM_USER: &str = "unmute_room_user";
pub(super) const KICK_ROOM_USER: &str = "kick_room_user";
pub(super) const BAN_ROOM_USER: &str = "ban_room_user";
pub(super) const UNBAN_ROOM_USER: &str = "unban_room_user";
pub(super) const LEAVE_ROOM: &str = "leave_room";
pub(super) const INVITE_USER: &str = "invite_user";
pub(super) const ACCEPT_INVITE: &str = "accept_invite";
pub(super) const DECLINE_INVITE: &str = "decline_invite";
pub(super) const SET_ROOM_NAME: &str = "set_room_name";
pub(super) const SET_ROOM_TOPIC: &str = "set_room_topic";
pub(super) const SET_ROOM_AVATAR: &str = "set_room_avatar";
pub(super) const UPGRADE_ROOM: &str = "upgrade_room";
pub(super) const GET_ROOM_ACCESS_SETTINGS: &str = "get_room_access_settings";
pub(super) const SET_ROOM_JOIN_RULE: &str = "set_room_join_rule";
pub(super) const SET_ROOM_GUEST_ACCESS: &str = "set_room_guest_access";
pub(super) const SET_ROOM_HISTORY_VISIBILITY: &str = "set_room_history_visibility";
pub(super) const ENABLE_ROOM_ENCRYPTION: &str = "enable_room_encryption";
pub(super) const SET_ROOM_CANONICAL_ALIAS: &str = "set_room_canonical_alias";
pub(super) const ADD_ROOM_LOCAL_ALIAS: &str = "add_room_local_alias";
pub(super) const REMOVE_ROOM_LOCAL_ALIAS: &str = "remove_room_local_alias";
pub(super) const SET_ROOM_DIRECTORY_VISIBILITY: &str = "set_room_directory_visibility";
pub(super) const GET_ROOM_NOTIFICATION_MODE: &str = "get_room_notification_mode";
pub(super) const GET_ROOM_NOTIFICATION_SETTINGS: &str = "get_room_notification_settings";
pub(super) const SET_ROOM_NOTIFICATION_SETTING: &str = "set_room_notification_setting";
pub(super) const SET_ROOM_NOTIFICATION_MODE: &str = "set_room_notification_mode";
pub(super) const GET_ROOM_BRIDGE_STATE: &str = "get_room_bridge_state";
pub(super) const GET_ROOM_POLL_HISTORY_STATE: &str = "get_room_poll_history_state";
pub(super) const CREATE_ROOM_ENTRY: &str = "create_room_entry";
pub(super) const JOIN_ROOM_BY_ADDRESS: &str = "join_room_by_address";
pub(super) const CANCEL_ROOM_JOIN: &str = "cancel_room_join";
pub(super) const PREVIEW_ROOM_BY_ADDRESS: &str = "preview_room_by_address";
pub(super) const KNOCK_ROOM_BY_ADDRESS: &str = "knock_room_by_address";
pub(super) const CANCEL_KNOCK_REQUEST: &str = "cancel_knock_request";
pub(super) const GET_ROOM_KNOCK_REQUESTS: &str = "get_room_knock_requests";
pub(super) const ACCEPT_KNOCK_REQUEST: &str = "accept_knock_request";
pub(super) const DECLINE_KNOCK_REQUEST: &str = "decline_knock_request";
pub(super) const BAN_KNOCK_REQUEST: &str = "ban_knock_request";
pub(super) const MARK_KNOCK_REQUEST_SEEN: &str = "mark_knock_request_seen";
pub(super) const CREATE_DIRECT_MESSAGE: &str = "create_direct_message";
pub(super) const GET_MY_PROFILE: &str = "get_my_profile";

pub(super) enum ExpectedOutcome {
    OkNull,
    Error {
        kind: &'static str,
        message: &'static str,
    },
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

pub(super) const fn ok_null() -> ExpectedOutcome {
    ExpectedOutcome::OkNull
}

pub(super) const fn error(kind: &'static str, message: &'static str) -> ExpectedOutcome {
    ExpectedOutcome::Error { kind, message }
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
        ExpectedOutcome::OkNull => {
            let actual = dispatch(state, command, args)
                .await
                .expect("valid arguments should succeed");
            assert_eq!(actual, Value::Null, "{command}");
        }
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
    let (state, data_dir) = test_state("base-room-command-contract");
    let cases = command_cases();
    assert_eq!(cases.len(), 64, "every Base Rooms route needs a fixture");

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
