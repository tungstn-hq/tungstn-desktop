use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tungstn_core::{
    models::permissions::Permissions,
    room::{
        PowerLevelTag, PowerLevelTagIcon, PowerLevelTagInput, PowerLevelTagSource,
        RoomModerationMember, RoomModerationState, RoomPowerLevelDefaults,
        RoomPowerLevelDefaultsPatch, RoomPowerLevelEvent, RoomPowerLevelState, RoomPowerLevelTags,
        RoomPowerLevelUser,
    },
};

fn assert_json_round_trip<T>(expected: Value)
where
    T: Serialize + DeserializeOwned,
{
    let decoded: T =
        serde_json::from_value(expected.clone()).expect("room permission contract should decode");
    assert_eq!(
        serde_json::to_value(decoded).expect("room permission contract should encode"),
        expected
    );
}

pub(super) fn populated_permissions() -> Permissions {
    Permissions {
        can_send_message: true,
        can_edit_name: true,
        can_edit_avatar: false,
        can_edit_topic: true,
        can_kick: true,
        can_ban: false,
        can_invite: true,
        can_change_roles: true,
        can_enable_e2ee: false,
        can_change_visibility: true,
        can_react: true,
        can_pin_events: true,
        can_redact_own: true,
        can_redact_others: true,
        can_edit_emoticons: false,
        can_edit_children: true,
        can_upgrade_room: false,
        can_join_voice: true,
    }
}

#[test]
fn permissions_response_preserves_raw_snake_case_contract() {
    assert_eq!(
        serde_json::to_value(populated_permissions()).expect("permissions should serialize"),
        json!({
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
        })
    );
}

#[test]
fn power_level_response_preserves_nested_fields_and_nulls() {
    let state = RoomPowerLevelState {
        defaults: RoomPowerLevelDefaults {
            users_default: 0,
            events_default: 0,
            state_default: 50,
            invite: 0,
            kick: 50,
            ban: 50,
            redact: 50,
            notifications_room: 50,
        },
        events: vec![
            RoomPowerLevelEvent {
                event_type: "m.room.name".to_owned(),
                power_level: 50,
            },
            RoomPowerLevelEvent {
                event_type: "m.room.message".to_owned(),
                power_level: 0,
            },
        ],
        users: vec![
            RoomPowerLevelUser {
                user_id: "@alice:example.org".to_owned(),
                display_name: Some("Alice".to_owned()),
                avatar_url: Some("mxc://example.org/alice".to_owned()),
                power_level: 100,
                can_edit: false,
            },
            RoomPowerLevelUser {
                user_id: "@member:example.org".to_owned(),
                display_name: None,
                avatar_url: None,
                power_level: 0,
                can_edit: true,
            },
        ],
        current_user_id: "@alice:example.org".to_owned(),
        current_user_power_level: Some(100),
        creator_user_ids: Vec::new(),
        current_user_is_creator: false,
        can_edit: true,
    };

    assert_eq!(
        serde_json::to_value(state).expect("power level state should serialize"),
        json!({
            "defaults": {
                "users_default": 0,
                "events_default": 0,
                "state_default": 50,
                "invite": 0,
                "kick": 50,
                "ban": 50,
                "redact": 50,
                "notifications_room": 50
            },
            "events": [
                { "event_type": "m.room.name", "power_level": 50 },
                { "event_type": "m.room.message", "power_level": 0 }
            ],
            "users": [
                {
                    "user_id": "@alice:example.org",
                    "display_name": "Alice",
                    "avatar_url": "mxc://example.org/alice",
                    "power_level": 100,
                    "can_edit": false
                },
                {
                    "user_id": "@member:example.org",
                    "display_name": null,
                    "avatar_url": null,
                    "power_level": 0,
                    "can_edit": true
                }
            ],
            "current_user_id": "@alice:example.org",
            "current_user_power_level": 100,
            "creator_user_ids": [],
            "current_user_is_creator": false,
            "can_edit": true
        })
    );
}

