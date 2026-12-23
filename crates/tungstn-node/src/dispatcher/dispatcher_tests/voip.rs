use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::voip::routing::{
    APPROVE_ROOM_VOICE_SUBSCRIBER_FOCUS, GET_DIRECT_CALL_ELIGIBILITY,
    GET_NATIVE_VOICE_AUDIO_DEVICES, GET_ROOM_VOICE_E2EE_STATUS, JOIN_ROOM_VOICE, LEAVE_CALL,
    RESOLVE_ROOM_VOICE_FOCUS, SEND_RTC_CALL_DECLINE, SEND_RTC_CALL_NOTIFICATION,
    SET_ROOM_VOICE_AUDIO_PROCESSING, SET_ROOM_VOICE_DEAFENED, SET_ROOM_VOICE_MICROPHONE_MUTED,
    SET_ROOM_VOICE_REMOTE_CAPTURE_AUDIO_MUTED, SET_ROOM_VOICE_REMOTE_PARTICIPANT_MUTED,
    SET_ROOM_VOICE_REMOTE_VIDEO_WATCHED, SWITCH_ROOM_VOICE_INPUT_DEVICE,
    SWITCH_ROOM_VOICE_OUTPUT_DEVICE,
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod serialization;

struct CommandCase {
    command: &'static str,
    object_args: Value,
    positional_args: Value,
    arity: usize,
    first_field: &'static str,
    snake_case_field: &'static str,
    handler_error: &'static str,
}

fn audio_config() -> Value {
    json!({
        "input_device_id": null,
        "output_device_id": null,
        "processing": {
            "echo_cancellation": true,
            "noise_suppression": true,
            "automatic_gain_control": true
        },
        "microphone_muted": false,
        "deafened": false
    })
}

fn command_cases() -> [CommandCase; 16] {
    [
        CommandCase {
            command: JOIN_ROOM_VOICE,
            object_args: json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "audio": audio_config(),
                "microphoneTransmissionEnabled": true,
                "microphoneTransmissionRevision": 0,
                "approvedFocusOrigin": null,
                "mutedRemoteUserIds": [],
                "mutedRemoteCaptureAudioUserIds": [],
                "callIntent": null
            }),
            positional_args: json!([
                "missing-client",
                "!room:example.org",
                audio_config(),
                true,
                0,
                null,
                [],
                [],
                null
            ]),
            arity: 9,
            first_field: "clientId",
            snake_case_field: "client_id",
            handler_error: "Failed to join voice room",
        },
        CommandCase {
            command: LEAVE_CALL,
            object_args: json!({ "sessionId": "missing-session" }),
            positional_args: json!(["missing-session"]),
            arity: 1,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to leave call",
        },
        CommandCase {
            command: SET_ROOM_VOICE_MICROPHONE_MUTED,
            object_args: json!({ "sessionId": "missing-session", "muted": true }),
            positional_args: json!(["missing-session", true]),
            arity: 2,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to update microphone mute state",
        },
        CommandCase {
            command: SET_ROOM_VOICE_DEAFENED,
            object_args: json!({ "sessionId": "missing-session", "deafened": true }),
            positional_args: json!(["missing-session", true]),
            arity: 2,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to update deafen state",
        },
        CommandCase {
            command: SET_ROOM_VOICE_REMOTE_PARTICIPANT_MUTED,
            object_args: json!({
                "sessionId": "missing-session",
                "userId": "@henk:matrix.org",
                "muted": true
            }),
            positional_args: json!(["missing-session", "@henk:matrix.org", true]),
            arity: 3,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to update remote participant mute state",
        },
        CommandCase {
            command: SET_ROOM_VOICE_REMOTE_CAPTURE_AUDIO_MUTED,
            object_args: json!({
                "sessionId": "missing-session",
                "userId": "@henk:matrix.org",
                "muted": true
            }),
            positional_args: json!(["missing-session", "@henk:matrix.org", true]),
            arity: 3,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to update remote stream audio mute state",
        },
        CommandCase {
            command: SWITCH_ROOM_VOICE_INPUT_DEVICE,
            object_args: json!({ "sessionId": "missing-session", "deviceId": null }),
            positional_args: json!(["missing-session", null]),
            arity: 2,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to switch microphone",
        },
        CommandCase {
            command: SWITCH_ROOM_VOICE_OUTPUT_DEVICE,
            object_args: json!({ "sessionId": "missing-session", "deviceId": null }),
            positional_args: json!(["missing-session", null]),
            arity: 2,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to switch voice output",
        },
        CommandCase {
            command: SET_ROOM_VOICE_AUDIO_PROCESSING,
            object_args: json!({
                "sessionId": "missing-session",
                "config": {
                    "echo_cancellation": true,
                    "noise_suppression": true,
                    "automatic_gain_control": true
                }
            }),
            positional_args: json!([
                "missing-session",
                {
                    "echo_cancellation": true,
                    "noise_suppression": true,
                    "automatic_gain_control": true
                }
            ]),
            arity: 2,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to update audio processing",
        },
        CommandCase {
            command: GET_ROOM_VOICE_E2EE_STATUS,
            object_args: json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            positional_args: json!(["missing-client", "!room:example.org"]),
            arity: 2,
            first_field: "clientId",
            snake_case_field: "client_id",
            handler_error: "Failed to get room voice E2EE status",
        },
        CommandCase {
            command: GET_DIRECT_CALL_ELIGIBILITY,
            object_args: json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            positional_args: json!(["missing-client", "!room:example.org"]),
            arity: 2,
            first_field: "clientId",
            snake_case_field: "client_id",
            handler_error: "Failed to get direct call eligibility",
        },
        CommandCase {
            command: SEND_RTC_CALL_NOTIFICATION,
            object_args: json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "directTargetUserId": "@target:example.org",
                "callIntent": "Audio",
                "callMemberEventId": "$member",
                "lifetimeMs": 0
            }),
            positional_args: json!([
                "missing-client",
                "!room:example.org",
                "@target:example.org",
                "Video",
                "$member",
                30_000
            ]),
            arity: 6,
            first_field: "clientId",
            snake_case_field: "client_id",
            handler_error: "Failed to send MatrixRTC call notification",
        },
        CommandCase {
            command: SEND_RTC_CALL_DECLINE,
            object_args: json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "notificationEventId": "$notification"
            }),
            positional_args: json!(["missing-client", "!room:example.org", "$notification"]),
            arity: 3,
            first_field: "clientId",
            snake_case_field: "client_id",
            handler_error: "Failed to decline MatrixRTC call notification",
        },
        CommandCase {
            command: SET_ROOM_VOICE_REMOTE_VIDEO_WATCHED,
            object_args: json!({
                "sessionId": "missing-session",
                "participantIdentity": "@alice:example.org:DEVICE",
                "trackSid": "TR_VIDEO",
                "watched": true
            }),
            positional_args: json!([
                "missing-session",
                "@alice:example.org:DEVICE",
                "TR_VIDEO",
                true
            ]),
            arity: 4,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to update remote video watch state",
        },
        CommandCase {
            command: RESOLVE_ROOM_VOICE_FOCUS,
            object_args: json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            positional_args: json!(["missing-client", "!room:example.org"]),
            arity: 2,
            first_field: "clientId",
            snake_case_field: "client_id",
            handler_error: "Failed to resolve voice server",
        },
        CommandCase {
            command: APPROVE_ROOM_VOICE_SUBSCRIBER_FOCUS,
            object_args: json!({
                "sessionId": "missing-session",
                "approvedFocusOrigin": "https://livekit-jwt.call.matrix.org"
            }),
            positional_args: json!(["missing-session", "https://livekit-jwt.call.matrix.org"]),
            arity: 2,
            first_field: "sessionId",
            snake_case_field: "session_id",
            handler_error: "Failed to approve external voice server",
        },
    ]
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

