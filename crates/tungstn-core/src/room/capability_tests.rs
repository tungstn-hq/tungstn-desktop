use std::collections::BTreeMap;

use matrix_sdk::{
    ruma::{
        api::client::room::Visibility,
        events::room::{
            guest_access::{GuestAccess, RoomGuestAccessEventContent},
            history_visibility::HistoryVisibility,
            join_rules::JoinRule,
        },
        int, owned_room_alias_id, room_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

use super::{RoomGuestAccess, RoomHandle, RoomHistoryVisibility, RoomJoinRule};

async fn joined_room_handle() -> (MatrixMockServer, RoomHandle) {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!settings:example.org");
    let own_user_id = client
        .user_id()
        .expect("mock client should have a user ID")
        .to_owned();
    let events = EventFactory::new().sender(&own_user_id);
    let mut power_levels =
        matrix_sdk::ruma::events::room::power_levels::RoomPowerLevelsEventContent::new(
            &matrix_sdk::ruma::room_version_rules::AuthorizationRules::V1,
        );
    power_levels.users = BTreeMap::from([(own_user_id, int!(100))]);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_state_event(events.room_join_rules(JoinRule::Public))
                .add_state_event(
                    events
                        .event(RoomGuestAccessEventContent::new(GuestAccess::CanJoin))
                        .state_key(""),
                )
                .add_state_event(events.room_history_visibility(HistoryVisibility::WorldReadable))
                .add_state_event(events.canonical_alias(
                    Some(owned_room_alias_id!("#settings:example.org")),
                    vec![owned_room_alias_id!("#alternate:example.org")],
                ))
                .add_state_event(events.event(power_levels).state_key("")),
        )
        .await;
    let room = client
        .get_room(room_id)
        .expect("mock sync should create the joined room");

    (server, RoomHandle::from_matrix_room("client-a", room))
}

#[tokio::test]
async fn room_settings_capability_preserves_parent_identity_and_access_state_contract() {
    let (server, handle) = joined_room_handle().await;
    let settings = handle.settings();

    assert_eq!(settings.client_id(), handle.client_id);
    assert_eq!(settings.room_id(), handle.room_id());
    server
        .mock_room_directory_get_room_visibility()
        .ok(Visibility::Public)
        .mock_once()
        .mount()
        .await;

    let state = settings.access_state().await;
    assert_eq!(
        serde_json::to_value(state).expect("focused access state should serialize"),
        serde_json::json!({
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
                "can_react": true,
                "can_pin_events": false,
                "can_redact_own": true,
                "can_redact_others": false,
                "can_edit_emoticons": false,
                "can_edit_children": false,
                "can_upgrade_room": false,
                "can_join_voice": false,
            },
            "join_rule": "Public",
            "join_rule_raw": "public",
            "guest_access": "CanJoin",
            "guest_access_raw": "can_join",
            "history_visibility": "WorldReadable",
            "history_visibility_raw": "world_readable",
            "canonical_alias": "#settings:example.org",
            "alt_aliases": ["#alternate:example.org"],
            "permalink": "https://matrix.to/#/%23settings:example.org",
            "directory_visibility": "Public",
            "directory_visibility_raw": "public",
            "directory_visibility_supported": true,
            "can_change_directory_visibility": false,
            "is_encrypted": false,
        })
    );
}

#[tokio::test]
async fn room_settings_access_state_preserves_directory_visibility_failure_fallback() {
    let (server, handle) = joined_room_handle().await;
    let settings = handle.settings();

    server
        .mock_room_directory_get_room_visibility()
        .error500()
        .mock_once()
        .mount()
        .await;

    let state = settings.access_state().await;
    assert_eq!(
        serde_json::to_value(state).expect("fallback access state should serialize"),
        serde_json::json!({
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
                "can_react": true,
                "can_pin_events": false,
                "can_redact_own": true,
                "can_redact_others": false,
                "can_edit_emoticons": false,
                "can_edit_children": false,
                "can_upgrade_room": false,
                "can_join_voice": false,
            },
            "join_rule": "Public",
            "join_rule_raw": "public",
            "guest_access": "CanJoin",
            "guest_access_raw": "can_join",
            "history_visibility": "WorldReadable",
            "history_visibility_raw": "world_readable",
            "canonical_alias": "#settings:example.org",
            "alt_aliases": ["#alternate:example.org"],
            "permalink": "https://matrix.to/#/%23settings:example.org",
            "directory_visibility": "Unknown",
            "directory_visibility_raw": null,
            "directory_visibility_supported": false,
            "can_change_directory_visibility": false,
            "is_encrypted": false,
        })
    );
}

#[tokio::test]
async fn room_settings_capability_preserves_validation_errors() {
    let (_server, handle) = joined_room_handle().await;
    let settings = handle.settings();

    assert_eq!(
        settings
            .set_join_rule(RoomJoinRule::Unknown)
            .await
            .expect_err("unsupported join rule should fail")
            .to_string(),
        "This room join rule cannot be edited yet"
    );
    assert_eq!(
        settings
            .set_guest_access(RoomGuestAccess::Custom)
            .await
            .expect_err("custom guest access should fail")
            .to_string(),
        "This guest access value cannot be edited yet"
    );
    assert_eq!(
        settings
            .set_history_visibility(RoomHistoryVisibility::Custom)
            .await
            .expect_err("custom history visibility should fail")
            .to_string(),
        "This history visibility value cannot be edited yet"
    );
}
