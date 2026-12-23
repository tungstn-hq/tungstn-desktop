use serde_json::json;
use tungstn_core::{
    models::permissions::Permissions,
    room::{
        RoomDirectoryVisibility, RoomJoinRule, RoomMembership, RoomModerationMember,
        RoomModerationState, RoomUpgradeRelation,
    },
    space::{
        SpaceGuestAccess, SpaceHistoryVisibility, SpaceJoinRule, SpaceSettingsState, SpaceSummary,
    },
};
use tungstn_ipc_types::{
    MemberInfo, MemberPresence, MemberRole, RoomType, SpaceBranchPagination, SpaceBranchRoom,
    SpaceBranchSnapshot, SpaceRoomFilter,
};

fn upgrade_relation() -> RoomUpgradeRelation {
    RoomUpgradeRelation {
        predecessor_room_id: Some("!old:example.org".to_owned()),
        successor_room_id: Some("!new:example.org".to_owned()),
        successor_reason: Some("Room upgrade".to_owned()),
    }
}

#[test]
fn space_summary_and_unit_responses_preserve_serialization_contracts() {
    let summary = SpaceSummary {
        client_id: "client".to_owned(),
        space_id: "!space:example.org".to_owned(),
        display_name: "Example Space".to_owned(),
        order: Some("00000001".to_owned()),
        avatar_url: Some("mxc://example.org/avatar".to_owned()),
        banner_url: None,
        topic: Some("A topic".to_owned()),
        permalink: Some("https://matrix.to/#/!space:example.org".to_owned()),
        room_version: Some("10".to_owned()),
        upgrade: upgrade_relation(),
        membership: RoomMembership::Invited,
    };

    assert_eq!(
        serde_json::to_value(vec![summary]).expect("space summaries should serialize"),
        json!([{
            "client_id": "client",
            "space_id": "!space:example.org",
            "display_name": "Example Space",
            "order": "00000001",
            "avatar_url": "mxc://example.org/avatar",
            "banner_url": null,
            "topic": "A topic",
            "permalink": "https://matrix.to/#/!space:example.org",
            "room_version": "10",
            "upgrade": {
                "predecessor_room_id": "!old:example.org",
                "successor_room_id": "!new:example.org",
                "successor_reason": "Room upgrade"
            },
            "membership": "Invited"
        }])
    );
    assert_eq!(
        serde_json::to_value(()).expect("unit response should serialize"),
        json!(null)
    );
}

#[test]
fn space_room_filter_preserves_sdk_ui_projection_contract() {
    let filter = SpaceRoomFilter {
        client_id: "client".to_owned(),
        space_id: "!space:example.org".to_owned(),
        room_ids: vec![
            "!alice:example.org".to_owned(),
            "!bob:example.org".to_owned(),
        ],
    };

    assert_eq!(
        serde_json::to_value(filter).expect("space room filter should serialize"),
        json!({
            "client_id": "client",
            "space_id": "!space:example.org",
            "room_ids": ["!alice:example.org", "!bob:example.org"]
        })
    );
}

