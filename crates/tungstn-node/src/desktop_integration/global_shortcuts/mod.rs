#[cfg(any(not(target_os = "linux"), test))]
use std::collections::HashMap;
#[cfg(any(target_os = "linux", test))]
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast;
#[cfg(any(not(target_os = "linux"), test))]
use tungstn_core::event_bus::GlobalShortcutBindingStatus;
use tungstn_core::event_bus::{
    AppEvent, GlobalShortcutAction, GlobalShortcutsPortalState, GlobalShortcutsStatus,
};

#[cfg(target_os = "linux")]
use super::shortcut_config::ShortcutTriggerKind;
#[cfg(any(target_os = "linux", test))]
use super::shortcut_config::manifest_command_ids;
use super::shortcut_config::{ShortcutCommand, shortcut_commands, validate_command_manifest};
use crate::state::AppState;

mod controller;
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
pub(crate) use controller::NativeShortcutRecordRequest;
pub(crate) use controller::{
    GlobalShortcutController, GlobalShortcutsConfigureAction, GlobalShortcutsConfigureRequest,
};

#[cfg(target_os = "linux")]
mod linux_portal;
#[cfg(target_os = "linux")]
mod linux_xinput2;
#[cfg(target_os = "macos")]
mod macos_event_tap;
mod native;
mod runtime;
#[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
mod shortcut_helper;
mod trigger;
#[cfg(target_os = "windows")]
mod windows_raw_input;

pub(super) use runtime::GlobalShortcutRuntime;

const RETRY_DELAY: Duration = Duration::from_secs(30);
#[cfg(any(test, target_os = "linux", target_os = "windows", target_os = "macos"))]
const RELOAD_CHANNEL_CAPACITY: usize = 8;

pub(super) fn start(state: Arc<AppState>) -> GlobalShortcutRuntime {
    if let Err(error) = validate_command_manifest() {
        state
            .global_shortcuts()
            .publish_status(GlobalShortcutsStatus {
                state: GlobalShortcutsPortalState::Error,
                message: Some(format!("Invalid command manifest: {error}")),
                version: None,
                can_configure: false,
                pending_apply: false,
                #[cfg(target_os = "linux")]
                desktop_environment: desktop_environment(),
                #[cfg(not(target_os = "linux"))]
                desktop_environment: None,
                shortcuts: Vec::new(),
            });
        return GlobalShortcutRuntime::inactive();
    }

    #[cfg(target_os = "linux")]
    return linux_portal::start(state);

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    return native::start(state);

    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        native::start_unavailable(state);
        GlobalShortcutRuntime::inactive()
    }
}

pub(super) fn refresh_status(state: &AppState) -> bool {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        native::refresh_status(state)
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = state;
        false
    }
}

pub(super) async fn wait_for_reload_or_retry(reload_rx: &mut broadcast::Receiver<()>) -> bool {
    tokio::select! {
        signal = runtime::recv_reload_signal(reload_rx) => {
            matches!(signal, runtime::ReloadSignal::Requested)
        },
        _ = tokio::time::sleep(RETRY_DELAY) => true,
    }
}

pub(super) fn emit_shortcut_action(
    state: &AppState,
    command_id: String,
    action: GlobalShortcutAction,
) {
    state.app.events().emit(AppEvent::CommandRequested {
        command_id,
        action: Some(action),
    });
}

#[cfg(target_os = "linux")]
pub(super) fn desktop_environment() -> Option<String> {
    [
        "XDG_CURRENT_DESKTOP",
        "XDG_SESSION_DESKTOP",
        "DESKTOP_SESSION",
    ]
    .iter()
    .find_map(|key| std::env::var(key).ok())
    .and_then(|value| normalize_desktop_environment(&value))
}

#[cfg(target_os = "linux")]
fn normalize_desktop_environment(value: &str) -> Option<String> {
    value
        .split(':')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| {
            let lower = part.to_ascii_lowercase();
            if lower.contains("gnome") {
                "GNOME".to_owned()
            } else if lower.contains("kde") || lower.contains("plasma") {
                "KDE Plasma".to_owned()
            } else if lower.contains("hyprland") {
                "Hyprland".to_owned()
            } else if lower.contains("sway") {
                "Sway".to_owned()
            } else {
                part.to_owned()
            }
        })
        .next()
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn activation_ids() -> anyhow::Result<HashSet<String>> {
    Ok(manifest_command_ids()?.into_iter().collect())
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn normalize_shortcut_id(
    shortcut_id: &str,
    known_ids: &HashSet<String>,
) -> Option<String> {
    if known_ids.contains(shortcut_id) {
        return Some(shortcut_id.to_owned());
    }

    for (separator_index, _) in shortcut_id.match_indices(':') {
        let command_id = &shortcut_id[separator_index + 1..];
        if known_ids.contains(command_id) {
            return Some(command_id.to_owned());
        }
    }

    None
}

#[cfg(target_os = "linux")]
pub(super) fn unsupported_reason_for_backend(
    command: &ShortcutCommand,
    supports_mouse: bool,
) -> Option<&'static str> {
    if !command.enabled {
        return None;
    }
    match command.trigger_kind {
        ShortcutTriggerKind::Mouse if !supports_mouse => {
            Some("Mouse button shortcuts require compositor or native hook support.")
        }
        ShortcutTriggerKind::Keyboard
        | ShortcutTriggerKind::Mouse
        | ShortcutTriggerKind::Unassigned => None,
    }
}

