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
use tungstn_core::{error::Result, room::RoomHandle, space::SpaceHandle};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

pub(super) const TARGET_USER_ID: &str = "@target:example.org";
pub(super) const MESSAGE_SEND_POWER_LEVEL: i64 = 42;
pub(super) const POWER_LEVELS_STATE_PATH: &str =
    "/_matrix/client/v3/rooms/!moderation:example.org/state/m.room.power_levels/";
pub(super) const KICK_PATH: &str = "/_matrix/client/v3/rooms/!moderation:example.org/kick";
pub(super) const BAN_PATH: &str = "/_matrix/client/v3/rooms/!moderation:example.org/ban";
pub(super) const UNBAN_PATH: &str = "/_matrix/client/v3/rooms/!moderation:example.org/unban";

#[derive(Clone, Copy, Debug)]
pub(super) enum ModerationApi {
    RoomMembers,
    SpaceMembers,
}

impl ModerationApi {
    pub(super) const ALL: [Self; 2] = [Self::RoomMembers, Self::SpaceMembers];

    pub(super) async fn mute(self, fixture: &ModerationFixture, user_id: &str) -> Result<()> {
        match self {
            Self::RoomMembers => fixture.room_handle.room_members().mute_user(user_id).await,
            Self::SpaceMembers => fixture.space_handle.room_members().mute_user(user_id).await,
        }
    }

    pub(super) async fn unmute(self, fixture: &ModerationFixture, user_id: &str) -> Result<()> {
        match self {
            Self::RoomMembers => {
                fixture
                    .room_handle
                    .room_members()
                    .unmute_user(user_id)
                    .await
            }
            Self::SpaceMembers => {
                fixture
                    .space_handle
                    .room_members()
                    .unmute_user(user_id)
                    .await
            }
        }
    }

    pub(super) async fn kick(
        self,
        fixture: &ModerationFixture,
        user_id: &str,
        reason: Option<&str>,
    ) -> Result<()> {
        match self {
            Self::RoomMembers => {
                fixture
                    .room_handle
                    .room_members()
                    .kick_user(user_id, reason)
                    .await
            }
            Self::SpaceMembers => {
                fixture
                    .space_handle
                    .room_members()
                    .kick_user(user_id, reason)
                    .await
            }
        }
    }

    pub(super) async fn ban(
        self,
        fixture: &ModerationFixture,
        user_id: &str,
        reason: Option<&str>,
    ) -> Result<()> {
        match self {
            Self::RoomMembers => {
                fixture
                    .room_handle
                    .room_members()
                    .ban_user(user_id, reason)
                    .await
            }
            Self::SpaceMembers => {
                fixture
                    .space_handle
                    .room_members()
                    .ban_user(user_id, reason)
                    .await
            }
        }
    }

    pub(super) async fn unban(self, fixture: &ModerationFixture, user_id: &str) -> Result<()> {
        match self {
            Self::RoomMembers => fixture.room_handle.room_members().unban_user(user_id).await,
            Self::SpaceMembers => {
                fixture
                    .space_handle
                    .room_members()
                    .unban_user(user_id)
                    .await
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum PermissionFixture {
    Allowed,
    EqualLevelTarget,
    CanBanButCannotKick,
    OwnUserCannotBan,
}

pub(super) struct ModerationFixture {
    pub(super) server: MatrixMockServer,
    pub(super) room_handle: RoomHandle,
    pub(super) space_handle: SpaceHandle,
    pub(super) own_user_id: String,
}

pub(super) fn base_power_levels_json(own_user_id: &str, fixture: PermissionFixture) -> Value {
    let (own_power_level, target_power_level) = match fixture {
        PermissionFixture::Allowed => (100, 25),
        PermissionFixture::EqualLevelTarget => (100, 100),
        PermissionFixture::CanBanButCannotKick => (51, 25),
        PermissionFixture::OwnUserCannotBan => (50, 25),
    };

    json!({
        "ban": 51,
        "events": {
            "com.example.unrelated": 17,
            "m.room.message": MESSAGE_SEND_POWER_LEVEL,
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
            own_user_id: own_power_level,
            TARGET_USER_ID: target_power_level,
            "@unrelated:example.org": 7,
        },
        "users_default": 12,
    })
}

fn raw_power_levels_state(content: Value, own_user_id: &str) -> Raw<AnySyncStateEvent> {
    serde_json::from_value(json!({
        "content": content,
        "event_id": "$moderation-power-levels:example.org",
        "origin_server_ts": 1,
        "sender": own_user_id,
        "state_key": "",
        "type": "m.room.power_levels",
    }))
    .expect("valid raw power-level state event")
}

pub(super) async fn joined_space_fixture(
    permissions: PermissionFixture,
    target_membership: MembershipState,
) -> ModerationFixture {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!moderation:example.org");
    let own_user_id = client
        .user_id()
        .expect("mock client should have a user ID")
        .to_owned();
    let target_user_id: matrix_sdk::ruma::OwnedUserId = TARGET_USER_ID
        .parse()
        .expect("static target user ID should parse");
    let events = EventFactory::new().room(room_id).sender(&own_user_id);
    let room_builder = JoinedRoomBuilder::new(room_id)
        .add_state_event(
            events
                .create(&own_user_id, RoomVersionId::V1)
                .with_space_type(),
        )
        .add_state_event(
            events
                .member(&own_user_id)
                .membership(MembershipState::Join),
        )
        .add_state_event(events.member(&target_user_id).membership(target_membership))
        .add_state_event(raw_power_levels_state(
            base_power_levels_json(own_user_id.as_str(), permissions),
            own_user_id.as_str(),
        ));
    server.sync_room(&client, room_builder).await;
    let room = client
        .get_room(room_id)
        .expect("mock sync should create the joined space");

    ModerationFixture {
        server,
        room_handle: RoomHandle::from_matrix_room("client-a", room.clone()),
        space_handle: SpaceHandle::from_matrix_room("client-a", room),
        own_user_id: own_user_id.to_string(),
    }
}

pub(super) async fn mock_power_level_write(server: &MatrixMockServer) {
    Mock::given(method("PUT"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/.*/state/m\.room\.power_levels/$",
        ))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$moderation" })),
        )
        .expect(1)
        .mount(server)
        .await;
}

pub(super) async fn mock_membership_write(server: &MatrixMockServer, action: &str) {
    Mock::given(method("POST"))
        .and(path_regex(format!(
            r"^/_matrix/client/v3/rooms/.*/{action}$"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(server)
        .await;
}

pub(super) fn mutation_requests(requests: &[wiremock::Request]) -> Vec<&wiremock::Request> {
    requests
        .iter()
        .filter(|request| {
            request.method.as_str() == "PUT"
                || request.method.as_str() == "POST"
                    && matches!(
                        request.url.path().rsplit('/').next(),
                        Some("kick" | "ban" | "unban")
                    )
        })
        .collect()
}

pub(super) fn with_target_power_level(mut content: Value, power_level: i64) -> Value {
    content["users"][TARGET_USER_ID] = json!(power_level);
    content
}
