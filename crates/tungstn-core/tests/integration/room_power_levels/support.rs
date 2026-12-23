use matrix_sdk::{
    ruma::{
        RoomVersionId,
        events::{AnySyncStateEvent, room::member::MembershipState},
        room_id,
        serde::Raw,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::{Value, json};
use tungstn_core::room::RoomHandle;

pub(super) const CAROL_USER_ID: &str = "@carol:example.org";
pub(super) const BOB_USER_ID: &str = "@bob:example.org";
pub(super) const EQUAL_LEVEL_USER_ID: &str = "@equal:example.org";
pub(super) const ADDITIONAL_CREATOR_USER_ID: &str = "@co-creator:example.org";
pub(super) const POWER_LEVELS_STATE_PATH: &str =
    r"^/_matrix/client/v3/rooms/.*/state/m\.room\.power_levels/$";

pub(super) struct PowerLevelFixture {
    pub(super) server: MatrixMockServer,
    pub(super) handle: RoomHandle,
    pub(super) own_user_id: String,
}

pub(super) fn base_power_levels_json(own_user_id: &str, include_equal_level_user: bool) -> Value {
    let mut content = json!({
        "ban": 51,
        "events": {
            "com.example.unrelated": 17,
            "m.room.name": 70,
        },
        "events_default": 10,
        "invite": 11,
        "kick": 52,
        "notifications": {
            "room": 53,
        },
        "redact": 54,
        "state_default": 55,
        "users": {
            CAROL_USER_ID: 25,
        },
        "users_default": 12,
    });
    let users = content["users"]
        .as_object_mut()
        .expect("power-level users fixture is an object");
    users.insert(own_user_id.to_owned(), json!(100));
    if include_equal_level_user {
        users.insert(EQUAL_LEVEL_USER_ID.to_owned(), json!(100));
    }
    content
}

fn raw_power_levels_state(content: Value, own_user_id: &str) -> Raw<AnySyncStateEvent> {
    serde_json::from_value(json!({
        "content": content,
        "event_id": "$power-levels:example.org",
        "origin_server_ts": 1,
        "sender": own_user_id,
        "state_key": "",
        "type": "m.room.power_levels",
    }))
    .expect("valid raw power-level state event")
}

pub(super) async fn joined_room_handle(include_equal_level_user: bool) -> PowerLevelFixture {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!power-levels:example.org");
    let own_user_id = client
        .user_id()
        .expect("mock client should have a user ID")
        .to_owned();
    let carol_user_id: matrix_sdk::ruma::OwnedUserId = CAROL_USER_ID
        .parse()
        .expect("static Carol user ID should parse");
    let equal_level_user_id: matrix_sdk::ruma::OwnedUserId = EQUAL_LEVEL_USER_ID
        .parse()
        .expect("static equal-level user ID should parse");
    let events = EventFactory::new().room(room_id).sender(&own_user_id);
    let mut room_builder = JoinedRoomBuilder::new(room_id)
        .add_state_event(events.create(&own_user_id, RoomVersionId::V1))
        .add_state_event(
            events
                .member(&own_user_id)
                .membership(MembershipState::Join),
        )
        .add_state_event(
            events
                .member(&carol_user_id)
                .membership(MembershipState::Join),
        )
        .add_state_event(raw_power_levels_state(
            base_power_levels_json(own_user_id.as_str(), include_equal_level_user),
            own_user_id.as_str(),
        ));
    if include_equal_level_user {
        room_builder = room_builder.add_state_event(
            events
                .member(&equal_level_user_id)
                .membership(MembershipState::Join),
        );
    }
    server.sync_room(&client, room_builder).await;
    let room = client
        .get_room(room_id)
        .expect("mock sync should create the joined room");

    PowerLevelFixture {
        server,
        handle: RoomHandle::from_matrix_room("client-a", room),
        own_user_id: own_user_id.to_string(),
    }
}

pub(super) async fn joined_v12_room_handle_with_additional_creator() -> PowerLevelFixture {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!power-levels-v12:example.org");
    let own_user_id = client
        .user_id()
        .expect("mock client should have a user ID")
        .to_owned();
    let carol_user_id: matrix_sdk::ruma::OwnedUserId = CAROL_USER_ID
        .parse()
        .expect("static Carol user ID should parse");
    let additional_creator_id: matrix_sdk::ruma::OwnedUserId = ADDITIONAL_CREATOR_USER_ID
        .parse()
        .expect("static additional creator ID should parse");
    let events = EventFactory::new().room(room_id).sender(&own_user_id);
    let create_event: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
        "content": {
            "room_version": "12",
            "additional_creators": [ADDITIONAL_CREATOR_USER_ID],
        },
        "event_id": "$create-v12:example.org",
        "origin_server_ts": 1,
        "sender": own_user_id,
        "state_key": "",
        "type": "m.room.create",
    }))
    .expect("valid v12 create state event");
    let power_levels_event = raw_power_levels_state(
        json!({
            "users_default": 0,
            "users": {
                CAROL_USER_ID: 25,
            },
        }),
        own_user_id.as_str(),
    );
    let room_builder = JoinedRoomBuilder::new(room_id)
        .add_state_event(create_event)
        .add_state_event(
            events
                .member(&own_user_id)
                .display_name("Owner")
                .membership(MembershipState::Join),
        )
        .add_state_event(
            events
                .member(&additional_creator_id)
                .display_name("Co-Creator")
                .membership(MembershipState::Join),
        )
        .add_state_event(
            events
                .member(&carol_user_id)
                .display_name("Carol")
                .membership(MembershipState::Join),
        )
        .add_state_event(power_levels_event);
    server.sync_room(&client, room_builder).await;
    let room = client
        .get_room(room_id)
        .expect("mock sync should create the joined v12 room");

    PowerLevelFixture {
        server,
        handle: RoomHandle::from_matrix_room("client-v12", room),
        own_user_id: own_user_id.to_string(),
    }
}

pub(super) fn state_request_bodies(requests: &[wiremock::Request]) -> Vec<Value> {
    requests
        .iter()
        .filter(|request| request.method.as_str() == "PUT")
        .filter(|request| request.url.path().ends_with("/state/m.room.power_levels/"))
        .map(|request| {
            request
                .body_json()
                .expect("power-level state request body is JSON")
        })
        .collect()
}

pub(super) fn with_default_updates(mut content: Value) -> Value {
    content["users_default"] = json!(6);
    content["events_default"] = json!(16);
    content["state_default"] = json!(66);
    content["invite"] = json!(26);
    content["kick"] = json!(56);
    content["ban"] = json!(76);
    content["redact"] = json!(86);
    content["notifications"]["room"] = json!(81);
    content
}

pub(super) fn with_event(mut content: Value, event_type: &str, power_level: i64) -> Value {
    content["events"][event_type] = json!(power_level);
    content
}

pub(super) fn without_event(mut content: Value, event_type: &str) -> Value {
    content["events"]
        .as_object_mut()
        .expect("power-level events fixture is an object")
        .remove(event_type);
    content
}

pub(super) fn with_user(mut content: Value, user_id: &str, power_level: i64) -> Value {
    content["users"][user_id] = json!(power_level);
    content
}

pub(super) fn without_user(mut content: Value, user_id: &str) -> Value {
    content["users"]
        .as_object_mut()
        .expect("power-level users fixture is an object")
        .remove(user_id);
    content
}
