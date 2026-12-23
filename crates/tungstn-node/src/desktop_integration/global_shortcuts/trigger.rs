use std::collections::HashSet;

#[cfg(test)]
use tungstn_shortcuts::matcher::NativeShortcutMatcher;
use tungstn_shortcuts::matcher::{
    NativeInput, NativeShortcutRegistration, NativeTrigger, parse_modifier,
};

use super::NativeBindingStatus;
use crate::desktop_integration::shortcut_config::{ShortcutCommand, ShortcutTriggerKind};

#[derive(Debug, Clone)]
pub(super) struct NativeShortcutSet {
    pub registrations: Vec<NativeShortcutRegistration>,
    pub statuses: Vec<NativeBindingStatus>,
}

impl NativeShortcutSet {
    #[cfg(test)]
    pub(super) fn has_mouse_registrations(&self) -> bool {
        self.registrations
            .iter()
            .any(|registration| matches!(registration.trigger.input, NativeInput::MouseButton(_)))
    }
}

pub(super) fn native_shortcut_set(
    commands: &[ShortcutCommand],
    supports_mouse: bool,
    parse_key: impl Fn(&str) -> Option<String>,
    parse_mouse_button: impl Fn(&str) -> Option<u16>,
) -> NativeShortcutSet {
    let mut registrations = Vec::new();
    let statuses = commands
        .iter()
        .map(|command| {
            let (registration, unsupported_reason) =
                native_registration(command, supports_mouse, &parse_key, &parse_mouse_button);
            if let Some(registration) = registration {
                registrations.push(registration);
            }
            NativeBindingStatus {
                command_id: command.command_id.clone(),
                enabled: command.enabled,
                bound: command.enabled && unsupported_reason.is_none(),
                trigger_description: command.preferred_trigger.clone(),
                unsupported_reason,
            }
        })
        .collect();

    NativeShortcutSet {
        registrations,
        statuses,
    }
}

fn native_registration(
    command: &ShortcutCommand,
    supports_mouse: bool,
    parse_key: &impl Fn(&str) -> Option<String>,
    parse_mouse_button: &impl Fn(&str) -> Option<u16>,
) -> (Option<NativeShortcutRegistration>, Option<String>) {
    if !command.enabled {
        return (None, None);
    }
    let Some(raw_trigger) = command.preferred_trigger.as_deref() else {
        return (None, Some("No shortcut is configured.".to_owned()));
    };
    if command.trigger_kind == ShortcutTriggerKind::Mouse && !supports_mouse {
        return (
            None,
            Some("Mouse button shortcuts require native input support.".to_owned()),
        );
    }

    let Some(trigger) = parse_native_trigger(raw_trigger, parse_key, parse_mouse_button) else {
        return (
            None,
            Some(format!(
                "The active backend cannot understand shortcut trigger `{raw_trigger}`."
            )),
        );
    };
    (
        Some(NativeShortcutRegistration {
            command_id: command.command_id.clone(),
            trigger,
            behavior: command.behavior,
        }),
        None,
    )
}

fn parse_native_trigger(
    raw: &str,
    parse_key: &impl Fn(&str) -> Option<String>,
    parse_mouse_button: &impl Fn(&str) -> Option<u16>,
) -> Option<NativeTrigger> {
    let parts = trigger_parts(raw);
    let input_part = parts.last()?;
    let mut modifiers = HashSet::new();
    for part in &parts[..parts.len().saturating_sub(1)] {
        modifiers.insert(parse_modifier(part)?);
    }

    let input = if input_part.starts_with("Mouse") {
        NativeInput::MouseButton(parse_mouse_button(input_part)?)
    } else {
        NativeInput::Key(parse_key(input_part)?)
    };

    Some(NativeTrigger {
        modifiers,
        input,
        description: raw.to_owned(),
    })
}

