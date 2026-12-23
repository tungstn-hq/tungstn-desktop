//! Desktop shell integrations owned by the native sidecar.

use std::sync::Arc;

use crate::state::AppState;

mod global_shortcuts;
mod shortcut_config;

#[cfg(target_os = "linux")]
pub(crate) use global_shortcuts::NativeShortcutRecordRequest;
pub(crate) use global_shortcuts::{
    GlobalShortcutController, GlobalShortcutsConfigureAction, GlobalShortcutsConfigureRequest,
};

#[must_use = "the desktop integration runtime must be retained and shut down"]
pub(crate) struct DesktopIntegrationRuntime {
    global_shortcuts: global_shortcuts::GlobalShortcutRuntime,
}

impl DesktopIntegrationRuntime {
    pub(crate) fn shutdown(self) -> impl std::future::Future<Output = ()> {
        self.global_shortcuts.shutdown()
    }
}

pub(crate) fn start(state: Arc<AppState>) -> DesktopIntegrationRuntime {
    DesktopIntegrationRuntime {
        global_shortcuts: global_shortcuts::start(state),
    }
}

pub(crate) fn refresh_global_shortcuts_status(state: &AppState) -> bool {
    global_shortcuts::refresh_status(state)
}
