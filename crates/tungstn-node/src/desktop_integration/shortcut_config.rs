use std::collections::HashMap;

use serde::Deserialize;
use tungstn_ipc_types::PreferenceValue;

use crate::state::AppState;

const APP_COMMAND_MANIFEST: &str =
    include_str!("../../../../desktop/shared/app-command-manifest.json");
const SYSTEM_SHORTCUTS_PREF_KEY: &str = "shortcuts.system_bindings";

#[derive(Debug, Deserialize)]
struct ManifestEntry {
    id: String,
    title: String,
    #[expect(
        dead_code,
        reason = "the manifest domain is validated by deserialization but not needed for shortcut mapping"
    )]
    domain: String,
    #[serde(rename = "globalShortcut")]
    global_shortcut: Option<ManifestGlobalShortcut>,
}

#[derive(Debug, Deserialize)]
struct ManifestGlobalShortcut {
    description: String,
    #[serde(rename = "preferredTrigger")]
    preferred_trigger: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SystemShortcutPreference {
    command_id: String,
    preferred_trigger: Option<String>,
    enabled: Option<bool>,
}

#[derive(Debug, Clone)]
pub(super) struct ShortcutCommand {
    pub command_id: String,
    pub description: String,
    pub preferred_trigger: Option<String>,
    pub trigger_kind: ShortcutTriggerKind,
    pub behavior: ShortcutBehavior,
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ShortcutTriggerKind {
    Keyboard,
    Mouse,
    Unassigned,
}

pub(super) use tungstn_shortcuts::matcher::ShortcutBehavior;

pub(super) fn validate_command_manifest() -> anyhow::Result<()> {
    serde_json::from_str::<Vec<ManifestEntry>>(APP_COMMAND_MANIFEST)?;
    Ok(())
}

pub(super) fn shortcut_commands(state: &AppState) -> anyhow::Result<Vec<ShortcutCommand>> {
    let entries = serde_json::from_str::<Vec<ManifestEntry>>(APP_COMMAND_MANIFEST)?;
    let by_id = entries
        .iter()
        .map(|entry| (entry.id.as_str(), entry))
        .collect::<HashMap<_, _>>();

    match state.app.preferences().get(SYSTEM_SHORTCUTS_PREF_KEY) {
        PreferenceValue::String(raw) if raw.trim().is_empty() => Ok(default_commands(&entries)),
        PreferenceValue::String(raw) => {
            let configured = serde_json::from_str::<Vec<SystemShortcutPreference>>(&raw)?;
            Ok(configured
                .into_iter()
                .filter_map(|configured| {
                    let entry = by_id.get(configured.command_id.as_str())?;
                    let manifest_shortcut = entry.global_shortcut.as_ref();
                    let preferred_trigger = configured
                        .preferred_trigger
                        .filter(|trigger| !trigger.trim().is_empty())
                        .or_else(|| {
                            manifest_shortcut.map(|shortcut| shortcut.preferred_trigger.clone())
                        });
                    Some(ShortcutCommand {
                        command_id: entry.id.clone(),
                        description: manifest_shortcut
                            .map(|shortcut| shortcut.description.clone())
                            .unwrap_or_else(|| entry.title.clone()),
                        trigger_kind: shortcut_trigger_kind(preferred_trigger.as_deref()),
                        preferred_trigger,
                        behavior: shortcut_behavior(&entry.id),
                        enabled: configured.enabled != Some(false),
                    })
                })
                .collect())
        }
        _ => Ok(default_commands(&entries)),
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn manifest_command_ids() -> anyhow::Result<Vec<String>> {
    let entries = serde_json::from_str::<Vec<ManifestEntry>>(APP_COMMAND_MANIFEST)?;
    Ok(entries.into_iter().map(|entry| entry.id).collect())
}

pub(super) fn is_mouse_trigger(trigger: &str) -> bool {
    trigger
        .split(['<', '>', '+'])
        .any(|part| part.trim_start().starts_with("Mouse"))
}

fn shortcut_trigger_kind(trigger: Option<&str>) -> ShortcutTriggerKind {
    match trigger {
        Some(trigger) if is_mouse_trigger(trigger) => ShortcutTriggerKind::Mouse,
        Some(_) => ShortcutTriggerKind::Keyboard,
        None => ShortcutTriggerKind::Unassigned,
    }
}

fn shortcut_behavior(command_id: &str) -> ShortcutBehavior {
    if command_id == "voice.pushToTalk" {
        ShortcutBehavior::Hold
    } else {
        ShortcutBehavior::Instant
    }
}

fn default_commands(entries: &[ManifestEntry]) -> Vec<ShortcutCommand> {
    entries
        .iter()
        .filter_map(|entry| {
            let shortcut = entry.global_shortcut.as_ref()?;
            Some(ShortcutCommand {
                command_id: entry.id.clone(),
                description: shortcut.description.clone(),
                preferred_trigger: Some(shortcut.preferred_trigger.clone()),
                trigger_kind: shortcut_trigger_kind(Some(&shortcut.preferred_trigger)),
                behavior: shortcut_behavior(&entry.id),
                enabled: true,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    use tungstn_core::App;
    #[cfg(target_os = "linux")]
    use tungstn_ipc_types::PreferenceValue;

    #[cfg(target_os = "linux")]
    use super::{SYSTEM_SHORTCUTS_PREF_KEY, shortcut_commands};
    use super::{ShortcutBehavior, ShortcutTriggerKind, is_mouse_trigger, shortcut_behavior};
    #[cfg(target_os = "linux")]
    use crate::state::AppState;

    #[test]
    fn mouse_trigger_detection_accepts_mouse_buttons() {
        assert!(is_mouse_trigger("MouseBack"));
        assert!(is_mouse_trigger("<Alt>MouseForward"));
        assert!(!is_mouse_trigger("<Control><Shift>M"));
    }

    #[test]
    fn push_to_talk_is_hold_behavior() {
        assert_eq!(
            shortcut_behavior("voice.pushToTalk"),
            ShortcutBehavior::Hold
        );
        assert_eq!(
            shortcut_behavior("voice.toggleMute"),
            ShortcutBehavior::Instant
        );
    }

    #[test]
    fn trigger_kind_variants_remain_distinct() {
        assert_ne!(ShortcutTriggerKind::Keyboard, ShortcutTriggerKind::Mouse);
        assert_ne!(ShortcutTriggerKind::Mouse, ShortcutTriggerKind::Unassigned);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_portal_uses_one_command_for_both_hold_phases() {
        let data_dir = std::env::temp_dir().join(format!(
            "tungstn-shortcut-config-hold-{}",
            std::process::id()
        ));
        let app = App::new(data_dir.clone()).expect("create shortcut config test app");
        app.preferences().set(
            SYSTEM_SHORTCUTS_PREF_KEY,
            PreferenceValue::String(
                r#"[{"commandId":"voice.pushToTalk","preferredTrigger":"MouseForward","enabled":true}]"#
                    .to_owned(),
            ),
        );
        let state = AppState::new_for_test(app);

        let commands = shortcut_commands(&state).expect("load shortcut commands");

        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].command_id, "voice.pushToTalk");
        assert_eq!(commands[0].behavior, ShortcutBehavior::Hold);
        drop(state);
        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn soundboard_hotkeys_are_in_manifest_disabled_by_default_and_configurable() {
        use super::{
            SYSTEM_SHORTCUTS_PREF_KEY, manifest_command_ids, shortcut_commands,
            validate_command_manifest,
        };
        use crate::state::AppState;
        use tungstn_core::App;
        use tungstn_ipc_types::PreferenceValue;

        validate_command_manifest().expect("command manifest must deserialize cleanly");
        let ids = manifest_command_ids().expect("load manifest command IDs");
        for slot in 1..=8 {
            let expected = format!("soundboard.favorite.{slot}");
            assert!(ids.contains(&expected), "manifest must contain {expected}");
        }
        assert!(
            ids.contains(&"soundboard.stopAll".to_owned()),
            "manifest must contain soundboard.stopAll"
        );

        let data_dir = std::env::temp_dir().join(format!(
            "tungstn-shortcut-config-soundboard-{}",
            std::process::id()
        ));
        let app = App::new(data_dir.clone()).expect("create soundboard shortcut test app");
        let state = AppState::new_for_test(app.clone());

        // By default, zero soundboard commands are bound/enabled.
        let defaults = shortcut_commands(&state).expect("load default shortcut commands");
        assert!(
            defaults
                .iter()
                .all(|cmd| !cmd.command_id.starts_with("soundboard.")),
            "soundboard commands must NOT be enabled by default: {defaults:?}"
        );

        // Once the user configures bindings, they resolve with Instant behavior and manifest titles.
        app.preferences().set(
            SYSTEM_SHORTCUTS_PREF_KEY,
            PreferenceValue::String(
                r#"[
                    {"commandId":"soundboard.favorite.1","preferredTrigger":"CTRL+ALT+1","enabled":true},
                    {"commandId":"soundboard.stopAll","preferredTrigger":"CTRL+ALT+0","enabled":true}
                ]"#
                .to_owned(),
            ),
        );
        let configured = shortcut_commands(&state).expect("load configured soundboard shortcuts");
        assert_eq!(configured.len(), 2);
        assert_eq!(configured[0].command_id, "soundboard.favorite.1");
        assert_eq!(configured[0].description, "Play favorite sound 1");
        assert_eq!(
            configured[0].preferred_trigger.as_deref(),
            Some("CTRL+ALT+1")
        );
        assert_eq!(configured[0].behavior, ShortcutBehavior::Instant);
        assert!(configured[0].enabled);

        assert_eq!(configured[1].command_id, "soundboard.stopAll");
        assert_eq!(configured[1].description, "Stop all soundboard audio");
        assert_eq!(
            configured[1].preferred_trigger.as_deref(),
            Some("CTRL+ALT+0")
        );
        assert_eq!(configured[1].behavior, ShortcutBehavior::Instant);
        assert!(configured[1].enabled);

        drop(state);
        let _ = std::fs::remove_dir_all(data_dir);
    }
}
