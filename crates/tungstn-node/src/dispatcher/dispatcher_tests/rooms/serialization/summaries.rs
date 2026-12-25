use serde_json::json;
use tungstn_core::room::{
    RoomMembership, RoomSummary, RoomUpgradeRelation, RoomUploadedAttachment,
};
use tungstn_ipc_types::{
    MediaUploadConfig, MyProfile, PushRule, RoomType, RoomVersionCapabilityEntry,
    RoomVersionStability, RoomVersionsCapability,
};

fn populated_room_summary() -> RoomSummary {
    RoomSummary {
        client_id: "client-a".to_owned(),
        room_id: "!room:example.org".to_owned(),
        display_name: "Project Room".to_owned(),
        avatar_url: Some("mxc://example.org/avatar".to_owned()),
        topic: Some("Release coordination".to_owned()),
        permalink: Some("https://matrix.to/#/!room:example.org".to_owned()),
        room_version: Some("11".to_owned()),
        upgrade: RoomUpgradeRelation {
            predecessor_room_id: Some("!old:example.org".to_owned()),
            successor_room_id: Some("!new:example.org".to_owned()),
            successor_reason: Some("Upgrade to room version 11".to_owned()),
        },
        room_type: RoomType::Default,
        membership: RoomMembership::Joined,
        is_encrypted: true,
        is_direct: false,
        invite_sender_id: None,
        can_invite: true,
        unread_count: 7,
        highlight_count: 2,
        is_marked_unread: false,
        last_event_timestamp: None,
        last_event_preview: None,
        push_rule: PushRule::MentionsOnly,
        member_count: 42,
    }
}

#[test]
fn room_summary_response_preserves_nested_snake_case_contract() {
    assert_eq!(
        serde_json::to_value(populated_room_summary()).expect("room summary should serialize"),
        json!({
            "client_id": "client-a",
            "room_id": "!room:example.org",
            "display_name": "Project Room",
            "avatar_url": "mxc://example.org/avatar",
            "topic": "Release coordination",
            "permalink": "https://matrix.to/#/!room:example.org",
            "room_version": "11",
            "upgrade": {
                "predecessor_room_id": "!old:example.org",
                "successor_room_id": "!new:example.org",
                "successor_reason": "Upgrade to room version 11"
            },
            "room_type": "Default",
            "membership": "Joined",
            "is_encrypted": true,
            "is_direct": false,
            "invite_sender_id": null,
            "can_invite": true,
            "unread_count": 7,
            "highlight_count": 2,
            "is_marked_unread": false,
            "last_event_timestamp": null,
            "last_event_preview": null,
            "push_rule": "MentionsOnly",
            "member_count": 42
        })
    );
}

#[test]
fn room_summary_list_response_preserves_null_fields() {
    let summary = RoomSummary {
        client_id: "client-b".to_owned(),
        room_id: "!invite:example.org".to_owned(),
        display_name: "Invited Room".to_owned(),
        avatar_url: None,
        topic: None,
        permalink: None,
        room_version: None,
        upgrade: RoomUpgradeRelation::default(),
        room_type: RoomType::Default,
        membership: RoomMembership::Invited,
        is_encrypted: false,
        is_direct: true,
        invite_sender_id: Some("@alice:example.org".to_owned()),
        can_invite: false,
        unread_count: 0,
        highlight_count: 0,
        is_marked_unread: true,
        last_event_timestamp: None,
        last_event_preview: None,
        push_rule: PushRule::Notify,
        member_count: 2,
    };

    assert_eq!(
        serde_json::to_value(vec![summary]).expect("room summaries should serialize"),
        json!([{
            "client_id": "client-b",
            "room_id": "!invite:example.org",
            "display_name": "Invited Room",
            "avatar_url": null,
            "topic": null,
            "permalink": null,
            "room_version": null,
            "upgrade": {
                "predecessor_room_id": null,
                "successor_room_id": null,
                "successor_reason": null
            },
            "room_type": "Default",
            "membership": "Invited",
            "is_encrypted": false,
            "is_direct": true,
            "invite_sender_id": "@alice:example.org",
            "can_invite": false,
            "unread_count": 0,
            "highlight_count": 0,
            "is_marked_unread": true,
            "last_event_timestamp": null,
            "last_event_preview": null,
            "push_rule": "Notify",
            "member_count": 2
        }])
    );
}

#[test]
fn room_versions_response_preserves_all_stability_variants() {
    let capability = RoomVersionsCapability {
        default_version: "11".to_owned(),
        available: vec![
            RoomVersionCapabilityEntry {
                version: "10".to_owned(),
                stability: RoomVersionStability::Stable,
            },
            RoomVersionCapabilityEntry {
                version: "org.matrix.msc4014".to_owned(),
                stability: RoomVersionStability::Unstable,
            },
            RoomVersionCapabilityEntry {
                version: "com.example.custom".to_owned(),
                stability: RoomVersionStability::Unknown,
            },
        ],
    };

    assert_eq!(
        serde_json::to_value(capability).expect("room versions should serialize"),
        json!({
            "default_version": "11",
            "available": [
                { "version": "10", "stability": "Stable" },
                { "version": "org.matrix.msc4014", "stability": "Unstable" },
                { "version": "com.example.custom", "stability": "Unknown" }
            ]
        })
    );
}

