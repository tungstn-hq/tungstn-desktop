#[path = "room_member_reads/support.rs"]
mod support;

use serde::Serialize;
use support::{
    MemberListApi, MemberReadFixture, ModerationReadApi, RoomPermissionApi, expected_members,
    expected_moderation_state, expected_permissions,
};
use tungstn_core::error::CoreError;

#[tokio::test]
async fn all_member_list_boundaries_preserve_the_exact_active_projection() {
    for api in MemberListApi::ALL {
        let fixture = MemberReadFixture::joined_space().await;
        fixture.mock_members_ok().await;
        let members = api
            .read(&fixture)
            .await
            .unwrap_or_else(|error| panic!("{api:?} should read members: {error}"));
        assert_eq!(
            sorted_member_projection(json(&members)),
            sorted_member_projection(expected_members(&fixture.own_user_id)),
            "{api:?}"
        );
        assert_eq!(fixture.member_request_count().await, 1, "{api:?}");
    }
}

#[tokio::test]
async fn room_permission_boundaries_preserve_every_field_and_legacy_emoticon_fallback() {
    for api in RoomPermissionApi::ALL {
        let fixture = MemberReadFixture::joined_space().await;
        fixture.mock_members_ok().await;
        let permissions = api.read(&fixture).await;

        assert_eq!(permissions, expected_permissions(), "{api:?}");
        assert!(permissions.can_edit_emoticons, "{api:?}");
        assert_eq!(fixture.member_request_count().await, 1, "{api:?}");
    }
}

#[tokio::test]
async fn can_edit_emoticons_accepts_each_of_the_three_room_image_pack_types() {
    // Current user has PL 70; test permitting only each single type, and none permitted.
    let cases = [
        ("m.room.image_pack only", (70, 71, 71), true),
        ("m.image_pack only", (71, 70, 71), true),
        ("im.ponies.room_emotes only", (71, 71, 70), true),
        ("none permitted", (71, 71, 71), false),
    ];

    for (label, (v119_pl, msc2545_pl, ponies_pl), expected) in cases {
        let fixture = MemberReadFixture::joined_space_with_emoticon_power_levels(
            v119_pl, msc2545_pl, ponies_pl,
        )
        .await;
        fixture.mock_members_ok().await;

        let room_permissions = fixture.room_handle.room_members().permissions().await;
        assert_eq!(
            room_permissions.can_edit_emoticons, expected,
            "room permissions ({label})"
        );
        let space_permissions = fixture.space_handle.permissions().await;
        assert_eq!(
            space_permissions.can_edit_emoticons, expected,
            "space permissions ({label})"
        );
    }
}

#[tokio::test]
async fn room_permission_boundaries_swallow_matrix_member_errors_after_projection() {
    for api in RoomPermissionApi::ALL {
        let fixture = MemberReadFixture::joined_space().await;
        fixture.mock_members_error(1).await;
        let permissions = api.read(&fixture).await;

        assert_eq!(permissions, expected_permissions(), "{api:?}");
        assert_eq!(fixture.member_request_count().await, 1, "{api:?}");
    }
}

#[tokio::test]
async fn space_permissions_remain_a_pure_projection_without_member_lookup() {
    let fixture = MemberReadFixture::joined_space().await;
    let permissions = fixture.space_handle.permissions().await;

    assert_eq!(permissions, expected_permissions());
    assert!(permissions.can_edit_emoticons);
    assert_eq!(fixture.member_request_count().await, 0);
}

#[tokio::test]
async fn all_moderation_read_boundaries_preserve_fields_thresholds_and_order() {
    for api in ModerationReadApi::ALL {
        let fixture = MemberReadFixture::joined_space().await;
        fixture.mock_members_ok().await;
        let state = api
            .read(&fixture)
            .await
            .unwrap_or_else(|error| panic!("{api:?} should read moderation state: {error}"));
        assert_eq!(
            json(&state),
            expected_moderation_state(&fixture.own_user_id),
            "{api:?}"
        );
        assert_eq!(fixture.member_request_count().await, 1, "{api:?}");
    }
}

#[tokio::test]
async fn all_member_list_boundaries_preserve_matrix_member_errors() {
    for api in MemberListApi::ALL {
        let fixture = MemberReadFixture::joined_space().await;
        fixture.mock_members_error(1).await;

        let error = api
            .read(&fixture)
            .await
            .expect_err("the Matrix member request should fail");
        assert_matrix_member_error(error, &format!("{api:?}"));
        assert_eq!(fixture.member_request_count().await, 1, "{api:?}");
    }
}

#[tokio::test]
async fn all_moderation_read_boundaries_preserve_matrix_member_errors() {
    for api in ModerationReadApi::ALL {
        let fixture = MemberReadFixture::joined_space().await;
        fixture.mock_members_error(2).await;

        let error = api
            .read(&fixture)
            .await
            .expect_err("the Matrix member request should fail");
        assert_matrix_member_error(error, &format!("{api:?}"));
        assert_eq!(fixture.member_request_count().await, 2, "{api:?}");
    }
}

fn json(value: &impl Serialize) -> serde_json::Value {
    serde_json::to_value(value).expect("member projection should serialize")
}

fn sorted_member_projection(mut projection: serde_json::Value) -> serde_json::Value {
    projection
        .as_array_mut()
        .expect("member projection should be an array")
        .sort_by(|left, right| left["user_id"].as_str().cmp(&right["user_id"].as_str()));
    projection
}

fn assert_matrix_member_error(error: CoreError, context: &str) {
    let display = error.to_string();
    let CoreError::MatrixApi { kind, code, msg } = error else {
        panic!("{context} should retain Matrix API error metadata");
    };
    assert_eq!(
        display, "matrix API error (M_UNRECOGNIZED): Unrecognized request",
        "{context} Matrix error display"
    );
    assert_eq!(kind, "M_UNRECOGNIZED", "{context} Matrix error kind");
    assert_eq!(code.as_deref(), Some("404"), "{context} HTTP status");
    assert_eq!(
        msg, "Unrecognized request",
        "{context} Matrix error message"
    );
}
