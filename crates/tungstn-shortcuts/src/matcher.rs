//! Native binding matching. Only matched commands cross the helper pipe.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use tungstn_ipc_types::events::GlobalShortcutAction;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ShortcutBehavior {
    Instant,
    Hold,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NativeModifier {
    Control,
    Alt,
    Shift,
    Meta,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, Hash)]
pub enum NativeInput {
    Key(String),
    MouseButton(u16),
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct NativeTrigger {
    pub modifiers: HashSet<NativeModifier>,
    pub input: NativeInput,
    pub description: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct NativeShortcutRegistration {
    pub command_id: String,
    pub trigger: NativeTrigger,
    pub behavior: ShortcutBehavior,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct NativeShortcutEvent {
    pub command_id: String,
    pub action: GlobalShortcutAction,
}

#[derive(Debug, Default)]
pub struct NativeShortcutMatcher {
    registrations: Vec<NativeShortcutRegistration>,
    pressed_keys: HashSet<String>,
    pressed_mouse_buttons: HashSet<u16>,
    active_commands: HashSet<String>,
}

impl NativeShortcutMatcher {
    pub fn new(registrations: Vec<NativeShortcutRegistration>) -> Self {
        Self {
            registrations,
            pressed_keys: HashSet::new(),
            pressed_mouse_buttons: HashSet::new(),
            active_commands: HashSet::new(),
        }
    }

    pub fn key_event(&mut self, key: impl Into<String>, pressed: bool) -> Vec<NativeShortcutEvent> {
        let key = key.into();
        let changed = if pressed {
            self.pressed_keys.insert(key)
        } else {
            self.pressed_keys.remove(key.as_str())
        };
        if !changed {
            return Vec::new();
        }
        self.events_after_state_change()
    }

    pub fn mouse_button_event(&mut self, button: u16, pressed: bool) -> Vec<NativeShortcutEvent> {
        let changed = if pressed {
            self.pressed_mouse_buttons.insert(button)
        } else {
            self.pressed_mouse_buttons.remove(&button)
        };
        if !changed {
            return Vec::new();
        }
        self.events_after_state_change()
    }

    fn events_after_state_change(&mut self) -> Vec<NativeShortcutEvent> {
        let mut events = Vec::new();
        for registration in &self.registrations {
            let command_id = registration.command_id.as_str();
            let active = self.registration_is_active(registration);
            let was_active = self.active_commands.contains(command_id);
            match (registration.behavior, active, was_active) {
                (ShortcutBehavior::Instant, true, false) => {
                    self.active_commands.insert(registration.command_id.clone());
                    events.push(NativeShortcutEvent {
                        command_id: registration.command_id.clone(),
                        action: GlobalShortcutAction::Pressed,
                    });
                }
                (ShortcutBehavior::Instant, false, true) => {
                    self.active_commands.remove(command_id);
                }
                (ShortcutBehavior::Hold, true, false) => {
                    self.active_commands.insert(registration.command_id.clone());
                    events.push(NativeShortcutEvent {
                        command_id: registration.command_id.clone(),
                        action: GlobalShortcutAction::Pressed,
                    });
                }
                (ShortcutBehavior::Hold, false, true) => {
                    self.active_commands.remove(command_id);
                    events.push(NativeShortcutEvent {
                        command_id: registration.command_id.clone(),
                        action: GlobalShortcutAction::Released,
                    });
                }
                _ => {}
            }
        }
        events
    }

    fn registration_is_active(&self, registration: &NativeShortcutRegistration) -> bool {
        let mut active_modifiers = self.current_modifiers();
        if let NativeInput::Key(key) = &registration.trigger.input
            && let Some(input_modifier) = parse_modifier(key)
        {
            active_modifiers.remove(&input_modifier);
        }
        if active_modifiers != registration.trigger.modifiers {
            return false;
        }
        match &registration.trigger.input {
            NativeInput::Key(key) => self.pressed_keys.contains(key),
            NativeInput::MouseButton(button) => self.pressed_mouse_buttons.contains(button),
        }
    }

    fn current_modifiers(&self) -> HashSet<NativeModifier> {
        let mut modifiers = HashSet::new();
        if self.pressed_keys.contains("Control") {
            modifiers.insert(NativeModifier::Control);
        }
        if self.pressed_keys.contains("Alt") {
            modifiers.insert(NativeModifier::Alt);
        }
        if self.pressed_keys.contains("Shift") {
            modifiers.insert(NativeModifier::Shift);
        }
        if self.pressed_keys.contains("Meta") {
            modifiers.insert(NativeModifier::Meta);
        }
        modifiers
    }
}

pub fn parse_modifier(part: &str) -> Option<NativeModifier> {
    match part.to_ascii_lowercase().as_str() {
        "control" | "ctrl" | "mod" | "commandorcontrol" | "primary" => {
            Some(NativeModifier::Control)
        }
        "alt" | "option" => Some(NativeModifier::Alt),
        "shift" => Some(NativeModifier::Shift),
        "logo" | "meta" | "super" | "command" => Some(NativeModifier::Meta),
        _ => None,
    }
}
