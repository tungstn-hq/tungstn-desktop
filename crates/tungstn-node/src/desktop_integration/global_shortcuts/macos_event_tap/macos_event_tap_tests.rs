use super::MacosEventTapBackend;
use crate::desktop_integration::global_shortcuts::native::NativeShortcutBackend;
use crate::desktop_integration::shortcut_config::{
    ShortcutBehavior, ShortcutCommand, ShortcutTriggerKind,
};

#[test]
fn rejected_macos_key_has_no_registration_and_exact_status() {
    let commands = [ShortcutCommand {
        command_id: "voice.toggleMute".to_owned(),
        description: "Toggle mute".to_owned(),
        preferred_trigger: Some("<Command>Up".to_owned()),
        trigger_kind: ShortcutTriggerKind::Keyboard,
        behavior: ShortcutBehavior::Instant,
        enabled: true,
    }];

    let set = MacosEventTapBackend::shortcut_set(&commands);

    assert!(set.registrations.is_empty());
    assert_eq!(set.statuses.len(), 1);
    let status = &set.statuses[0];
    assert_eq!(status.command_id, "voice.toggleMute");
    assert!(status.enabled);
    assert!(!status.bound);
    assert_eq!(status.trigger_description.as_deref(), Some("<Command>Up"),);
    assert_eq!(
        status.unsupported_reason.as_deref(),
        Some("The active backend cannot understand shortcut trigger `<Command>Up`."),
    );
}