#[test]
fn power_level_response_preserves_empty_and_unbounded_current_user_state() {
    let state = RoomPowerLevelState {
        defaults: RoomPowerLevelDefaults {
            users_default: 0,
            events_default: 0,
            state_default: 50,
            invite: 0,
            kick: 50,
            ban: 50,
            redact: 50,
            notifications_room: 50,
        },
        events: Vec::new(),
        users: Vec::new(),
        current_user_id: "@creator:example.org".to_owned(),
        current_user_power_level: None,
        creator_user_ids: vec!["@creator:example.org".to_owned()],
        current_user_is_creator: true,
        can_edit: true,
    };

    assert_eq!(
        serde_json::to_value(state).expect("empty power level state should serialize"),
        json!({
            "defaults": {
                "users_default": 0,
                "events_default": 0,
                "state_default": 50,
                "invite": 0,
                "kick": 50,
                "ban": 50,
                "redact": 50,
                "notifications_room": 50
            },
            "events": [],
            "users": [],
            "current_user_id": "@creator:example.org",
            "current_user_power_level": null,
            "creator_user_ids": ["@creator:example.org"],
            "current_user_is_creator": true,
            "can_edit": true
        })
    );
}

#[test]
fn moderation_response_preserves_nested_member_contract() {
    let state = RoomModerationState {
        muted_users: vec![RoomModerationMember {
            user_id: "@muted:example.org".to_owned(),
            display_name: Some("Muted Member".to_owned()),
            avatar_url: Some("mxc://example.org/muted".to_owned()),
            power_level: Some(-1),
            reason: None,
            acted_by: None,
            acted_by_display_name: None,
            can_mute: false,
            can_unmute: true,
            can_ban: true,
            can_unban: false,
        }],
        banned_users: vec![RoomModerationMember {
            user_id: "@banned:example.org".to_owned(),
            display_name: None,
            avatar_url: None,
            power_level: Some(0),
            reason: Some("Flooding".to_owned()),
            acted_by: Some("@moderator:example.org".to_owned()),
            acted_by_display_name: None,
            can_mute: false,
            can_unmute: false,
            can_ban: false,
            can_unban: true,
        }],
        message_send_power_level: 0,
        current_user_power_level: Some(100),
        can_change_power_levels: true,
        can_ban_users: true,
    };

    assert_eq!(
        serde_json::to_value(state).expect("moderation state should serialize"),
        json!({
            "muted_users": [{
                "user_id": "@muted:example.org",
                "display_name": "Muted Member",
                "avatar_url": "mxc://example.org/muted",
                "power_level": -1,
                "reason": null,
                "acted_by": null,
                "acted_by_display_name": null,
                "can_mute": false,
                "can_unmute": true,
                "can_ban": true,
                "can_unban": false
            }],
            "banned_users": [{
                "user_id": "@banned:example.org",
                "display_name": null,
                "avatar_url": null,
                "power_level": 0,
                "reason": "Flooding",
                "acted_by": "@moderator:example.org",
                "acted_by_display_name": null,
                "can_mute": false,
                "can_unmute": false,
                "can_ban": false,
                "can_unban": true
            }],
            "message_send_power_level": 0,
            "current_user_power_level": 100,
            "can_change_power_levels": true,
            "can_ban_users": true
        })
    );
}

#[test]
fn moderation_response_preserves_empty_unbounded_power_level_state() {
    let state = RoomModerationState {
        muted_users: Vec::new(),
        banned_users: Vec::new(),
        message_send_power_level: 0,
        current_user_power_level: None,
        can_change_power_levels: true,
        can_ban_users: true,
    };

    assert_eq!(
        serde_json::to_value(state).expect("empty moderation state should serialize"),
        json!({
            "muted_users": [],
            "banned_users": [],
            "message_send_power_level": 0,
            "current_user_power_level": null,
            "can_change_power_levels": true,
            "can_ban_users": true
        })
    );
}

