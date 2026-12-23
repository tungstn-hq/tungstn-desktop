use ashpd::desktop::global_shortcuts::{NewShortcut, Shortcut};
use tungstn_core::event_bus::{GlobalShortcutsPortalState, GlobalShortcutsStatus};

use super::super::GlobalShortcutsConfigureAction;
use super::bindings::{
    new_shortcuts_with_preferred_triggers, status_from_bindings, status_state, with_pending_apply,
};
use super::mouse_backend::LinuxMouseShortcutBackendStatus;
use crate::desktop_integration::shortcut_config::ShortcutCommand;

pub(super) const EMPTY_APPLY_MESSAGE: &str =
    "Record at least one system shortcut before applying the desktop request.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ReplacementCompletion {
    Apply,
    Reset,
}

#[derive(Debug)]
pub(super) enum PortalConfigurationPlan {
    ConfigureCurrentSession,
    ReplaceSession {
        shortcuts: Vec<NewShortcut>,
        completion: ReplacementCompletion,
    },
}

pub(super) struct ReplacementSessionOutcome {
    pub(super) result: anyhow::Result<()>,
    pub(super) status: GlobalShortcutsStatus,
}

pub(super) fn plan_configuration(
    version: u32,
    action: GlobalShortcutsConfigureAction,
    commands: &[ShortcutCommand],
) -> Result<PortalConfigurationPlan, &'static str> {
    match action {
        GlobalShortcutsConfigureAction::Apply if super::bindings::portal_can_configure(version) => {
            Ok(PortalConfigurationPlan::ConfigureCurrentSession)
        }
        GlobalShortcutsConfigureAction::Apply => {
            let shortcuts = new_shortcuts_with_preferred_triggers(commands);
            if shortcuts.is_empty() {
                return Err(EMPTY_APPLY_MESSAGE);
            }
            Ok(PortalConfigurationPlan::ReplaceSession {
                shortcuts,
                completion: ReplacementCompletion::Apply,
            })
        }
        GlobalShortcutsConfigureAction::Reset => Ok(PortalConfigurationPlan::ReplaceSession {
            shortcuts: Vec::new(),
            completion: ReplacementCompletion::Reset,
        }),
    }
}