#[cfg(any(not(target_os = "linux"), test))]
pub(super) fn status_from_native_bindings(
    state: GlobalShortcutsPortalState,
    message: Option<String>,
    commands: &[ShortcutCommand],
    bindings: &[NativeBindingStatus],
) -> GlobalShortcutsStatus {
    let by_id = bindings
        .iter()
        .map(|binding| (binding.command_id.as_str(), binding))
        .collect::<HashMap<_, _>>();
    let has_unsupported = bindings
        .iter()
        .any(|binding| binding.unsupported_reason.is_some());
    let message = message.or_else(|| {
        has_unsupported
            .then(|| "Some configured shortcuts are unsupported by the active backend.".to_owned())
    });

    GlobalShortcutsStatus {
        state,
        message,
        version: None,
        can_configure: false,
        pending_apply: false,
        desktop_environment: None,
        shortcuts: commands
            .iter()
            .map(|command| {
                let binding = by_id.get(command.command_id.as_str());
                let unsupported_reason =
                    binding.and_then(|binding| binding.unsupported_reason.clone());
                let bound = command.enabled
                    && unsupported_reason.is_none()
                    && binding.is_some_and(|binding| binding.bound);
                GlobalShortcutBindingStatus {
                    command_id: command.command_id.clone(),
                    description: command.description.clone(),
                    preferred_trigger: command.preferred_trigger.clone(),
                    trigger_description: bound
                        .then(|| {
                            binding
                                .and_then(|binding| binding.trigger_description.clone())
                                .or_else(|| command.preferred_trigger.clone())
                                .unwrap_or_default()
                        })
                        .filter(|description| !description.is_empty()),
                    bound,
                    unsupported_reason,
                }
            })
            .collect(),
    }
}

#[cfg(any(not(target_os = "linux"), test))]
pub(super) fn native_state(bindings: &[NativeBindingStatus]) -> GlobalShortcutsPortalState {
    let ready = bindings
        .iter()
        .filter(|binding| binding.enabled)
        .all(|binding| binding.bound && binding.unsupported_reason.is_none());
    if ready {
        GlobalShortcutsPortalState::Ready
    } else {
        GlobalShortcutsPortalState::NeedsSetup
    }
}

#[derive(Debug, Clone)]
pub(super) struct NativeBindingStatus {
    pub command_id: String,
    pub enabled: bool,
    pub bound: bool,
    pub trigger_description: Option<String>,
    pub unsupported_reason: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::{activation_ids, normalize_shortcut_id};
    use std::collections::HashSet;

    mod retry_policy;

    fn known_ids() -> HashSet<String> {
        HashSet::from([
            "voice.toggleMute".to_owned(),
            "voice.toggleDeafen".to_owned(),
        ])
    }

    #[test]
    fn normalize_shortcut_id_accepts_plain_command_ids() {
        assert_eq!(
            normalize_shortcut_id("voice.toggleMute", &known_ids()).as_deref(),
            Some("voice.toggleMute"),
        );
    }

    #[test]
    fn normalize_shortcut_id_strips_compositor_app_prefixes() {
        assert_eq!(
            normalize_shortcut_id("electron:voice.toggleMute", &known_ids()).as_deref(),
            Some("voice.toggleMute"),
        );
        assert_eq!(
            normalize_shortcut_id("chat.tungstn:voice.toggleMute", &known_ids()).as_deref(),
            Some("voice.toggleMute"),
        );
        assert_eq!(
            normalize_shortcut_id(":voice.toggleMute", &known_ids()).as_deref(),
            Some("voice.toggleMute"),
        );
        assert_eq!(
            normalize_shortcut_id("electron:electron:voice.toggleMute", &known_ids()).as_deref(),
            Some("voice.toggleMute"),
        );
    }

    #[test]
    fn normalize_shortcut_id_rejects_unknown_shortcuts() {
        assert_eq!(
            normalize_shortcut_id("electron:voice.unknown", &known_ids()),
            None,
        );
    }

    #[test]
    fn activation_ids_accept_manifest_commands_even_when_not_configured() {
        let configured_ids = HashSet::from(["voice.toggleDeafen".to_owned()]);
        assert_eq!(
            normalize_shortcut_id("electron:voice.toggleMute", &configured_ids),
            None,
        );

        let ids = activation_ids()
            .expect("manifest should parse")
            .into_iter()
            .collect::<HashSet<_>>();
        assert_eq!(
            normalize_shortcut_id("electron:voice.toggleMute", &ids).as_deref(),
            Some("voice.toggleMute"),
        );
    }
}
