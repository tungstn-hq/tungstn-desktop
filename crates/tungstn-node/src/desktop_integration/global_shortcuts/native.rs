use std::sync::Arc;

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(test, target_os = "linux")
))]
use tokio::sync::mpsc;
use tokio::sync::oneshot;
#[cfg(any(not(target_os = "linux"), test))]
use tungstn_core::event_bus::GlobalShortcutsPortalState;
#[cfg(any(not(target_os = "linux"), test))]
use tungstn_core::event_bus::GlobalShortcutsStatus;

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(test, target_os = "linux")
))]
use super::NativeShortcutRecordRequest;
use super::emit_shortcut_action;
#[cfg(target_os = "macos")]
use super::macos_event_tap::MacosEventTapBackend as SelectedBackend;
use super::trigger::NativeShortcutSet;
#[cfg(target_os = "windows")]
use super::windows_raw_input::WindowsRawInputBackend as SelectedBackend;
#[cfg(any(not(target_os = "linux"), test))]
use super::{
    NativeBindingStatus, ShortcutCommand, native_state, shortcut_commands,
    status_from_native_bindings,
};
use crate::state::AppState;
use tungstn_shortcuts::matcher::{NativeShortcutEvent, NativeShortcutRegistration};

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(test, target_os = "linux")
))]
const NATIVE_GLOBAL_SHORTCUTS_ENABLED_PREF_KEY: &str = "shortcuts.native_global_shortcuts_enabled";

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
type NativeShortcutStop = Option<Box<dyn FnOnce() + Send>>;
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
type NativeShortcutFinished = oneshot::Receiver<anyhow::Result<()>>;

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(test, target_os = "linux")
))]
pub(super) trait NativeShortcutBackend: Send + 'static {
    fn backend_name() -> &'static str;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn unavailable_message() -> &'static str;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn binding_unavailable_reason() -> &'static str;
    fn shortcut_set(commands: &[super::ShortcutCommand]) -> NativeShortcutSet;
    fn start(
        &mut self,
        runtime: NativeShortcutRuntime,
        record_rx: mpsc::Receiver<NativeShortcutRecordRequest>,
    ) -> anyhow::Result<NativeShortcutBackendHandle>;
    fn start_error_state(_error: &anyhow::Error) -> GlobalShortcutsPortalState {
        GlobalShortcutsPortalState::Error
    }
}

pub(super) struct NativeShortcutBackendHandle {
    stop: Option<Box<dyn FnOnce() + Send>>,
    finished_rx: oneshot::Receiver<anyhow::Result<()>>,
}

impl NativeShortcutBackendHandle {
    pub(super) fn new(
        stop: impl FnOnce() + Send + 'static,
        finished_rx: oneshot::Receiver<anyhow::Result<()>>,
    ) -> Self {
        Self {
            stop: Some(Box::new(stop)),
            finished_rx,
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    pub(super) fn into_parts(self) -> (NativeShortcutStop, NativeShortcutFinished) {
        (self.stop, self.finished_rx)
    }
}

pub(super) struct NativeShortcutRuntime {
    state: Arc<AppState>,
    pub(super) registrations: Vec<NativeShortcutRegistration>,
}

impl NativeShortcutRuntime {
    pub(super) fn new(state: Arc<AppState>, shortcut_set: NativeShortcutSet) -> Self {
        Self {
            state,
            registrations: shortcut_set.registrations,
        }
    }

    pub(super) fn matched(&self, event: NativeShortcutEvent) {
        if self
            .registrations
            .iter()
            .any(|binding| binding.command_id == event.command_id)
        {
            emit_shortcut_action(&self.state, event.command_id, event.action);
        }
    }
}

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(test, target_os = "linux")
))]
mod supervisor;
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn start(state: Arc<AppState>) -> super::GlobalShortcutRuntime {
    supervisor::start(state, SelectedBackend)
}

#[cfg(any(
    test,
    not(any(target_os = "linux", target_os = "windows", target_os = "macos"))
))]
pub(super) fn start_unavailable(state: Arc<AppState>) {
    refresh_fallback_status(
        &state,
        GlobalShortcutsPortalState::Unsupported,
        "System-global shortcuts are not implemented on this platform yet.",
        "Native shortcut backend is not implemented on this platform yet.",
    );
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn refresh_status(state: &AppState) -> bool {
    if !native_global_shortcuts_enabled(state) {
        match shortcut_commands(state) {
            Ok(commands) => set_disabled_status(state, &commands),
            Err(error) => {
                state
                    .global_shortcuts()
                    .publish_status(GlobalShortcutsStatus {
                        state: GlobalShortcutsPortalState::Error,
                        message: Some(format!("Invalid system shortcut settings: {error}")),
                        version: None,
                        can_configure: false,
                        pending_apply: false,
                        desktop_environment: None,
                        shortcuts: Vec::new(),
                    });
            }
        }
        return true;
    }

    refresh_fallback_status(
        state,
        GlobalShortcutsPortalState::Unavailable,
        SelectedBackend::unavailable_message(),
        SelectedBackend::binding_unavailable_reason(),
    );
    true
}

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(test, target_os = "linux")
))]
fn native_global_shortcuts_enabled(state: &AppState) -> bool {
    state
        .app
        .preferences()
        .get_bool(NATIVE_GLOBAL_SHORTCUTS_ENABLED_PREF_KEY)
        .unwrap_or(false)
}

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(test, target_os = "linux")
))]
fn set_disabled_status(state: &AppState, commands: &[ShortcutCommand]) {
    let statuses = commands
        .iter()
        .map(|command| NativeBindingStatus {
            command_id: command.command_id.clone(),
            enabled: command.enabled,
            bound: false,
            trigger_description: None,
            unsupported_reason: command
                .enabled
                .then(|| "Native global shortcuts are disabled.".to_owned()),
        })
        .collect::<Vec<_>>();
    state
        .global_shortcuts()
        .publish_status(status_from_native_bindings(
            GlobalShortcutsPortalState::Unavailable,
            Some("Tungstn System Helper is disabled.".to_owned()),
            commands,
            &statuses,
        ));
}

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    not(any(target_os = "linux", target_os = "macos", target_os = "windows")),
    test
))]
fn refresh_fallback_status(
    state: &AppState,
    fallback_state: GlobalShortcutsPortalState,
    message: &str,
    binding_reason: &str,
) {
    match shortcut_commands(state) {
        Ok(commands) => {
            let statuses = commands
                .iter()
                .map(|command| NativeBindingStatus {
                    command_id: command.command_id.clone(),
                    enabled: command.enabled,
                    bound: false,
                    trigger_description: None,
                    unsupported_reason: command.enabled.then(|| binding_reason.to_owned()),
                })
                .collect::<Vec<_>>();
            state
                .global_shortcuts()
                .publish_status(status_from_native_bindings(
                    fallback_state,
                    Some(message.to_owned()),
                    &commands,
                    &statuses,
                ));
        }
        Err(error) => {
            state
                .global_shortcuts()
                .publish_status(GlobalShortcutsStatus {
                    state: GlobalShortcutsPortalState::Error,
                    message: Some(format!("Invalid system shortcut settings: {error}")),
                    version: None,
                    can_configure: false,
                    pending_apply: false,
                    desktop_environment: None,
                    shortcuts: Vec::new(),
                });
        }
    }
}

#[cfg(test)]
mod native_tests;
