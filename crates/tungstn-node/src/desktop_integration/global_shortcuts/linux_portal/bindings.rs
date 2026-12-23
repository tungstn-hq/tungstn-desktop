use std::collections::{HashMap, HashSet};

use ashpd::desktop::global_shortcuts::{NewShortcut, Shortcut};
use tungstn_core::event_bus::{
    GlobalShortcutBindingStatus, GlobalShortcutsPortalState, GlobalShortcutsStatus,
};

use super::mouse_backend::{
    LinuxMouseShortcutBackendStatus, portal_unsupported_reason, uses_native_mouse_backend,
};
use super::portal::CONFIGURE_SHORTCUTS_MIN_VERSION;
use crate::desktop_integration::shortcut_config::{ShortcutBehavior, ShortcutCommand};

pub(super) fn portal_can_configure(version: u32) -> bool {
    version >= CONFIGURE_SHORTCUTS_MIN_VERSION
}

pub(super) fn bind_on_explicit_apply(version: u32) -> bool {
    !portal_can_configure(version)
        && matches!(
            super::super::desktop_environment().as_deref(),
            Some("KDE Plasma" | "GNOME")
        )
}

pub(super) fn session_binding_command_ids<'a>(
    commands: &'a [ShortcutCommand],
    listed_shortcut_ids: &HashSet<String>,
) -> Option<Vec<&'a str>> {
    session_binding_command_ids_by_status(commands, listed_shortcut_ids, |_| false)
}

pub(super) fn session_binding_command_ids_with_preferred_triggers<'a>(
    commands: &'a [ShortcutCommand],
    shortcuts: &[Shortcut],
) -> Option<Vec<&'a str>> {
    let by_id = shortcut_map(shortcuts);
    let listed_shortcut_ids = by_id.keys().map(|id| (*id).to_owned()).collect();
    session_binding_command_ids_by_status(commands, &listed_shortcut_ids, |command| {
        preferred_trigger_needs_apply(command, by_id.get(command.command_id.as_str()).copied())
    })
}

fn session_binding_command_ids_by_status<'a>(
    commands: &'a [ShortcutCommand],
    listed_shortcut_ids: &HashSet<String>,
    binding_needs_update: impl Fn(&ShortcutCommand) -> bool,
) -> Option<Vec<&'a str>> {
    let desired_command_ids = commands
        .iter()
        .filter(|command| is_portal_bindable(command))
        .map(|command| command.command_id.as_str())
        .collect::<Vec<_>>();
    let listed_matches_desired = listed_shortcut_ids.len() == desired_command_ids.len()
        && desired_command_ids
            .iter()
            .all(|command_id| listed_shortcut_ids.contains(*command_id));
    let listed_triggers_match_desired = commands
        .iter()
        .filter(|command| is_portal_bindable(command))
        .all(|command| !binding_needs_update(command));

    if listed_matches_desired && listed_triggers_match_desired {
        None
    } else {
        Some(desired_command_ids)
    }
}

fn preferred_trigger_needs_apply(command: &ShortcutCommand, shortcut: Option<&Shortcut>) -> bool {
    let Some(preferred_trigger) = command
        .preferred_trigger
        .as_deref()
        .and_then(xdg_preferred_trigger)
    else {
        return false;
    };
    let Some(shortcut) = shortcut else {
        return false;
    };
    xdg_preferred_trigger(shortcut.trigger_description()).as_deref()
        != Some(preferred_trigger.as_str())
}

pub(super) fn new_shortcuts_for_ids(
    commands: &[ShortcutCommand],
    command_ids: &[&str],
) -> Vec<NewShortcut> {
    let command_ids = command_ids.iter().copied().collect::<HashSet<_>>();
    commands
        .iter()
        .filter(|command| command_ids.contains(command.command_id.as_str()))
        .map(new_shortcut_for_command)
        .collect()
}

