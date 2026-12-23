use super::{mouse_shortcut_set, parse_linux_key};
use crate::desktop_integration::shortcut_config::{
    ShortcutBehavior, ShortcutCommand, ShortcutTriggerKind,
};

#[test]
fn keyboard_parser_rejects_the_native_key_corpus() {
    for key in [
        " Control ",
        "Ctrl",
        "Esc",
        "Return",
        "PageUp",
        "ArrowUp",
        "a",
        "7",
        "!",
        "é",
        "Page Up",
        "F1",
        "F24",
        "",
        "unknown",
        "control",
        "Up",
    ] {
        assert_eq!(
            parse_linux_key(key),
            None,
            "the Linux XInput2 mouse-only parser accepted {key:?}",
        );
    }
}

#[test]
fn keyboard_parser_rejection_propagates_to_registration_status() {
    let commands = [ShortcutCommand {
        command_id: "voice.pushToTalk".to_owned(),
        description: "Push to talk".to_owned(),
        preferred_trigger: Some("<Control>F1".to_owned()),
        trigger_kind: ShortcutTriggerKind::Mouse,
        behavior: ShortcutBehavior::Hold,
        enabled: true,
    }];

    let set = mouse_shortcut_set(&commands);

    assert!(set.registrations.is_empty());
    assert_eq!(set.statuses.len(), 1);
    let status = &set.statuses[0];
    assert_eq!(status.command_id, "voice.pushToTalk");
    assert!(status.enabled);
    assert!(!status.bound);
    assert_eq!(status.trigger_description.as_deref(), Some("<Control>F1"),);
    assert_eq!(
        status.unsupported_reason.as_deref(),
        Some("The active backend cannot understand shortcut trigger `<Control>F1`."),
    );
}