#[test]
fn space_settings_response_preserves_serialization_contract() {
    let settings = SpaceSettingsState {
        permissions: Permissions::default(),
        join_rule: SpaceJoinRule::Restricted,
        join_rule_raw: Some("restricted".to_owned()),
        guest_access: SpaceGuestAccess::CanJoin,
        guest_access_raw: "can_join".to_owned(),
        history_visibility: SpaceHistoryVisibility::Shared,
        history_visibility_raw: "shared".to_owned(),
        canonical_alias: Some("#space:example.org".to_owned()),
        alt_aliases: vec!["#alternate:example.org".to_owned()],
        permalink: Some("https://matrix.to/#/#space:example.org".to_owned()),
        directory_visibility: RoomDirectoryVisibility::Public,
        directory_visibility_raw: Some("public".to_owned()),
        directory_visibility_supported: true,
        can_change_directory_visibility: true,
        room_version: Some("10".to_owned()),
        room_type: Some("m.space".to_owned()),
        upgrade: upgrade_relation(),
        member_count: 3,
    };

    assert_eq!(
        serde_json::to_value(settings).expect("space settings should serialize"),
        json!({
            "permissions": {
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
            },
            "join_rule": "Restricted",
            "join_rule_raw": "restricted",
            "guest_access": "CanJoin",
            "guest_access_raw": "can_join",
            "history_visibility": "Shared",
            "history_visibility_raw": "shared",
            "canonical_alias": "#space:example.org",
            "alt_aliases": ["#alternate:example.org"],
            "permalink": "https://matrix.to/#/#space:example.org",
            "directory_visibility": "Public",
            "directory_visibility_raw": "public",
            "directory_visibility_supported": true,
            "can_change_directory_visibility": true,
            "room_version": "10",
            "room_type": "m.space",
            "upgrade": {
                "predecessor_room_id": "!old:example.org",
                "successor_room_id": "!new:example.org",
                "successor_reason": "Room upgrade"
            },
            "member_count": 3
        })
    );
}

#[test]
fn member_and_moderation_responses_preserve_serialization_contracts() {
    let member = MemberInfo {
        user_id: "@alice:example.org".to_owned(),
        display_name: Some("Alice".to_owned()),
        avatar_url: None,
        role: MemberRole::Moderator,
        presence: MemberPresence::Online,
        power_level: Some(50),
        is_creator: false,
        membership: RoomMembership::Joined,
    };
    assert_eq!(
        serde_json::to_value(vec![member]).expect("space members should serialize"),
        json!([{
            "user_id": "@alice:example.org",
            "display_name": "Alice",
            "avatar_url": null,
            "role": "Moderator",
            "presence": "Online",
            "power_level": 50,
            "is_creator": false,
            "membership": "Joined"
        }])
    );

    let moderated_user = RoomModerationMember {
        user_id: "@muted:example.org".to_owned(),
        display_name: Some("Muted User".to_owned()),
        avatar_url: None,
        power_level: Some(0),
        reason: Some("Policy".to_owned()),
        acted_by: Some("@moderator:example.org".to_owned()),
        acted_by_display_name: None,
        can_mute: false,
        can_unmute: true,
        can_ban: true,
        can_unban: false,
    };
    let moderation = RoomModerationState {
        muted_users: vec![moderated_user],
        banned_users: Vec::new(),
        message_send_power_level: 50,
        current_user_power_level: Some(100),
        can_change_power_levels: true,
        can_ban_users: true,
    };
    assert_eq!(
        serde_json::to_value(moderation).expect("space moderation state should serialize"),
        json!({
            "muted_users": [{
                "user_id": "@muted:example.org",
                "display_name": "Muted User",
                "avatar_url": null,
                "power_level": 0,
                "reason": "Policy",
                "acted_by": "@moderator:example.org",
                "acted_by_display_name": null,
                "can_mute": false,
                "can_unmute": true,
                "can_ban": true,
                "can_unban": false
            }],
            "banned_users": [],
            "message_send_power_level": 50,
            "current_user_power_level": 100,
            "can_change_power_levels": true,
            "can_ban_users": true
        })
    );
}

