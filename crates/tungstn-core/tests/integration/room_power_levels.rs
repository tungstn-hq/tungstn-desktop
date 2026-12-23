mod support;

use serde_json::json;
use support::*;
use tungstn_core::room::RoomPowerLevelDefaultsPatch;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

#[tokio::test]
async fn focused_power_level_state_preserves_the_exact_projection() {
    let fixture = joined_room_handle(false).await;

    let focused = fixture
        .handle
        .room_members()
        .power_level_state()
        .await
        .expect("focused power-level state should load");
    let expected = json!({
        "defaults": {
            "users_default": 12,
            "events_default": 10,
            "state_default": 55,
            "invite": 11,
            "kick": 52,
            "ban": 51,
            "redact": 54,
            "notifications_room": 53,
        },
        "events": [
            {
                "event_type": "com.example.unrelated",
                "power_level": 17,
            },
            {
                "event_type": "m.room.name",
                "power_level": 70,
            },
        ],
        "users": [
            {
                "user_id": fixture.own_user_id,
                "display_name": null,
                "avatar_url": null,
                "power_level": 100,
                "can_edit": true,
            },
            {
                "user_id": CAROL_USER_ID,
                "display_name": null,
                "avatar_url": null,
                "power_level": 25,
                "can_edit": true,
            },
        ],
        "current_user_id": fixture.own_user_id,
        "current_user_power_level": 100,
        "creator_user_ids": [],
        "current_user_is_creator": false,
        "can_edit": true,
    });

    assert_eq!(
        serde_json::to_value(focused).expect("focused power-level state should serialize"),
        expected
    );
}

#[tokio::test]
async fn v12_room_exposes_creators_separately_and_numeric_member_power_levels() {
    let fixture = joined_v12_room_handle_with_additional_creator().await;

    let state = fixture
        .handle
        .room_members()
        .power_level_state()
        .await
        .expect("v12 power-level state should load");
    assert!(state.current_user_is_creator);
    assert_eq!(state.current_user_power_level, None);
    assert!(state.can_edit);
    assert!(state.creator_user_ids.contains(&fixture.own_user_id));
    assert!(
        state
            .creator_user_ids
            .contains(&ADDITIONAL_CREATOR_USER_ID.to_owned())
    );
    assert!(
        state
            .users
            .iter()
            .all(|user| !state.creator_user_ids.contains(&user.user_id)),
        "creators must not be listed in users"
    );
    assert_eq!(state.users.len(), 1);
    assert_eq!(state.users[0].user_id, CAROL_USER_ID);
    assert_eq!(state.users[0].power_level, 25);

    fixture
        .server
        .mock_get_members()
        .ok(Vec::new())
        .mount()
        .await;
    let members = fixture
        .handle
        .room_members()
        .members()
        .await
        .expect("v12 members should load");
    let carol = members
        .iter()
        .find(|member| member.user_id == CAROL_USER_ID)
        .expect("Carol should be present");
    assert_eq!(carol.power_level, Some(25));
    assert!(!carol.is_creator);

    let additional_creator = members
        .iter()
        .find(|member| member.user_id == ADDITIONAL_CREATOR_USER_ID)
        .expect("additional creator should be present");
    assert_eq!(additional_creator.power_level, None);
    assert!(additional_creator.is_creator);

    let primary_creator = members
        .iter()
        .find(|member| member.user_id == fixture.own_user_id)
        .expect("primary creator should be present");
    assert_eq!(primary_creator.power_level, None);
    assert!(primary_creator.is_creator);
}