pub(super) fn new_shortcuts_with_preferred_triggers(
    commands: &[ShortcutCommand],
) -> Vec<NewShortcut> {
    commands
        .iter()
        .filter(|command| is_portal_bindable(command) && command.preferred_trigger.is_some())
        .map(new_shortcut_for_command)
        .collect()
}

fn new_shortcut_for_command(command: &ShortcutCommand) -> NewShortcut {
    let shortcut = NewShortcut::new(&command.command_id, &command.description);
    if let Some(preferred_trigger) = command
        .preferred_trigger
        .as_deref()
        .and_then(xdg_preferred_trigger)
    {
        shortcut.preferred_trigger(Some(preferred_trigger.as_str()))
    } else {
        shortcut
    }
}

fn xdg_preferred_trigger(raw: &str) -> Option<String> {
    let parts = shortcut_trigger_parts(raw);
    let key = parts.last()?;
    let mut normalized = Vec::<String>::with_capacity(parts.len());
    for modifier in &parts[..parts.len().saturating_sub(1)] {
        normalized.push(xdg_modifier_name(modifier)?.to_owned());
    }
    normalized.push(xdg_key_name(key));
    Some(normalized.join("+"))
}

fn shortcut_trigger_parts(raw: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut rest = raw.trim();
    while let Some(stripped) = rest.strip_prefix('<') {
        let Some(end) = stripped.find('>') else {
            break;
        };
        let modifier = stripped[..end].trim();
        if !modifier.is_empty() {
            parts.push(modifier);
        }
        rest = stripped[end + 1..].trim();
    }
    if !rest.is_empty() {
        parts.extend(
            rest.split('+')
                .map(str::trim)
                .filter(|part| !part.is_empty()),
        );
    }
    parts
}

fn xdg_modifier_name(modifier: &str) -> Option<&'static str> {
    match modifier.to_ascii_lowercase().as_str() {
        "mod" | "commandorcontrol" | "control" | "ctrl" | "primary" => Some("CTRL"),
        "shift" => Some("SHIFT"),
        "alt" | "option" => Some("ALT"),
        "logo" | "meta" | "super" | "command" => Some("LOGO"),
        _ => None,
    }
}

fn xdg_key_name(key: &str) -> String {
    match key {
        "ArrowUp" => "Up".to_owned(),
        "ArrowDown" => "Down".to_owned(),
        "ArrowLeft" => "Left".to_owned(),
        "ArrowRight" => "Right".to_owned(),
        "Enter" => "Return".to_owned(),
        "Space" => "space".to_owned(),
        _ if key.len() == 1 => key.to_ascii_lowercase(),
        _ => key.to_owned(),
    }
}

fn is_portal_bindable(command: &ShortcutCommand) -> bool {
    command.enabled
        && portal_unsupported_reason(command).is_none()
        && matches!(
            command.behavior,
            ShortcutBehavior::Instant | ShortcutBehavior::Hold
        )
}

pub(super) fn active_session_shortcut_ids(commands: &[ShortcutCommand]) -> HashSet<String> {
    commands
        .iter()
        .filter(|command| is_portal_bindable(command))
        .map(|command| command.command_id.clone())
        .collect()
}

pub(super) fn active_portal_command_id(
    shortcut_id: &str,
    known_ids: &HashSet<String>,
    active_ids: &HashSet<String>,
) -> Option<String> {
    let command_id = super::super::normalize_shortcut_id(shortcut_id, known_ids)?;
    active_ids
        .contains(command_id.as_str())
        .then_some(command_id)
}

pub(super) fn status_state(
    commands: &[ShortcutCommand],
    shortcuts: &[Shortcut],
    native_mouse: &LinuxMouseShortcutBackendStatus,
) -> GlobalShortcutsPortalState {
    let by_id = shortcut_map(shortcuts);
    let ready = commands
        .iter()
        .filter(|command| command.enabled)
        .all(|command| {
            command_binding_status(
                command,
                by_id.get(command.command_id.as_str()),
                native_mouse,
            )
            .is_some_and(|status| status.bound)
        });
    if ready {
        GlobalShortcutsPortalState::Ready
    } else {
        GlobalShortcutsPortalState::NeedsSetup
    }
}

