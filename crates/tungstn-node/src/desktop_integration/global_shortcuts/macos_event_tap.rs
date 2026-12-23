use tungstn_core::event_bus::GlobalShortcutsPortalState;
use tungstn_shortcuts::key::normalize_macos_key;

use super::NativeShortcutRecordRequest;
use super::native::{NativeShortcutBackend, NativeShortcutBackendHandle, NativeShortcutRuntime};
use super::trigger::{NativeShortcutSet, native_shortcut_set};
use crate::desktop_integration::shortcut_config::ShortcutCommand;

pub(super) struct MacosEventTapBackend;

impl NativeShortcutBackend for MacosEventTapBackend {
    fn backend_name() -> &'static str {
        "macOS Quartz event tap"
    }

    fn unavailable_message() -> &'static str {
        "System-global shortcuts use the native macOS Quartz event-tap backend."
    }

    fn binding_unavailable_reason() -> &'static str {
        "Input Monitoring permission is required for native macOS global shortcuts."
    }

    fn shortcut_set(commands: &[ShortcutCommand]) -> NativeShortcutSet {
        native_shortcut_set(
            commands,
            true,
            normalize_macos_key,
            parse_macos_mouse_button,
        )
    }

    fn start(
        &mut self,
        runtime: NativeShortcutRuntime,
        record_rx: tokio::sync::mpsc::Receiver<NativeShortcutRecordRequest>,
    ) -> anyhow::Result<NativeShortcutBackendHandle> {
        super::shortcut_helper::start(Self::backend_name(), runtime, record_rx)
    }

    fn start_error_state(error: &anyhow::Error) -> GlobalShortcutsPortalState {
        if error.to_string().contains("Input Monitoring") {
            GlobalShortcutsPortalState::Unavailable
        } else {
            GlobalShortcutsPortalState::Error
        }
    }
}

fn parse_macos_mouse_button(button: &str) -> Option<u16> {
    match button {
        "MouseLeft" => Some(0),
        "MouseRight" => Some(1),
        "MouseMiddle" => Some(2),
        "MouseBack" => Some(3),
        "MouseForward" => Some(4),
        _ => button.strip_prefix("MouseButton")?.parse::<u16>().ok(),
    }
}

#[cfg(test)]
mod macos_event_tap_tests;
