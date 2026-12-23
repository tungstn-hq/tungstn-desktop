use tungstn_shortcuts::key::normalize_windows_key;

use super::NativeShortcutRecordRequest;
use super::native::{NativeShortcutBackend, NativeShortcutBackendHandle, NativeShortcutRuntime};
use super::trigger::{NativeShortcutSet, native_shortcut_set};
use crate::desktop_integration::shortcut_config::ShortcutCommand;

pub(super) struct WindowsRawInputBackend;

impl NativeShortcutBackend for WindowsRawInputBackend {
    fn backend_name() -> &'static str {
        "Windows Raw Input"
    }

    fn unavailable_message() -> &'static str {
        "System-global shortcuts use the native Windows Raw Input backend."
    }

    fn binding_unavailable_reason() -> &'static str {
        "Native Windows Raw Input backend is not running."
    }

    fn shortcut_set(commands: &[ShortcutCommand]) -> NativeShortcutSet {
        native_shortcut_set(
            commands,
            true,
            normalize_windows_key,
            parse_windows_mouse_button,
        )
    }

    fn start(
        &mut self,
        runtime: NativeShortcutRuntime,
        record_rx: tokio::sync::mpsc::Receiver<NativeShortcutRecordRequest>,
    ) -> anyhow::Result<NativeShortcutBackendHandle> {
        super::shortcut_helper::start(Self::backend_name(), runtime, record_rx)
    }
}

fn parse_windows_mouse_button(button: &str) -> Option<u16> {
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
mod windows_raw_input_tests;
