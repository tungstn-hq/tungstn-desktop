use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
#[cfg(target_os = "linux")]
use tokio::sync::{broadcast, mpsc};

use super::test_state;
use crate::commands::desktop_integration::routing::{
    CONFIGURE_GLOBAL_SHORTCUTS, GET_GLOBAL_SHORTCUTS_STATUS, RECORD_GLOBAL_MOUSE_SHORTCUT,
    RECORD_NATIVE_SHORTCUT, RELOAD_GLOBAL_SHORTCUTS, RESET_GLOBAL_SHORTCUTS,
};
#[cfg(target_os = "linux")]
use crate::desktop_integration::{GlobalShortcutsConfigureAction, GlobalShortcutsConfigureRequest};
use crate::dispatcher::dispatch;
use crate::state::AppState;

mod shortcut_controller;

const TEST_TIMEOUT: Duration = Duration::from_secs(1);

fn ignored_argument_shapes() -> [Value; 7] {
    [
        Value::Null,
        json!(true),
        json!(42),
        json!("ignored"),
        json!([]),
        json!(["ignored"]),
        json!({ "currentlyIgnored": true }),
    ]
}

async fn command_outcome(state: &Arc<AppState>, command: &str, args: Value) -> Value {
    match dispatch(state, command, args).await {
        Ok(value) => json!({ "ok": value }),
        Err(error) => json!({
            "error": serde_json::to_value(error).expect("command errors should serialize")
        }),
    }
}

#[cfg(target_os = "linux")]
fn other_error(message: &str) -> Value {
    json!({
        "error": {
            "kind": "Other",
            "code": null,
            "matrixErrorCode": null,
            "httpStatusCode": null,
            "message": message
        }
    })
}

#[cfg(target_os = "linux")]
async fn dispatch_configure_request(
    state: &Arc<AppState>,
    receiver: &mut mpsc::Receiver<GlobalShortcutsConfigureRequest>,
    command: &str,
    expected_action: GlobalShortcutsConfigureAction,
    reply: anyhow::Result<()>,
) -> crate::error::Result<Value> {
    let (result, ()) = tokio::time::timeout(TEST_TIMEOUT, async {
        tokio::join!(
            dispatch(state, command, json!({ "ignored": true })),
            async {
                let request = receiver
                    .recv()
                    .await
                    .expect("configure command should send a request");
                assert_eq!(request.action, expected_action);
                let _ = request.reply_tx.send(reply);
            }
        )
    })
    .await
    .expect("configure command should not hang");
    result
}