pub(super) fn status_from_bindings(
    state: GlobalShortcutsPortalState,
    message: Option<String>,
    version: Option<u32>,
    can_configure: bool,
    commands: &[ShortcutCommand],
    shortcuts: &[Shortcut],
    native_mouse: &LinuxMouseShortcutBackendStatus,
) -> GlobalShortcutsStatus {
    let by_id = shortcut_map(shortcuts);
    let binding_statuses = commands
        .iter()
        .map(|command| {
            command_binding_status(
                command,
                by_id.get(command.command_id.as_str()),
                native_mouse,
            )
            .unwrap_or_else(|| GlobalShortcutBindingStatus {
                command_id: command.command_id.clone(),
                description: command.description.clone(),
                preferred_trigger: command.preferred_trigger.clone(),
                bound: false,
                trigger_description: None,
                unsupported_reason: None,
            })
        })
        .collect::<Vec<_>>();
    let has_unsupported = binding_statuses
        .iter()
        .any(|binding| binding.unsupported_reason.is_some());
    let message = message
        .or_else(|| native_mouse.message.clone())
        .or_else(|| {
            has_unsupported.then(|| {
                "Some configured shortcuts are unsupported by the active backend.".to_owned()
            })
        });
    GlobalShortcutsStatus {
        state,
        message,
        version,
        can_configure,
        pending_apply: false,
        desktop_environment: super::super::desktop_environment(),
        shortcuts: binding_statuses,
    }
}

fn command_binding_status(
    command: &ShortcutCommand,
    shortcut: Option<&&Shortcut>,
    native_mouse: &LinuxMouseShortcutBackendStatus,
) -> Option<GlobalShortcutBindingStatus> {
    if uses_native_mouse_backend(command) {
        let binding = native_mouse.bindings.get(command.command_id.as_str());
        let unsupported_reason = binding.and_then(|binding| binding.unsupported_reason.clone());
        let trigger_description = binding
            .and_then(|binding| binding.trigger_description.clone())
            .or_else(|| command.preferred_trigger.clone())
            .filter(|description| !description.is_empty());
        return Some(GlobalShortcutBindingStatus {
            command_id: command.command_id.clone(),
            description: command.description.clone(),
            preferred_trigger: command.preferred_trigger.clone(),
            bound: command.enabled
                && unsupported_reason.is_none()
                && binding.is_some_and(|binding| binding.bound),
            trigger_description: (command.enabled && unsupported_reason.is_none())
                .then_some(trigger_description)
                .flatten(),
            unsupported_reason,
        });
    }

    let portal_trigger_description = shortcut
        .map(|shortcut| shortcut.trigger_description().to_owned())
        .filter(|description| !description.is_empty());
    let unsupported_reason = portal_unsupported_reason(command).map(str::to_owned);
    let trigger_description = if command.enabled && unsupported_reason.is_none() {
        portal_trigger_description
    } else {
        None
    };
    Some(GlobalShortcutBindingStatus {
        command_id: command.command_id.clone(),
        description: command.description.clone(),
        preferred_trigger: command.preferred_trigger.clone(),
        bound: command.enabled && unsupported_reason.is_none() && trigger_description.is_some(),
        trigger_description,
        unsupported_reason,
    })
}

pub(super) fn with_pending_apply(
    mut status: GlobalShortcutsStatus,
    pending_apply: bool,
) -> GlobalShortcutsStatus {
    status.pending_apply = pending_apply;
    status
}