async fn assert_other_error(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
    expected_message: &str,
) {
    let error = dispatch(state, command, args)
        .await
        .expect_err("valid arguments should reach the deterministic handler failure");
    assert!(matches!(error.kind, ErrorKind::Other), "{command}");
    assert_eq!(
        serialized_error(error),
        expected_error("Other", expected_message),
        "{command}"
    );
}

async fn assert_invalid_arguments(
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
async fn commands_preserve_object_positional_unknown_and_result_contracts() {
    let (state, data_dir) = test_state("voip-command-contract");

    for case in command_cases() {
        assert_other_error(
            &state,
            case.command,
            case.object_args.clone(),
            case.handler_error,
        )
        .await;
        assert_other_error(
            &state,
            case.command,
            case.positional_args,
            case.handler_error,
        )
        .await;

        let mut with_unknown = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        with_unknown.insert("unknownField".to_owned(), json!(true));
        assert_other_error(
            &state,
            case.command,
            Value::Object(with_unknown),
            case.handler_error,
        )
        .await;
    }

    let mut map_intent_args = command_cases()
        .into_iter()
        .find(|case| case.command == SEND_RTC_CALL_NOTIFICATION)
        .expect("SEND_RTC_CALL_NOTIFICATION case should exist")
        .object_args;
    map_intent_args["callIntent"] = json!({ "Audio": null });
    assert_other_error(
        &state,
        SEND_RTC_CALL_NOTIFICATION,
        map_intent_args,
        "Failed to send MatrixRTC call notification",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn native_audio_inventory_accepts_the_renderer_empty_object_envelope() {
    let (state, data_dir) = test_state("native-audio-inventory-args");

    if let Err(error) = dispatch(&state, GET_NATIVE_VOICE_AUDIO_DEVICES, json!({})).await {
        assert!(
            !matches!(error.kind, ErrorKind::InvalidArguments),
            "the empty renderer envelope must reach the native audio handler: {error:?}"
        );
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn request_dtos_preserve_anonymous_struct_diagnostics() {
    let (state, data_dir) = test_state("voip-request-contract");

    for case in command_cases() {
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        )
        .await;

        let mut missing_field = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        let value = missing_field
            .remove(case.first_field)
            .expect("fixture should contain its first field");
        missing_field.insert(case.snake_case_field.to_owned(), value);
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Object(missing_field),
            &format!("Invalid arguments: missing field `{}`", case.first_field),
        )
        .await;

        let mut underlength = case
            .positional_args
            .as_array()
            .expect("fixture should be positional")
            .clone();
        let expected_elements = case.arity;
        assert_eq!(
            underlength.len(),
            expected_elements,
            "{} fixture changed arity",
            case.command
        );
        underlength.pop();
        let element_suffix = if expected_elements == 1 {
            "element"
        } else {
            "elements"
        };
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Array(underlength),
            &format!(
                "Invalid arguments: invalid length {}, expected struct A with {expected_elements} {element_suffix}",
                expected_elements - 1
            ),
        )
        .await;

        let mut overlength = case
            .positional_args
            .as_array()
            .expect("fixture should be positional")
            .clone();
        overlength.push(json!("extra"));
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Array(overlength),
            &format!(
                "Invalid arguments: invalid length {}, expected fewer elements in array",
                expected_elements + 1
            ),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn notification_fields_preserve_enum_and_integer_diagnostics() {
    let (state, data_dir) = test_state("voip-notification-field-contract");

    for (args, expected_message) in [
        (
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "directTargetUserId": "@target:example.org",
                "callIntent": "audio",
                "callMemberEventId": "$member",
                "lifetimeMs": 30_000
            }),
            "Invalid arguments: unknown variant `audio`, expected `Audio` or `Video`",
        ),
        (
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "directTargetUserId": "@target:example.org",
                "callIntent": "Video",
                "callMemberEventId": "$member",
                "lifetimeMs": -1
            }),
            "Invalid arguments: invalid value: integer `-1`, expected u64",
        ),
    ] {
        assert_invalid_arguments(&state, SEND_RTC_CALL_NOTIFICATION, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