#[tokio::test]
async fn commands_preserve_accept_any_argument_policy() {
    let (state, data_dir) = test_state("desktop-accept-any-contract");

    for command in [
        GET_GLOBAL_SHORTCUTS_STATUS,
        CONFIGURE_GLOBAL_SHORTCUTS,
        RESET_GLOBAL_SHORTCUTS,
        RELOAD_GLOBAL_SHORTCUTS,
        RECORD_NATIVE_SHORTCUT,
        RECORD_GLOBAL_MOUSE_SHORTCUT,
    ] {
        let expected = command_outcome(&state, command, json!({})).await;
        for args in ignored_argument_shapes() {
            assert_eq!(
                command_outcome(&state, command, args).await,
                expected,
                "{command} narrowed its accepted argument shapes"
            );
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn default_linux_results_preserve_wire_contracts() {
    let (state, data_dir) = test_state("desktop-linux-default-contract");

    assert_eq!(
        command_outcome(&state, GET_GLOBAL_SHORTCUTS_STATUS, json!("ignored")).await,
        json!({
            "ok": {
                "state": "Unavailable",
                "message": "System-global shortcuts have not started.",
                "version": null,
                "canConfigure": false,
                "pendingApply": false,
                "desktopEnvironment": null,
                "shortcuts": [
                    {
                        "commandId": "voice.toggleMute",
                        "description": "Toggle voice mute",
                        "preferredTrigger": "CTRL+SHIFT+m",
                        "triggerDescription": null,
                        "bound": false,
                        "unsupportedReason": null
                    },
                    {
                        "commandId": "voice.toggleDeafen",
                        "description": "Toggle voice deafen",
                        "preferredTrigger": "CTRL+SHIFT+d",
                        "triggerDescription": null,
                        "bound": false,
                        "unsupportedReason": null
                    },
                    {
                        "commandId": "voice.leaveCall",
                        "description": "Leave voice call",
                        "preferredTrigger": "CTRL+SHIFT+h",
                        "triggerDescription": null,
                        "bound": false,
                        "unsupportedReason": null
                    },
                    {
                        "commandId": "voice.pushToTalk",
                        "description": "Push to talk",
                        "preferredTrigger": null,
                        "triggerDescription": null,
                        "bound": false,
                        "unsupportedReason": null
                    }
                ]
            }
        })
    );

    for command in [CONFIGURE_GLOBAL_SHORTCUTS, RESET_GLOBAL_SHORTCUTS] {
        assert_eq!(
            command_outcome(&state, command, Value::Null).await,
            other_error("System-global shortcut configuration is not available.")
        );
    }
    assert_eq!(
        command_outcome(&state, RELOAD_GLOBAL_SHORTCUTS, json!(42)).await,
        json!({ "ok": null })
    );
    assert_eq!(
        command_outcome(&state, RECORD_NATIVE_SHORTCUT, json!([])).await,
        other_error("Native shortcut recording is not available on this platform.")
    );
    assert_eq!(
        command_outcome(&state, RECORD_GLOBAL_MOUSE_SHORTCUT, json!(true)).await,
        other_error("Tungstn System Helper is not running.")
    );

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
#[cfg(target_os = "linux")]
async fn configure_reset_and_reload_preserve_controller_messages() {
    let (state, data_dir) = test_state("desktop-controller-contract");
    let (configure_tx, mut configure_rx) = mpsc::channel(1);
    state
        .global_shortcuts()
        .set_configure_sender(Some(configure_tx));

    for (command, action) in [
        (
            CONFIGURE_GLOBAL_SHORTCUTS,
            GlobalShortcutsConfigureAction::Apply,
        ),
        (
            RESET_GLOBAL_SHORTCUTS,
            GlobalShortcutsConfigureAction::Reset,
        ),
    ] {
        let response =
            dispatch_configure_request(&state, &mut configure_rx, command, action, Ok(()))
                .await
                .expect("successful configuration should return null");
        assert_eq!(response, Value::Null);
    }

    let error = dispatch_configure_request(
        &state,
        &mut configure_rx,
        CONFIGURE_GLOBAL_SHORTCUTS,
        GlobalShortcutsConfigureAction::Apply,
        Err(anyhow::anyhow!("portal rejected")),
    )
    .await
    .expect_err("controller failures should reach the command boundary");
    assert_eq!(
        serde_json::to_value(error).expect("command errors should serialize"),
        other_error("portal rejected")["error"]
    );

    let (reload_tx, mut reload_rx) = broadcast::channel(1);
    state.global_shortcuts().set_reload_sender(Some(reload_tx));
    assert_eq!(
        dispatch(&state, RELOAD_GLOBAL_SHORTCUTS, json!(["ignored"]))
            .await
            .expect("reload should signal a live controller"),
        Value::Null
    );
    tokio::time::timeout(TEST_TIMEOUT, reload_rx.recv())
        .await
        .expect("reload signal should not hang")
        .expect("reload signal should be delivered");
    drop(reload_rx);
    assert_eq!(
        command_outcome(&state, RELOAD_GLOBAL_SHORTCUTS, json!({})).await,
        other_error("Global shortcut integration stopped.")
    );

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy)]
enum RecorderReply {
    Value(Option<&'static str>),
    Error(&'static str),
    Drop,
}

#[cfg(target_os = "linux")]
async fn dispatch_mouse_recording(
    state: &Arc<AppState>,
    receiver: &mut mpsc::Receiver<crate::desktop_integration::NativeShortcutRecordRequest>,
    reply: RecorderReply,
) -> crate::error::Result<Value> {
    let (result, ()) = tokio::time::timeout(TEST_TIMEOUT, async {
        tokio::join!(
            dispatch(state, RECORD_GLOBAL_MOUSE_SHORTCUT, json!("ignored")),
            async {
                let request = receiver
                    .recv()
                    .await
                    .expect("mouse recorder should request native input");
                match reply {
                    RecorderReply::Value(value) => {
                        let _ = request.send(Ok(value.map(str::to_owned)));
                    }
                    RecorderReply::Error(message) => {
                        let _ = request.send(Err(anyhow::anyhow!(message)));
                    }
                    RecorderReply::Drop => drop(request),
                }
            }
        )
    })
    .await
    .expect("mouse recording command should not hang");
    result
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn linux_recorders_preserve_cfg_and_helper_results() {
    let (state, data_dir) = test_state("desktop-linux-recorder-contract");
    let (record_tx, mut record_rx) = mpsc::channel(1);
    state.global_shortcuts().set_record_sender(Some(record_tx));

    assert_eq!(
        command_outcome(&state, RECORD_NATIVE_SHORTCUT, json!({})).await,
        other_error("Native shortcut recording is not available on this platform.")
    );
    assert!(matches!(
        record_rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    for (reply, expected) in [
        (RecorderReply::Value(Some("MouseBack")), json!("MouseBack")),
        (RecorderReply::Value(None), Value::Null),
    ] {
        assert_eq!(
            dispatch_mouse_recording(&state, &mut record_rx, reply)
                .await
                .expect("successful helper replies should reach the command boundary"),
            expected
        );
    }

    for (reply, expected_message) in [
        (
            RecorderReply::Error("synthetic"),
            "Mouse shortcut recorder failed: synthetic",
        ),
        (
            RecorderReply::Drop,
            "Tungstn System Helper stopped before recording a mouse shortcut.",
        ),
    ] {
        let error = dispatch_mouse_recording(&state, &mut record_rx, reply)
            .await
            .expect_err("helper failure should reach the command boundary");
        assert_eq!(
            serde_json::to_value(error).expect("command errors should serialize"),
            other_error(expected_message)["error"]
        );
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
