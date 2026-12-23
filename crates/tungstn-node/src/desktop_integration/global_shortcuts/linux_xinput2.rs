use super::trigger::{NativeShortcutSet, native_shortcut_set};
use crate::desktop_integration::shortcut_config::{ShortcutCommand, ShortcutTriggerKind};

pub(super) fn mouse_shortcut_set(commands: &[ShortcutCommand]) -> NativeShortcutSet {
    let commands = commands
        .iter()
        .filter(|command| command.trigger_kind == ShortcutTriggerKind::Mouse)
        .cloned()
        .collect::<Vec<_>>();
    native_shortcut_set(&commands, true, parse_linux_key, parse_linux_mouse_button)
}

fn parse_linux_key(_key: &str) -> Option<String> {
    None
}

fn parse_linux_mouse_button(button: &str) -> Option<u16> {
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
mod linux_xinput2_tests;
