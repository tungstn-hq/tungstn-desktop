use serde_json::json;
use tungstn_core::room::{
    RoomAccessSettingsState, RoomDirectoryVisibility, RoomGuestAccess, RoomHistoryVisibility,
    RoomJoinRule,
};
use tungstn_ipc_types::{PushRule, RoomNotificationModeSetting, RoomNotificationSettingsState};

use super::permissions::populated_permissions;

#[test]
fn access_settings_response_preserves_nested_snake_case_contract() {
    let state = RoomAccessSettingsState {
        permissions: populated_permissions(),
        join_rule: RoomJoinRule::Restricted,
        join_rule_raw: Some("restricted".to_owned()),
        guest_access: RoomGuestAccess::CanJoin,
        guest_access_raw: "can_join".to_owned(),
        history_visibility: RoomHistoryVisibility::Shared,
        history_visibility_raw: "shared".to_owned(),
        canonical_alias: Some("#project:example.org".to_owned()),
        alt_aliases: vec!["#project-room:example.org".to_owned()],
        permalink: None,
        directory_visibility: RoomDirectoryVisibility::Unknown,
        directory_visibility_raw: None,
        directory_visibility_supported: false,
        can_change_directory_visibility: false,
        is_encrypted: true,
    };

    assert_eq!(
        serde_json::to_value(state).expect("room access settings should serialize"),
        json!({
            "permissions": {
                "can_send_message": true,
                "can_edit_name": true,
                "can_edit_avatar": false,
                "can_edit_topic": true,
                "can_kick": true,
                "can_ban": false,
                "can_invite": true,
                "can_change_roles": true,
                "can_enable_e2ee": false,
                "can_change_visibility": true,
                "can_react": true,
                "can_pin_events": true,
                "can_redact_own": true,
                "can_redact_others": true,
                "can_edit_emoticons": false,
                "can_edit_children": true,
                "can_upgrade_room": false,
                "can_join_voice": true
            },
            "join_rule": "Restricted",
            "join_rule_raw": "restricted",
            "guest_access": "CanJoin",
            "guest_access_raw": "can_join",
            "history_visibility": "Shared",
            "history_visibility_raw": "shared",
            "canonical_alias": "#project:example.org",
            "alt_aliases": ["#project-room:example.org"],
            "permalink": null,
            "directory_visibility": "Unknown",
            "directory_visibility_raw": null,
            "directory_visibility_supported": false,
            "can_change_directory_visibility": false,
            "is_encrypted": true
        })
    );
}

#[test]
fn push_rule_response_preserves_all_variant_spellings() {
    assert_eq!(
        serde_json::to_value([
            PushRule::Notify,
            PushRule::MentionsOnly,
            PushRule::DontNotify,
        ])
        .expect("push rules should serialize"),
        json!(["Notify", "MentionsOnly", "DontNotify"])
    );
}

#[test]
fn notification_settings_response_preserves_raw_snake_case_contract() {
    let state = RoomNotificationSettingsState {
        client_id: "client-a".to_owned(),
        room_id: "!room:example.org".to_owned(),
        mode: RoomNotificationModeSetting::MentionsOnly,
        default_push_rule: PushRule::Notify,
        effective_push_rule: PushRule::MentionsOnly,
        unread_count: 4,
        notification_count: 4,
        highlight_count: 1,
        is_direct: false,
        is_encrypted: true,
        custom_sound_supported: false,
    };

    assert_eq!(
        serde_json::to_value(state).expect("notification settings should serialize"),
        json!({
            "client_id": "client-a",
            "room_id": "!room:example.org",
            "mode": "MentionsOnly",
            "default_push_rule": "Notify",
            "effective_push_rule": "MentionsOnly",
            "unread_count": 4,
            "notification_count": 4,
            "highlight_count": 1,
            "is_direct": false,
            "is_encrypted": true,
            "custom_sound_supported": false
        })
    );
}

#[test]
fn notification_mode_response_preserves_all_variant_spellings() {
    assert_eq!(
        serde_json::to_value([
            RoomNotificationModeSetting::Default,
            RoomNotificationModeSetting::Notify,
            RoomNotificationModeSetting::MentionsOnly,
            RoomNotificationModeSetting::DontNotify,
        ])
        .expect("notification modes should serialize"),
        json!(["Default", "Notify", "MentionsOnly", "DontNotify"])
    );
}