#[test]
fn space_branch_snapshot_preserves_sdk_projection_contract() {
    let room = SpaceBranchRoom {
        room_id: "!child:example.org".to_owned(),
        canonical_alias: Some("#child:example.org".to_owned()),
        name: Some("Child".to_owned()),
        display_name: "Child".to_owned(),
        topic: Some("A child room".to_owned()),
        avatar_url: Some("mxc://example.org/child".to_owned()),
        room_type: RoomType::Space,
        num_joined_members: 12,
        join_rule: RoomJoinRule::Restricted,
        allowed_room_ids: vec!["!allowed:example.org".to_owned()],
        world_readable: Some(false),
        guest_can_join: false,
        is_direct: Some(false),
        children_count: 3,
        membership: RoomMembership::Joined,
        via: vec!["example.org".to_owned()],
        suggested: true,
    };
    let snapshot = SpaceBranchSnapshot {
        client_id: "client".to_owned(),
        branch_id: "!space:example.org".to_owned(),
        space_id: "!space:example.org".to_owned(),
        revision: 7,
        space: SpaceBranchRoom {
            room_id: "!space:example.org".to_owned(),
            name: Some("Space".to_owned()),
            display_name: "Space".to_owned(),
            room_type: RoomType::Space,
            membership: RoomMembership::Joined,
            children_count: 1,
            ..room.clone()
        },
        rooms: vec![room],
        pagination: SpaceBranchPagination::Idle { end_reached: true },
    };

    assert_eq!(
        serde_json::to_value(snapshot).expect("space branch snapshot should serialize"),
        json!({
            "client_id": "client",
            "branch_id": "!space:example.org",
            "space_id": "!space:example.org",
            "revision": 7,
            "space": {
                "room_id": "!space:example.org",
                "canonical_alias": "#child:example.org",
                "name": "Space",
                "display_name": "Space",
                "topic": "A child room",
                "avatar_url": "mxc://example.org/child",
                "room_type": "Space",
                "num_joined_members": 12,
                "join_rule": "Restricted",
                "allowed_room_ids": ["!allowed:example.org"],
                "world_readable": false,
                "guest_can_join": false,
                "is_direct": false,
                "children_count": 1,
                "membership": "Joined",
                "via": ["example.org"],
                "suggested": true
            },
            "rooms": [{
                "room_id": "!child:example.org",
                "canonical_alias": "#child:example.org",
                "name": "Child",
                "display_name": "Child",
                "topic": "A child room",
                "avatar_url": "mxc://example.org/child",
                "room_type": "Space",
                "num_joined_members": 12,
                "join_rule": "Restricted",
                "allowed_room_ids": ["!allowed:example.org"],
                "world_readable": false,
                "guest_can_join": false,
                "is_direct": false,
                "children_count": 3,
                "membership": "Joined",
                "via": ["example.org"],
                "suggested": true
            }],
            "pagination": {
                "Idle": {
                    "end_reached": true
                }
            }
        })
    );
}

#[test]
fn space_enum_responses_preserve_variant_spellings() {
    assert_eq!(
        serde_json::to_value([
            SpaceJoinRule::Public,
            SpaceJoinRule::Invite,
            SpaceJoinRule::Knock,
            SpaceJoinRule::Private,
            SpaceJoinRule::Restricted,
            SpaceJoinRule::KnockRestricted,
            SpaceJoinRule::Custom,
        ])
        .expect("space join rules should serialize"),
        json!([
            "Public",
            "Invite",
            "Knock",
            "Private",
            "Restricted",
            "KnockRestricted",
            "Custom"
        ])
    );
    assert_eq!(
        serde_json::to_value([
            SpaceGuestAccess::CanJoin,
            SpaceGuestAccess::Forbidden,
            SpaceGuestAccess::Custom,
        ])
        .expect("space guest access should serialize"),
        json!(["CanJoin", "Forbidden", "Custom"])
    );
    assert_eq!(
        serde_json::to_value([
            SpaceHistoryVisibility::WorldReadable,
            SpaceHistoryVisibility::Shared,
            SpaceHistoryVisibility::Invited,
            SpaceHistoryVisibility::Joined,
            SpaceHistoryVisibility::Custom,
        ])
        .expect("space history visibility should serialize"),
        json!(["WorldReadable", "Shared", "Invited", "Joined", "Custom"])
    );
    assert_eq!(
        serde_json::to_value([
            RoomDirectoryVisibility::Public,
            RoomDirectoryVisibility::Private,
            RoomDirectoryVisibility::Unsupported,
            RoomDirectoryVisibility::Unknown,
        ])
        .expect("directory visibility should serialize"),
        json!(["Public", "Private", "Unsupported", "Unknown"])
    );
}
