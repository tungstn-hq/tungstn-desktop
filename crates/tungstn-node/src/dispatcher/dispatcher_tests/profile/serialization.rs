use serde_json::json;
use tungstn_ipc_types::{ProfileFieldSupport, UserProfile};

#[test]
fn user_profile_response_preserves_serialization_contract() {
    for (profile, expected) in [
        (
            UserProfile {
                username_style: None,
                username_style_state: tungstn_ipc_types::UsernameStyleState::Absent,
                member_card_background: None,
                member_card_background_state: tungstn_ipc_types::MemberCardBackgroundState::Absent,
                user_id: "@alice:example.org".to_owned(),
                display_name: Some("Alice".to_owned()),
                avatar_url: Some("mxc://example.org/avatar".to_owned()),
                banner_url: Some("mxc://example.org/banner".to_owned()),
                profile_status: Some("Working remotely".to_owned()),
                profile_bio: Some("Matrix enthusiast".to_owned()),
            },
            json!({
                "user_id": "@alice:example.org",
                "display_name": "Alice",
                "avatar_url": "mxc://example.org/avatar",
                "banner_url": "mxc://example.org/banner",
                "profile_status": "Working remotely",
                "profile_bio": "Matrix enthusiast",
                "username_style": null,
                "username_style_state": "absent",
                "member_card_background": null,
                "member_card_background_state": "absent"
            }),
        ),
        (
            UserProfile {
                username_style: None,
                username_style_state: tungstn_ipc_types::UsernameStyleState::Absent,
                member_card_background: None,
                member_card_background_state: tungstn_ipc_types::MemberCardBackgroundState::Absent,
                user_id: "@unknown:example.org".to_owned(),
                display_name: None,
                avatar_url: None,
                banner_url: None,
                profile_status: None,
                profile_bio: None,
            },
            json!({
                "user_id": "@unknown:example.org",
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
            serde_json::to_value(profile).expect("user profile should serialize"),
            expected
        );
    }
}

#[test]
fn profile_field_support_and_unit_responses_preserve_serialization_contracts() {
    for supported in [false, true] {
        assert_eq!(
            serde_json::to_value(ProfileFieldSupport {
                profile_kv_supported: supported,
                username_style: tungstn_ipc_types::ProfileFieldAccess::Unknown,
                profile_status: tungstn_ipc_types::ProfileFieldAccess::Unknown,
                profile_bio: tungstn_ipc_types::ProfileFieldAccess::Unknown,
                profile_banner: tungstn_ipc_types::ProfileFieldAccess::Unknown,
                member_card_background: tungstn_ipc_types::ProfileFieldAccess::Unknown,
            })
            .expect("profile field support should serialize"),
            json!({
                "profile_kv_supported": supported,
                "username_style": "unknown",
                "profile_status": "unknown",
                "profile_bio": "unknown",
                "profile_banner": "unknown",
                "member_card_background": "unknown"
            })
        );
    }

    assert_eq!(
        serde_json::to_value(()).expect("unit response should serialize"),
        json!(null)
    );
}
