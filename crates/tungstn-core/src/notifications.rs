use matrix_sdk::notification_settings::RoomNotificationMode;

use tungstn_ipc_types::PushRule;
pub use tungstn_ipc_types::{
    GlobalNotificationState, RoomNotificationModeSetting, RoomNotificationSettingsState,
    RoomNotificationState, SpaceNotificationMode, SpaceNotificationState, SpaceNotificationSummary,
    SpaceNotificationUpdateResult,
};

pub fn push_rule_from_notification_mode(mode: Option<RoomNotificationMode>) -> PushRule {
    match mode {
        Some(RoomNotificationMode::Mute) => PushRule::DontNotify,
        Some(RoomNotificationMode::MentionsAndKeywordsOnly) => PushRule::MentionsOnly,
        Some(RoomNotificationMode::AllMessages) | None => PushRule::Notify,
    }
}

pub fn notification_mode_from_push_rule(push_rule: PushRule) -> RoomNotificationMode {
    match push_rule {
        PushRule::DontNotify => RoomNotificationMode::Mute,
        PushRule::MentionsOnly => RoomNotificationMode::MentionsAndKeywordsOnly,
        PushRule::Notify => RoomNotificationMode::AllMessages,
    }
}

pub fn notification_setting_from_mode(
    mode: Option<RoomNotificationMode>,
) -> RoomNotificationModeSetting {
    match mode {
        None => RoomNotificationModeSetting::Default,
        Some(RoomNotificationMode::Mute) => RoomNotificationModeSetting::DontNotify,
        Some(RoomNotificationMode::MentionsAndKeywordsOnly) => {
            RoomNotificationModeSetting::MentionsOnly
        }
        Some(RoomNotificationMode::AllMessages) => RoomNotificationModeSetting::Notify,
    }
}

pub fn notification_mode_from_setting(
    setting: RoomNotificationModeSetting,
) -> Option<RoomNotificationMode> {
    match setting {
        RoomNotificationModeSetting::Default => None,
        RoomNotificationModeSetting::DontNotify => Some(RoomNotificationMode::Mute),
        RoomNotificationModeSetting::MentionsOnly => {
            Some(RoomNotificationMode::MentionsAndKeywordsOnly)
        }
        RoomNotificationModeSetting::Notify => Some(RoomNotificationMode::AllMessages),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        RoomNotificationModeSetting, notification_mode_from_push_rule,
        notification_mode_from_setting, notification_setting_from_mode,
        push_rule_from_notification_mode,
    };
    use crate::models::enums::PushRule;
    use matrix_sdk::notification_settings::RoomNotificationMode;

    #[test]
    fn push_rule_mapping_preserves_notification_modes() {
        assert_eq!(
            push_rule_from_notification_mode(Some(RoomNotificationMode::Mute)),
            PushRule::DontNotify
        );
        assert_eq!(
            push_rule_from_notification_mode(Some(RoomNotificationMode::MentionsAndKeywordsOnly)),
            PushRule::MentionsOnly
        );
        assert_eq!(
            push_rule_from_notification_mode(Some(RoomNotificationMode::AllMessages)),
            PushRule::Notify
        );
        assert_eq!(push_rule_from_notification_mode(None), PushRule::Notify);
    }

    #[test]
    fn notification_mode_mapping_preserves_push_rules() {
        assert_eq!(
            notification_mode_from_push_rule(PushRule::DontNotify),
            RoomNotificationMode::Mute
        );
        assert_eq!(
            notification_mode_from_push_rule(PushRule::MentionsOnly),
            RoomNotificationMode::MentionsAndKeywordsOnly
        );
        assert_eq!(
            notification_mode_from_push_rule(PushRule::Notify),
            RoomNotificationMode::AllMessages
        );
    }

    #[test]
    fn notification_setting_mapping_preserves_default_and_explicit_modes() {
        assert_eq!(
            notification_setting_from_mode(None),
            RoomNotificationModeSetting::Default
        );
        assert_eq!(
            notification_setting_from_mode(Some(RoomNotificationMode::AllMessages)),
            RoomNotificationModeSetting::Notify
        );
        assert_eq!(
            notification_setting_from_mode(Some(RoomNotificationMode::MentionsAndKeywordsOnly)),
            RoomNotificationModeSetting::MentionsOnly
        );
        assert_eq!(
            notification_setting_from_mode(Some(RoomNotificationMode::Mute)),
            RoomNotificationModeSetting::DontNotify
        );

        assert_eq!(
            notification_mode_from_setting(RoomNotificationModeSetting::Default),
            None
        );
        assert_eq!(
            notification_mode_from_setting(RoomNotificationModeSetting::Notify),
            Some(RoomNotificationMode::AllMessages)
        );
        assert_eq!(
            notification_mode_from_setting(RoomNotificationModeSetting::MentionsOnly),
            Some(RoomNotificationMode::MentionsAndKeywordsOnly)
        );
        assert_eq!(
            notification_mode_from_setting(RoomNotificationModeSetting::DontNotify),
            Some(RoomNotificationMode::Mute)
        );
    }
}