#[test]
fn permission_moderation_and_power_level_contracts_are_bidirectional() {
    assert_json_round_trip::<Permissions>(json!({
        "can_send_message": true,
        "can_edit_name": false,
        "can_edit_avatar": true,
        "can_edit_topic": false,
        "can_kick": true,
        "can_ban": false,
        "can_invite": true,
        "can_change_roles": false,
        "can_enable_e2ee": true,
        "can_change_visibility": false,
        "can_react": true,
        "can_pin_events": true,
        "can_redact_own": true,
        "can_redact_others": true,
        "can_edit_emoticons": false,
        "can_edit_children": true,
        "can_upgrade_room": false,
        "can_join_voice": true
    }));
    assert_json_round_trip::<RoomModerationState>(json!({
        "muted_users": [{
            "user_id": "@muted:example.org",
            "display_name": "Muted",
            "avatar_url": null,
            "power_level": -1,
            "reason": null,
            "acted_by": "@moderator:example.org",
            "acted_by_display_name": "Moderator",
            "can_mute": false,
            "can_unmute": true,
            "can_ban": true,
            "can_unban": false
        }],
        "banned_users": [],
        "message_send_power_level": 0,
        "current_user_power_level": null,
        "can_change_power_levels": true,
        "can_ban_users": false
    }));
    assert_json_round_trip::<RoomPowerLevelState>(json!({
        "defaults": {
            "users_default": 0,
            "events_default": 1,
            "state_default": 50,
            "invite": 2,
            "kick": 51,
            "ban": 52,
            "redact": 53,
            "notifications_room": 54
        },
        "events": [{
            "event_type": "m.room.name",
            "power_level": i64::MAX
        }],
        "users": [{
            "user_id": "@alice:example.org",
            "display_name": null,
            "avatar_url": "mxc://example.org/alice",
            "power_level": i64::MIN,
            "can_edit": false
        }],
        "current_user_id": "@alice:example.org",
        "current_user_power_level": 100,
        "creator_user_ids": [],
        "current_user_is_creator": false,
        "can_edit": true
    }));
    assert_json_round_trip::<RoomPowerLevelTags>(json!({
        "source": "Cinny",
        "tags": [
            {
                "level": 100,
                "name": "Admin",
                "color": "#e5484d",
                "icon": {
                    "kind": "image",
                    "mxc": "mxc://example.org/abc",
                    "width": 152,
                    "height": 152,
                    "mimetype": "image/webp"
                }
            },
            {
                "level": 25,
                "name": "Helper",
                "color": null,
                "icon": {
                    "kind": "emoji",
                    "value": "🛠️"
                }
            }
        ],
        "can_edit": true
    }));
    assert_json_round_trip::<PowerLevelTagInput>(json!({
        "level": 50,
        "name": "Moderator",
        "color": "#30a46c",
        "icon": null
    }));
    let tag = PowerLevelTag {
        level: 50,
        name: "Moderator".to_owned(),
        color: Some("#30a46c".to_owned()),
        icon: Some(PowerLevelTagIcon::Emoji {
            value: "🛡️".to_owned(),
        }),
    };
    let tags = RoomPowerLevelTags {
        source: PowerLevelTagSource::Msc3949,
        tags: vec![tag],
        can_edit: false,
    };
    assert_eq!(
        serde_json::to_value(tags).expect("power-level tags should serialize"),
        json!({
            "source": "Msc3949",
            "tags": [{
                "level": 50,
                "name": "Moderator",
                "color": "#30a46c",
                "icon": {
                    "kind": "emoji",
                    "value": "🛡️"
                }
            }],
            "can_edit": false
        })
    );
}

#[test]
fn permission_and_power_patch_defaults_preserve_exact_wire_shapes() {
    assert_eq!(
        serde_json::to_value(Permissions::default()).expect("default permissions should serialize"),
        json!({
            "can_send_message": true,
            "can_edit_name": false,
            "can_edit_avatar": false,
            "can_edit_topic": false,
            "can_kick": false,
            "can_ban": false,
            "can_invite": true,
            "can_change_roles": false,
            "can_enable_e2ee": false,
            "can_change_visibility": false,
            "can_react": false,
            "can_pin_events": false,
            "can_redact_own": false,
            "can_redact_others": false,
            "can_edit_emoticons": false,
            "can_edit_children": false,
            "can_upgrade_room": false,
            "can_join_voice": false
        })
    );
    let legacy_permissions: Permissions = serde_json::from_value(json!({
        "can_send_message": true,
        "can_edit_name": false,
        "can_edit_avatar": false,
        "can_edit_topic": false,
        "can_kick": false,
        "can_ban": false,
        "can_invite": true,
        "can_change_roles": false,
        "can_enable_e2ee": false,
        "can_change_visibility": false,
        "can_redact_others": false,
        "can_edit_emoticons": false,
        "can_edit_children": false,
        "can_upgrade_room": false
    }))
    .expect("legacy permissions payload without can_join_voice should deserialize");
    assert!(!legacy_permissions.can_join_voice);
    assert_json_round_trip::<RoomPowerLevelDefaultsPatch>(json!({
        "users_default": i64::MIN,
        "events_default": null,
        "state_default": 50,
        "invite": null,
        "kick": 51,
        "ban": null,
        "redact": i64::MAX,
        "notifications_room": null
    }));
    assert_eq!(
        serde_json::to_value(RoomPowerLevelDefaultsPatch::default())
            .expect("default power-level patch should serialize"),
        json!({
            "users_default": null,
            "events_default": null,
            "state_default": null,
            "invite": null,
            "kick": null,
            "ban": null,
            "redact": null,
            "notifications_room": null
        })
    );
}