fn trigger_parts(raw: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut rest = raw.trim();
    while let Some(stripped) = rest.strip_prefix('<') {
        let Some(end) = stripped.find('>') else {
            break;
        };
        parts.push(stripped[..end].trim().to_owned());
        rest = stripped[end + 1..].trim();
    }
    if !rest.is_empty() {
        parts.extend(
            rest.split('+')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .map(str::to_owned),
        );
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::{NativeShortcutMatcher, native_shortcut_set};
    use crate::desktop_integration::shortcut_config::{
        ShortcutBehavior, ShortcutCommand, ShortcutTriggerKind,
    };

    fn parse_key(key: &str) -> Option<String> {
        Some(
            match key {
                "M" => "M",
                "Control" => "Control",
                "Shift" => "Shift",
                "Alt" => "Alt",
                "Meta" => "Meta",
                key => key,
            }
            .to_owned(),
        )
    }

    fn parse_mouse(button: &str) -> Option<u16> {
        match button {
            "MouseBack" => Some(3),
            _ => None,
        }
    }

    #[test]
    fn parses_portal_style_keyboard_triggers() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.toggleMute".to_owned(),
            description: "Toggle mute".to_owned(),
            preferred_trigger: Some("CTRL+SHIFT+m".to_owned()),
            trigger_kind: ShortcutTriggerKind::Keyboard,
            behavior: ShortcutBehavior::Instant,
            enabled: true,
        }];
        let set = native_shortcut_set(&commands, true, parse_key, parse_mouse);

        assert_eq!(set.registrations.len(), 1);
        assert_eq!(set.statuses[0].command_id, "voice.toggleMute");
        assert!(set.statuses[0].enabled);
        assert!(set.statuses[0].bound);
        assert_eq!(
            set.statuses[0].trigger_description.as_deref(),
            Some("CTRL+SHIFT+m"),
        );
        assert_eq!(set.statuses[0].unsupported_reason, None);
    }

    #[test]
    fn hold_shortcuts_emit_press_and_release() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.pushToTalk".to_owned(),
            description: "Push to talk".to_owned(),
            preferred_trigger: Some("<Alt>MouseBack".to_owned()),
            trigger_kind: ShortcutTriggerKind::Mouse,
            behavior: ShortcutBehavior::Hold,
            enabled: true,
        }];
        let set = native_shortcut_set(&commands, true, parse_key, parse_mouse);
        let mut matcher = NativeShortcutMatcher::new(set.registrations);

        assert!(matcher.key_event("Alt", true).is_empty());
        let pressed = matcher.mouse_button_event(3, true);
        assert_eq!(pressed.len(), 1);
        assert_eq!(pressed[0].command_id, "voice.pushToTalk");
        assert!(matches!(
            pressed[0].action,
            tungstn_core::event_bus::GlobalShortcutAction::Pressed
        ));

        let released = matcher.mouse_button_event(3, false);
        assert_eq!(released.len(), 1);
        assert_eq!(released[0].command_id, "voice.pushToTalk");
        assert!(matches!(
            released[0].action,
            tungstn_core::event_bus::GlobalShortcutAction::Released
        ));
    }

    #[test]
    fn modifier_only_hold_shortcuts_emit_press_and_release() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.pushToTalk".to_owned(),
            description: "Push to talk".to_owned(),
            preferred_trigger: Some("Control".to_owned()),
            trigger_kind: ShortcutTriggerKind::Keyboard,
            behavior: ShortcutBehavior::Hold,
            enabled: true,
        }];
        let set = native_shortcut_set(&commands, true, parse_key, parse_mouse);
        let mut matcher = NativeShortcutMatcher::new(set.registrations);

        let pressed = matcher.key_event("Control", true);
        assert_eq!(pressed.len(), 1);
        assert_eq!(pressed[0].command_id, "voice.pushToTalk");
        assert!(matches!(
            pressed[0].action,
            tungstn_core::event_bus::GlobalShortcutAction::Pressed
        ));

        let released = matcher.key_event("Control", false);
        assert_eq!(released.len(), 1);
        assert_eq!(released[0].command_id, "voice.pushToTalk");
        assert!(matches!(
            released[0].action,
            tungstn_core::event_bus::GlobalShortcutAction::Released
        ));
    }

    #[test]
    fn instant_shortcuts_do_not_emit_release() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.toggleMute".to_owned(),
            description: "Toggle mute".to_owned(),
            preferred_trigger: Some("<Control>M".to_owned()),
            trigger_kind: ShortcutTriggerKind::Keyboard,
            behavior: ShortcutBehavior::Instant,
            enabled: true,
        }];
        let set = native_shortcut_set(&commands, true, parse_key, parse_mouse);
        let mut matcher = NativeShortcutMatcher::new(set.registrations);

        assert!(matcher.key_event("Control", true).is_empty());
        let pressed = matcher.key_event("M", true);
        assert_eq!(pressed.len(), 1);
        assert_eq!(pressed[0].command_id, "voice.toggleMute");
        assert!(matches!(
            pressed[0].action,
            tungstn_core::event_bus::GlobalShortcutAction::Pressed
        ));
        assert!(matcher.key_event("M", false).is_empty());
    }

    #[test]
    fn shortcut_set_reports_no_mouse_registrations_for_keyboard_only_bindings() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.toggleMute".to_owned(),
            description: "Toggle mute".to_owned(),
            preferred_trigger: Some("<Control>M".to_owned()),
            trigger_kind: ShortcutTriggerKind::Keyboard,
            behavior: ShortcutBehavior::Instant,
            enabled: true,
        }];
        let set = native_shortcut_set(&commands, true, parse_key, parse_mouse);

        assert!(!set.has_mouse_registrations());
    }

    #[test]
    fn shortcut_set_reports_mouse_registrations_for_enabled_mouse_bindings() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.pushToTalk".to_owned(),
            description: "Push to talk".to_owned(),
            preferred_trigger: Some("<Alt>MouseBack".to_owned()),
            trigger_kind: ShortcutTriggerKind::Mouse,
            behavior: ShortcutBehavior::Hold,
            enabled: true,
        }];
        let set = native_shortcut_set(&commands, true, parse_key, parse_mouse);

        assert!(set.has_mouse_registrations());
    }

    #[test]
    fn shortcut_set_ignores_disabled_mouse_bindings_for_mouse_registrations() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.pushToTalk".to_owned(),
            description: "Push to talk".to_owned(),
            preferred_trigger: Some("<Alt>MouseBack".to_owned()),
            trigger_kind: ShortcutTriggerKind::Mouse,
            behavior: ShortcutBehavior::Hold,
            enabled: false,
        }];
        let set = native_shortcut_set(&commands, true, parse_key, parse_mouse);

        assert!(!set.has_mouse_registrations());
    }
}
