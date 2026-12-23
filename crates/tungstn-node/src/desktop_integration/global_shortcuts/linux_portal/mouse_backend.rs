use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};

use super::super::native::NativeShortcutRuntime;
use super::super::{linux_xinput2, unsupported_reason_for_backend};
use crate::desktop_integration::NativeShortcutRecordRequest;
use crate::desktop_integration::shortcut_config::{ShortcutCommand, ShortcutTriggerKind};
use crate::state::AppState;

#[derive(Debug, Clone, Default)]
pub(super) struct LinuxMouseShortcutBackendStatus {
    pub(super) message: Option<String>,
    pub(super) bindings: HashMap<String, LinuxMouseShortcutBindingStatus>,
}

#[derive(Debug, Clone)]
pub(super) struct LinuxMouseShortcutBindingStatus {
    pub(super) bound: bool,
    pub(super) trigger_description: Option<String>,
    pub(super) unsupported_reason: Option<String>,
}

pub(super) struct LinuxMouseShortcutBackend {
    pub(super) status: LinuxMouseShortcutBackendStatus,
    stop: Option<Box<dyn FnOnce() + Send>>,
    finished_rx: Option<oneshot::Receiver<anyhow::Result<()>>>,
}

impl LinuxMouseShortcutBackend {
    pub(super) fn start(
        state: Arc<AppState>,
        commands: &[ShortcutCommand],
        record_tx: &mut Option<mpsc::Sender<NativeShortcutRecordRequest>>,
    ) -> Self {
        let shortcut_set = linux_xinput2::mouse_shortcut_set(commands);
        let mut status = native_mouse_status_from_set(&shortcut_set.statuses);

        if !should_start_native_mouse_backend(commands) {
            return Self {
                status,
                stop: None,
                finished_rx: None,
            };
        }

        if std::env::var_os("DISPLAY").is_none() {
            status = failed_native_mouse_status(
                commands,
                "Mouse button shortcuts require an X11/XWayland display.",
            );
            return Self {
                status,
                stop: None,
                finished_rx: None,
            };
        }

        let runtime = NativeShortcutRuntime::new(state, shortcut_set);
        let (next_record_tx, record_rx) = mpsc::channel::<NativeShortcutRecordRequest>(4);
        match super::super::shortcut_helper::start("Linux XInput2 mouse", runtime, record_rx) {
            Ok(handle) => {
                let (stop, finished_rx) = handle.into_parts();
                *record_tx = Some(next_record_tx);
                status.message = Some(
                    "Linux XInput2 mouse helper is listening for mouse button shortcuts."
                        .to_owned(),
                );
                Self {
                    status,
                    stop,
                    finished_rx: Some(finished_rx),
                }
            }
            Err(error) => Self {
                status: failed_native_mouse_status(
                    commands,
                    &format!("Linux XInput2 mouse helper failed to start: {error}"),
                ),
                stop: None,
                finished_rx: None,
            },
        }
    }

    pub(super) fn poll_finished(&mut self, commands: &[ShortcutCommand]) -> bool {
        let Some(finished_rx) = self.finished_rx.as_mut() else {
            return false;
        };
        match finished_rx.try_recv() {
            Ok(Ok(())) => {
                self.finished_rx = None;
                self.stop = None;
                self.status =
                    failed_native_mouse_status(commands, "Linux XInput2 mouse helper stopped.");
                true
            }
            Ok(Err(error)) => {
                self.finished_rx = None;
                self.stop = None;
                self.status = failed_native_mouse_status(
                    commands,
                    &format!("Linux XInput2 mouse helper stopped with an error: {error}"),
                );
                true
            }
            Err(oneshot::error::TryRecvError::Empty) => false,
            Err(oneshot::error::TryRecvError::Closed) => {
                self.finished_rx = None;
                self.stop = None;
                self.status = failed_native_mouse_status(
                    commands,
                    "Linux XInput2 mouse helper stopped before reporting a result.",
                );
                true
            }
        }
    }

    pub(super) async fn stop(mut self) {
        if let Some(stop) = self.stop.take() {
            stop();
        }
        if let Some(finished_rx) = self.finished_rx.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), finished_rx).await;
        }
    }
}

fn should_start_native_mouse_backend(commands: &[ShortcutCommand]) -> bool {
    !portal_supports_mouse()
        && commands
            .iter()
            .any(|command| command.enabled && command.trigger_kind == ShortcutTriggerKind::Mouse)
}

fn native_mouse_status_from_set(
    bindings: &[super::super::NativeBindingStatus],
) -> LinuxMouseShortcutBackendStatus {
    LinuxMouseShortcutBackendStatus {
        message: None,
        bindings: bindings
            .iter()
            .map(|binding| {
                (
                    binding.command_id.clone(),
                    LinuxMouseShortcutBindingStatus {
                        bound: binding.enabled && binding.bound,
                        trigger_description: binding.trigger_description.clone(),
                        unsupported_reason: binding.unsupported_reason.clone(),
                    },
                )
            })
            .collect(),
    }
}

fn failed_native_mouse_status(
    commands: &[ShortcutCommand],
    reason: &str,
) -> LinuxMouseShortcutBackendStatus {
    LinuxMouseShortcutBackendStatus {
        message: Some(reason.to_owned()),
        bindings: commands
            .iter()
            .filter(|command| command.trigger_kind == ShortcutTriggerKind::Mouse)
            .map(|command| {
                (
                    command.command_id.clone(),
                    LinuxMouseShortcutBindingStatus {
                        bound: false,
                        trigger_description: command.preferred_trigger.clone(),
                        unsupported_reason: command.enabled.then(|| reason.to_owned()),
                    },
                )
            })
            .collect(),
    }
}

#[cfg(not(test))]
pub(super) fn portal_supports_mouse() -> bool {
    matches!(
        super::super::desktop_environment().as_deref(),
        Some("Hyprland" | "Sway")
    )
}

#[cfg(test)]
pub(super) fn portal_supports_mouse() -> bool {
    true
}

pub(super) fn uses_native_mouse_backend(command: &ShortcutCommand) -> bool {
    command.trigger_kind == ShortcutTriggerKind::Mouse && !portal_supports_mouse()
}

pub(super) fn portal_unsupported_reason(command: &ShortcutCommand) -> Option<&'static str> {
    unsupported_reason_for_backend(command, portal_supports_mouse())
}