#[tokio::test]
async fn focused_power_level_mutations_preserve_exact_state_bodies() {
    let fixture = joined_room_handle(false).await;
    Mock::given(method("PUT"))
        .and(path_regex(POWER_LEVELS_STATE_PATH))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$power-level-state" })),
        )
        .expect(5)
        .mount(&fixture.server)
        .await;

    let defaults_patch = RoomPowerLevelDefaultsPatch {
        users_default: Some(6),
        events_default: Some(16),
        state_default: Some(66),
        invite: Some(26),
        kick: Some(56),
        ban: Some(76),
        redact: Some(86),
        notifications_room: Some(81),
    };
    fixture
        .handle
        .room_members()
        .update_power_level_defaults(defaults_patch)
        .await
        .expect("focused defaults patch should succeed");

    fixture
        .handle
        .room_members()
        .set_event_power_level("  m.room.topic \n", Some(61))
        .await
        .expect("focused event insert should succeed");
    fixture
        .handle
        .room_members()
        .set_event_power_level(" m.room.name ", None)
        .await
        .expect("focused event removal should succeed");

    fixture
        .handle
        .room_members()
        .set_user_power_level(BOB_USER_ID, Some(35))
        .await
        .expect("focused user insert should succeed");
    fixture
        .handle
        .room_members()
        .set_user_power_level(CAROL_USER_ID, None)
        .await
        .expect("focused user removal should succeed");

    let initial = base_power_levels_json(&fixture.own_user_id, false);
    let defaults = with_default_updates(initial.clone());
    let event_set = with_event(initial.clone(), "m.room.topic", 61);
    let event_removed = without_event(initial.clone(), "m.room.name");
    let user_set = with_user(initial.clone(), BOB_USER_ID, 35);
    let user_removed = without_user(initial, CAROL_USER_ID);
    // Mocked writes are not echoed into the synced room state, so each mutation
    // deliberately starts from the same original power-level event.
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("mock server records requests");

    assert_eq!(
        state_request_bodies(&requests),
        vec![defaults, event_set, event_removed, user_set, user_removed]
    );
}

#[tokio::test]
async fn focused_power_level_preflight_errors_do_not_mutate_state() {
    let fixture = joined_room_handle(false).await;

    let empty_event_error = fixture
        .handle
        .room_members()
        .set_event_power_level(" \n\t ", Some(50))
        .await
        .expect_err("focused empty event type should fail");
    assert_eq!(empty_event_error.to_string(), "Event type cannot be empty");

    fixture
        .handle
        .room_members()
        .set_user_power_level("not-a-matrix-user-id", Some(20))
        .await
        .expect_err("focused invalid user ID should fail");

    let overflow_patch = RoomPowerLevelDefaultsPatch {
        users_default: Some(i64::MAX),
        ..Default::default()
    };
    let overflow_defaults = fixture
        .handle
        .room_members()
        .update_power_level_defaults(overflow_patch)
        .await
        .expect_err("focused overflowing defaults patch should fail");
    assert!(
        overflow_defaults
            .to_string()
            .starts_with("Invalid Matrix power level:")
    );

    let overflow_event = fixture
        .handle
        .room_members()
        .set_event_power_level("m.room.topic", Some(i64::MAX))
        .await
        .expect_err("focused overflowing event power level should fail");
    assert!(
        overflow_event
            .to_string()
            .starts_with("Invalid Matrix power level:")
    );

    let overflow_user = fixture
        .handle
        .room_members()
        .set_user_power_level(BOB_USER_ID, Some(i64::MAX))
        .await
        .expect_err("focused overflowing user power level should fail");
    assert!(
        overflow_user
            .to_string()
            .starts_with("Invalid Matrix power level:")
    );

    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("mock server records requests");
    assert!(
        state_request_bodies(&requests).is_empty(),
        "preflight failures must not send power-level state mutations"
    );

    let denied_fixture = joined_room_handle(true).await;
    let denied_error = denied_fixture
        .handle
        .room_members()
        .set_user_power_level(EQUAL_LEVEL_USER_ID, Some(90))
        .await
        .expect_err("focused equal-level user edit should fail");
    assert_eq!(
        denied_error.to_string(),
        "You cannot edit this user's power level"
    );
    let denied_requests = denied_fixture
        .server
        .received_requests()
        .await
        .expect("denied mock server records requests");
    assert!(
        state_request_bodies(&denied_requests).is_empty(),
        "authorization failures must not send power-level state mutations"
    );
}