fn shortcut_map(shortcuts: &[Shortcut]) -> HashMap<&str, &Shortcut> {
    shortcuts
        .iter()
        .map(|shortcut| (shortcut.id(), shortcut))
        .collect()
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::{
        active_portal_command_id, portal_can_configure, session_binding_command_ids,
        session_binding_command_ids_by_status, xdg_preferred_trigger,
    };
    use crate::desktop_integration::shortcut_config::{
        ShortcutBehavior, ShortcutCommand, ShortcutTriggerKind,
    };

    #[test]
    fn portal_session_skips_shortcuts_already_listed_by_the_portal() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.toggleMute".to_owned(),
            description: "Toggle voice mute".to_owned(),
            preferred_trigger: Some("CTRL+SHIFT+m".to_owned()),
            trigger_kind: ShortcutTriggerKind::Keyboard,
            behavior: ShortcutBehavior::Instant,
            enabled: true,
        }];
        let listed_shortcut_ids = HashSet::from(["voice.toggleMute".to_owned()]);

        assert!(session_binding_command_ids(&commands, &listed_shortcut_ids).is_none());
    }

    #[test]
    fn portal_session_detects_pending_preferred_trigger_changes() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.toggleMute".to_owned(),
            description: "Toggle voice mute".to_owned(),
            preferred_trigger: Some("CTRL+SHIFT+m".to_owned()),
            trigger_kind: ShortcutTriggerKind::Keyboard,
            behavior: ShortcutBehavior::Instant,
            enabled: true,
        }];
        let listed_shortcut_ids = HashSet::from(["voice.toggleMute".to_owned()]);

        assert_eq!(
            session_binding_command_ids_by_status(&commands, &listed_shortcut_ids, |command| {
                command.command_id == "voice.toggleMute"
            }),
            Some(vec!["voice.toggleMute"]),
        );
    }

    #[test]
    fn portal_session_clears_listed_shortcuts_when_none_are_configured() {
        let listed_shortcut_ids = HashSet::from(["voice.toggleMute".to_owned()]);

        assert_eq!(
            session_binding_command_ids(&[], &listed_shortcut_ids),
            Some(Vec::new()),
        );
    }

    #[test]
    fn portal_session_skips_bind_when_no_shortcuts_are_configured_or_listed() {
        let listed_shortcut_ids = HashSet::new();

        assert!(session_binding_command_ids(&[], &listed_shortcut_ids).is_none());
    }

    #[test]
    fn portal_session_rebinds_full_desired_set_when_shortcuts_changed() {
        let commands = vec![ShortcutCommand {
            command_id: "voice.pushToTalk".to_owned(),
            description: "Push to talk".to_owned(),
            preferred_trigger: Some("MouseBack".to_owned()),
            trigger_kind: ShortcutTriggerKind::Mouse,
            behavior: ShortcutBehavior::Hold,
            enabled: true,
        }];
        let listed_shortcut_ids = HashSet::from(["voice.toggleMute".to_owned()]);

        assert_eq!(
            session_binding_command_ids(&commands, &listed_shortcut_ids),
            Some(vec!["voice.pushToTalk"]),
        );
    }

    #[test]
    fn portal_events_ignore_manifest_commands_outside_the_current_session() {
        let known_ids =
            HashSet::from(["voice.pushToTalk".to_owned(), "voice.toggleMute".to_owned()]);
        let active_ids = HashSet::from(["voice.toggleMute".to_owned()]);

        assert_eq!(
            active_portal_command_id("voice.toggleMute", &known_ids, &active_ids),
            Some("voice.toggleMute".to_owned()),
        );
        assert_eq!(
            active_portal_command_id("voice.pushToTalk", &known_ids, &active_ids),
            None,
        );
    }

    #[test]
    fn portal_configure_requires_version_two() {
        assert!(!portal_can_configure(0));
        assert!(!portal_can_configure(1));
        assert!(portal_can_configure(2));
    }

    #[test]
    fn preferred_triggers_are_normalized_to_xdg_shortcut_syntax() {
        assert_eq!(
            xdg_preferred_trigger("<Control><Shift>M").as_deref(),
            Some("CTRL+SHIFT+m"),
        );
        assert_eq!(
            xdg_preferred_trigger("<Super><Shift>M").as_deref(),
            Some("LOGO+SHIFT+m"),
        );
        assert_eq!(
            xdg_preferred_trigger("CTRL+SHIFT+m").as_deref(),
            Some("CTRL+SHIFT+m"),
        );
    }
}