#[test]
fn media_upload_config_preserves_explicit_camel_case_contract() {
    assert_eq!(
        serde_json::to_value(MediaUploadConfig {
            max_upload_bytes: 100 * 1024 * 1024,
        })
        .expect("media upload config should serialize"),
        json!({ "maxUploadBytes": 104_857_600_u64 })
    );
}

#[test]
fn uploaded_attachment_responses_preserve_optional_fields() {
    for (attachment, expected) in [
        (
            RoomUploadedAttachment {
                thread_file: None,
                filename: "diagram.png".to_owned(),
                mime_type: "image/png".to_owned(),
                size: 4_096,
                url: None,
                metadata_removal: Some(tungstn_ipc_types::room::ImageMetadataRemoval {
                    removed_count: 1,
                    details: "Exif.Image.Artist: PRIVATE-AUTHOR".into(),
                    truncated: false,
                    retained_count: 1,
                    retained_details: "Exif.Image.Orientation: 6".into(),
                    retained_truncated: false,
                }),
                source_json: Some(
                    r#"{"url":"mxc://example.org/encrypted","v":"v2","key":{"kty":"oct","key_ops":["decrypt","encrypt"],"alg":"A256CTR","k":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","ext":true},"iv":"AAAAAAAAAAAAAAAAAAAAAA","hashes":{"sha256":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}"#
                        .to_owned(),
                ),
            },
            json!({
                "filename": "diagram.png",
                "mime_type": "image/png",
                "size": 4_096,
                "url": null,
                "metadata_removal": {
                    "removed_count": 1,
                    "details": "Exif.Image.Artist: PRIVATE-AUTHOR",
                    "truncated": false,
                    "retained_count": 1,
                    "retained_details": "Exif.Image.Orientation: 6",
                    "retained_truncated": false
                },
                "source_json": r#"{"url":"mxc://example.org/encrypted","v":"v2","key":{"kty":"oct","key_ops":["decrypt","encrypt"],"alg":"A256CTR","k":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","ext":true},"iv":"AAAAAAAAAAAAAAAAAAAAAA","hashes":{"sha256":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}"#
            }),
        ),
        (
            RoomUploadedAttachment {
                thread_file: None,
                filename: "notes.txt".to_owned(),
                mime_type: "text/plain".to_owned(),
                size: 128,
                url: Some("mxc://example.org/plain".to_owned()),
                source_json: None,
                metadata_removal: None,
            },
            json!({
                "filename": "notes.txt",
                "mime_type": "text/plain",
                "size": 128,
                "url": "mxc://example.org/plain",
                "source_json": null
            }),
        ),
    ] {
        assert_eq!(
            serde_json::to_value(attachment).expect("uploaded attachment should serialize"),
            expected
        );
    }
}

#[test]
fn profile_response_preserves_populated_and_null_fields() {
    for (profile, expected) in [
        (
            MyProfile {
                username_style: None,
                username_style_state: tungstn_ipc_types::UsernameStyleState::Absent,
                member_card_background: None,
                member_card_background_state: tungstn_ipc_types::MemberCardBackgroundState::Absent,
                user_id: "@alice:example.org".to_owned(),
                device_id: Some("ALICEDEVICE".to_owned()),
                display_name: Some("Alice".to_owned()),
                avatar_url: Some("mxc://example.org/alice".to_owned()),
                banner_url: Some("mxc://example.org/banner".to_owned()),
                profile_status: Some("Available".to_owned()),
                profile_bio: Some("Building Matrix clients".to_owned()),
            },
            json!({
                "user_id": "@alice:example.org",
                "device_id": "ALICEDEVICE",
                "display_name": "Alice",
                "avatar_url": "mxc://example.org/alice",
                "banner_url": "mxc://example.org/banner",
                "profile_status": "Available",
                "profile_bio": "Building Matrix clients",
                "username_style": null,
                "username_style_state": "absent",
                "member_card_background": null,
                "member_card_background_state": "absent"
            }),
        ),
        (
            MyProfile {
                username_style: None,
                username_style_state: tungstn_ipc_types::UsernameStyleState::Absent,
                member_card_background: None,
                member_card_background_state: tungstn_ipc_types::MemberCardBackgroundState::Absent,
                user_id: "@unknown:example.org".to_owned(),
                device_id: None,
                display_name: None,
                avatar_url: None,
                banner_url: None,
                profile_status: None,
                profile_bio: None,
            },
            json!({
                "user_id": "@unknown:example.org",
                "device_id": null,
                "display_name": null,
                "avatar_url": null,
                "banner_url": null,
                "profile_status": null,
                "profile_bio": null,
                "username_style": null,
                "username_style_state": "absent",
                "member_card_background": null,
                "member_card_background_state": "absent"
            }),
        ),
    ] {
        assert_eq!(
            serde_json::to_value(profile).expect("profile should serialize"),
            expected
        );
    }
}

#[test]
fn string_and_unit_responses_preserve_bare_json_contracts() {
    assert_eq!(
        serde_json::to_value("!room:example.org".to_owned()).expect("string should serialize"),
        json!("!room:example.org")
    );
    assert_eq!(
        serde_json::to_value(()).expect("unit should serialize"),
        json!(null)
    );
}