pub(super) fn project_replacement_result(
    replacement: anyhow::Result<Vec<Shortcut>>,
    completion: ReplacementCompletion,
    current_shortcuts: &mut Vec<Shortcut>,
    version: u32,
    commands: &[ShortcutCommand],
    native_mouse: &LinuxMouseShortcutBackendStatus,
) -> ReplacementSessionOutcome {
    let shortcuts = match replacement {
        Ok(shortcuts) => shortcuts,
        Err(error) => {
            current_shortcuts.clear();
            let status = with_pending_apply(
                status_from_bindings(
                    GlobalShortcutsPortalState::Error,
                    Some(format!(
                        "Global shortcut session replacement failed: {error}"
                    )),
                    Some(version),
                    super::bindings::portal_can_configure(version),
                    commands,
                    current_shortcuts,
                    native_mouse,
                ),
                true,
            );
            return ReplacementSessionOutcome {
                result: Err(error),
                status,
            };
        }
    };
    *current_shortcuts = shortcuts;
    let can_configure = super::bindings::portal_can_configure(version);
    let status = match completion {
        ReplacementCompletion::Apply => status_from_bindings(
            status_state(commands, current_shortcuts, native_mouse),
            None,
            Some(version),
            can_configure,
            commands,
            current_shortcuts,
            native_mouse,
        ),
        ReplacementCompletion::Reset => with_pending_apply(
            status_from_bindings(
                GlobalShortcutsPortalState::NeedsSetup,
                Some(
                    "System shortcut assignments were reset. Apply the shortcut request to set them again."
                        .to_owned(),
                ),
                Some(version),
                can_configure,
                commands,
                current_shortcuts,
                native_mouse,
            ),
            true,
        ),
    };
    ReplacementSessionOutcome {
        result: Ok(()),
        status,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use ashpd::desktop::global_shortcuts::Shortcut;
    use tungstn_core::event_bus::GlobalShortcutsPortalState;
    use zbus::zvariant::{Endian, Value, serialized::Context, to_bytes};

    use super::{
        EMPTY_APPLY_MESSAGE, PortalConfigurationPlan, ReplacementCompletion, plan_configuration,
        project_replacement_result, status_from_bindings,
    };
    use crate::desktop_integration::global_shortcuts::GlobalShortcutsConfigureAction;
    use crate::desktop_integration::global_shortcuts::linux_portal::mouse_backend::LinuxMouseShortcutBackendStatus;
    use crate::desktop_integration::shortcut_config::{
        ShortcutBehavior, ShortcutCommand, ShortcutTriggerKind,
    };

    fn command(preferred_trigger: Option<&str>) -> ShortcutCommand {
        ShortcutCommand {
            command_id: "voice.toggleMute".to_owned(),
            description: "Toggle voice mute".to_owned(),
            preferred_trigger: preferred_trigger.map(str::to_owned),
            trigger_kind: ShortcutTriggerKind::Keyboard,
            behavior: ShortcutBehavior::Instant,
            enabled: true,
        }
    }

    fn bound_shortcut() -> Shortcut {
        let properties = HashMap::from([
            ("description", Value::new("Toggle voice mute")),
            ("trigger_description", Value::new("Control+Shift+M")),
        ]);
        let context = Context::new_dbus(Endian::Little, 0);
        let encoded = to_bytes(context, &("voice.toggleMute", properties))
            .expect("bound shortcut fixture should serialize");

        encoded
            .deserialize::<Shortcut>()
            .expect("bound shortcut fixture should match the portal wire shape")
            .0
    }

    fn assert_replacement_failure_invalidates_prior_binding(
        completion: ReplacementCompletion,
        error: &'static str,
    ) {
        let commands = [command(Some("CTRL+SHIFT+m"))];
        let native_mouse = LinuxMouseShortcutBackendStatus::default();
        let mut current_shortcuts = vec![bound_shortcut()];
        let prior_status = status_from_bindings(
            GlobalShortcutsPortalState::Ready,
            None,
            Some(1),
            false,
            &commands,
            &current_shortcuts,
            &native_mouse,
        );
        assert!(prior_status.shortcuts[0].bound);
        assert_eq!(
            prior_status.shortcuts[0].trigger_description.as_deref(),
            Some("Control+Shift+M")
        );

        let outcome = project_replacement_result(
            Err(anyhow::anyhow!(error)),
            completion,
            &mut current_shortcuts,
            1,
            &commands,
            &native_mouse,
        );
        assert!(
            current_shortcuts.is_empty(),
            "the closed session's binding snapshot must be discarded"
        );
        assert_eq!(
            outcome
                .result
                .expect_err("replacement failure should reach the request caller")
                .to_string(),
            error
        );
        let published_status = outcome.status;
        assert!(matches!(
            published_status.state,
            GlobalShortcutsPortalState::Error
        ));
        let expected_message = format!("Global shortcut session replacement failed: {error}");
        assert_eq!(
            published_status.message.as_deref(),
            Some(expected_message.as_str())
        );
        assert_eq!(published_status.version, Some(1));
        assert!(!published_status.can_configure);
        assert!(
            published_status.pending_apply,
            "an incomplete replacement must remain retryable"
        );
        assert_eq!(published_status.shortcuts.len(), 1);
        let shortcut = &published_status.shortcuts[0];
        assert_eq!(shortcut.command_id, "voice.toggleMute");
        assert_eq!(shortcut.preferred_trigger.as_deref(), Some("CTRL+SHIFT+m"));
        assert!(
            !shortcut.bound,
            "closed portal bindings must not remain ready"
        );
        assert!(shortcut.trigger_description.is_none());
        assert!(shortcut.unsupported_reason.is_none());
    }

    #[test]
    fn version_two_apply_configures_the_current_session() {
        let plan = plan_configuration(
            2,
            GlobalShortcutsConfigureAction::Apply,
            &[command(Some("CTRL+SHIFT+m"))],
        )
        .expect("portal v2 should accept Apply");

        assert!(matches!(
            plan,
            PortalConfigurationPlan::ConfigureCurrentSession
        ));
    }

    #[test]
    fn version_one_apply_replaces_the_session_with_preferred_triggers() {
        let plan = plan_configuration(
            1,
            GlobalShortcutsConfigureAction::Apply,
            &[command(Some("CTRL+SHIFT+m"))],
        )
        .expect("portal v1 should replace its session on Apply");

        let PortalConfigurationPlan::ReplaceSession {
            shortcuts,
            completion,
        } = plan
        else {
            panic!("portal v1 Apply should select session replacement");
        };
        assert_eq!(completion, ReplacementCompletion::Apply);
        assert_eq!(shortcuts.len(), 1);
    }

    #[test]
    fn version_one_apply_rejects_an_empty_preferred_trigger_set() {
        let error = plan_configuration(1, GlobalShortcutsConfigureAction::Apply, &[command(None)])
            .expect_err("portal v1 should reject Apply without a recorded shortcut");

        assert_eq!(error, EMPTY_APPLY_MESSAGE);
    }

    #[test]
    fn reset_replaces_the_session_without_shortcuts() {
        let plan = plan_configuration(
            2,
            GlobalShortcutsConfigureAction::Reset,
            &[command(Some("CTRL+SHIFT+m"))],
        )
        .expect("Reset should select session replacement");

        let PortalConfigurationPlan::ReplaceSession {
            shortcuts,
            completion,
        } = plan
        else {
            panic!("Reset should select session replacement");
        };
        assert_eq!(completion, ReplacementCompletion::Reset);
        assert!(shortcuts.is_empty());

        let mut current_shortcuts = Vec::new();
        let commands = [command(Some("CTRL+SHIFT+m"))];
        let outcome = project_replacement_result(
            Ok(Vec::new()),
            completion,
            &mut current_shortcuts,
            2,
            &commands,
            &LinuxMouseShortcutBackendStatus::default(),
        );

        assert!(outcome.result.is_ok());
        let status = outcome.status;
        assert!(matches!(
            status.state,
            GlobalShortcutsPortalState::NeedsSetup
        ));
        assert!(status.pending_apply);
        assert!(status.shortcuts.iter().all(|shortcut| !shortcut.bound));
    }

    #[test]
    fn apply_replacement_failure_invalidates_prior_binding_and_remains_retryable() {
        assert_replacement_failure_invalidates_prior_binding(
            ReplacementCompletion::Apply,
            "create replacement session failed",
        );
    }

    #[test]
    fn reset_replacement_failure_invalidates_prior_binding_and_remains_retryable() {
        assert_replacement_failure_invalidates_prior_binding(
            ReplacementCompletion::Reset,
            "bind replacement shortcuts failed",
        );
    }
}
