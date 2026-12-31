use matrix_sdk::{
    ruma::{
        OwnedUserId, RoomVersionId, UserId, event_id,
        events::{
            AnySyncStateEvent,
            room::member::{MembershipState, RoomMemberEvent},
        },
        mxc_uri, room_id,
        serde::Raw,
        user_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::json;
use tungstn_core::{
    error::Result,
    models::{member::MemberInfo, permissions::Permissions},
    room::{RoomHandle, RoomModerationState},
    space::SpaceHandle,
};

mod expected;

pub(super) use expected::{expected_members, expected_moderation_state, expected_permissions};

const ADMIN_USER_ID: &str = "@admin:example.org";
const MODERATOR_USER_ID: &str = "@moderator:example.org";
const MEMBER_USER_ID: &str = "@member:example.org";
const INVITED_USER_ID: &str = "@invited:example.org";
const BANNED_USER_ID: &str = "@banned:example.org";

#[derive(Clone, Copy, Debug)]
pub(super) enum MemberListApi {
    RoomMembers,
    SpaceMembers,
}

impl MemberListApi {
    pub(super) const ALL: [Self; 2] = [Self::RoomMembers, Self::SpaceMembers];

    pub(super) async fn read(self, fixture: &MemberReadFixture) -> Result<Vec<MemberInfo>> {
        match self {
            Self::RoomMembers => fixture.room_handle.room_members().members().await,
            Self::SpaceMembers => fixture.space_handle.room_members().members().await,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum RoomPermissionApi {
    RoomMembers,
}

impl RoomPermissionApi {
    pub(super) const ALL: [Self; 1] = [Self::RoomMembers];

    pub(super) async fn read(self, fixture: &MemberReadFixture) -> Permissions {
        match self {
            Self::RoomMembers => fixture.room_handle.room_members().permissions().await,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum ModerationReadApi {
    RoomMembers,
    SpaceMembers,
}

impl ModerationReadApi {
    pub(super) const ALL: [Self; 2] = [Self::RoomMembers, Self::SpaceMembers];

    pub(super) async fn read(self, fixture: &MemberReadFixture) -> Result<RoomModerationState> {
        match self {
            Self::RoomMembers => fixture.room_handle.room_members().moderation_state().await,
            Self::SpaceMembers => fixture.space_handle.room_members().moderation_state().await,
        }
    }
}

pub(super) struct MemberReadFixture {
    server: MatrixMockServer,
    pub(super) room_handle: RoomHandle,
    pub(super) space_handle: SpaceHandle,
    pub(super) own_user_id: OwnedUserId,
}

impl MemberReadFixture {
    pub(super) async fn joined_space() -> Self {
        Self::joined_space_with_emoticon_power_levels(73, 71, 70).await
    }

    pub(super) async fn joined_space_with_emoticon_power_levels(
        room_image_pack_pl: i64,
        legacy_msc2545_pl: i64,
        legacy_ponies_pl: i64,
    ) -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!member-reads:example.org");
        let own_user_id = client
            .user_id()
            .expect("mock client should have a user ID")
            .to_owned();
        let events = EventFactory::new().room(room_id).sender(&own_user_id);
        let room = JoinedRoomBuilder::new(room_id)
            .add_state_event(
                events
                    .create(&own_user_id, RoomVersionId::V1)
                    .with_space_type(),
            )
            .add_state_event(
                events
                    .member(&own_user_id)
                    .display_name("Current User")
                    .membership(MembershipState::Join),
            )
            .add_state_event(
                events
                    .member(user_id!("@admin:example.org"))
                    .display_name("Admin")
                    .avatar_url(mxc_uri!("mxc://example.org/admin"))
                    .membership(MembershipState::Join),
            )
            .add_state_event(
                events
                    .member(user_id!("@moderator:example.org"))
                    .display_name("Moderator")
                    .avatar_url(mxc_uri!("mxc://example.org/moderator"))
                    .membership(MembershipState::Join),
            )
            .add_state_event(
                events
                    .member(user_id!("@member:example.org"))
                    .display_name("Member")
                    .avatar_url(mxc_uri!("mxc://example.org/member"))
                    .membership(MembershipState::Join),
            )
            .add_state_event(
                events
                    .member(user_id!("@invited:example.org"))
                    .display_name("Invited User")
                    .avatar_url(mxc_uri!("mxc://example.org/invited"))
                    .membership(MembershipState::Invite),
            )
            .add_state_event(
                events
                    .member(user_id!("@banned:example.org"))
                    .display_name("Banned User")
                    .avatar_url(mxc_uri!("mxc://example.org/banned"))
                    .membership(MembershipState::Ban)
                    .reason("Repeated abuse"),
            )
            .add_state_event(raw_power_levels_state(
                &own_user_id,
                room_image_pack_pl,
                legacy_msc2545_pl,
                legacy_ponies_pl,
            ));
        server.sync_room(&client, room).await;
        let room = client
            .get_room(room_id)
            .expect("mock sync should create the joined space");

        Self {
            server,
            room_handle: RoomHandle::from_matrix_room("client-a", room.clone()),
            space_handle: SpaceHandle::from_matrix_room("client-a", room),
            own_user_id,
        }
    }

    pub(super) async fn mock_members_ok(&self) {
        self.server
            .mock_get_members()
            .ok(member_events(&self.own_user_id))
            .mock_once()
            .mount()
            .await;
    }

    pub(super) async fn mock_members_error(&self, expected_requests: u64) {
        self.server
            .mock_get_members()
            .error_unrecognized()
            .expect(expected_requests)
            .mount()
            .await;
    }

    pub(super) async fn member_request_count(&self) -> usize {
        self.server
            .received_requests()
            .await
            .expect("mock server should record requests")
            .iter()
            .filter(|request| {
                request.method.as_str() == "GET"
                    && request.url.path()
                        == "/_matrix/client/v3/rooms/!member-reads:example.org/members"
            })
            .count()
    }
}

fn member_events(own_user_id: &UserId) -> Vec<Raw<RoomMemberEvent>> {
    let events = EventFactory::new()
        .room(room_id!("!member-reads:example.org"))
        .sender(own_user_id);

    vec![
        events
            .member(user_id!("@moderator:example.org"))
            .event_id(event_id!("$moderator:example.org"))
            .display_name("Moderator")
            .avatar_url(mxc_uri!("mxc://example.org/moderator"))
            .membership(MembershipState::Join)
            .into_raw(),
        events
            .member(own_user_id)
            .event_id(event_id!("$current-user:example.org"))
            .display_name("Current User")
            .membership(MembershipState::Join)
            .into_raw(),
        events
            .member(user_id!("@banned:example.org"))
            .event_id(event_id!("$banned:example.org"))
            .display_name("Banned User")
            .avatar_url(mxc_uri!("mxc://example.org/banned"))
            .membership(MembershipState::Ban)
            .reason("Repeated abuse")
            .into_raw(),
        events
            .member(user_id!("@member:example.org"))
            .event_id(event_id!("$member:example.org"))
            .display_name("Member")
            .avatar_url(mxc_uri!("mxc://example.org/member"))
            .membership(MembershipState::Join)
            .into_raw(),
        events
            .member(user_id!("@invited:example.org"))
            .event_id(event_id!("$invited:example.org"))
            .display_name("Invited User")
            .avatar_url(mxc_uri!("mxc://example.org/invited"))
            .membership(MembershipState::Invite)
            .into_raw(),
        events
            .member(user_id!("@admin:example.org"))
            .event_id(event_id!("$admin:example.org"))
            .display_name("Admin")
            .avatar_url(mxc_uri!("mxc://example.org/admin"))
            .membership(MembershipState::Join)
            .into_raw(),
    ]
}

fn raw_power_levels_state(
    own_user_id: &UserId,
    room_image_pack_pl: i64,
    legacy_msc2545_pl: i64,
    legacy_ponies_pl: i64,
) -> Raw<AnySyncStateEvent> {
    serde_json::from_value(json!({
        "content": {
            "ban": 70,
            "events": {
                "im.ponies.room_emotes": legacy_ponies_pl,
                "m.image_pack": legacy_msc2545_pl,
                "m.room.avatar": 71,
                "m.room.encryption": 70,
                "m.room.image_pack": room_image_pack_pl,
                "m.room.join_rules": 69,
                "m.room.message": 60,
                "m.room.name": 70,
                "m.room.pinned_events": 70,
                "m.room.power_levels": 71,
                "m.room.tombstone": 71,
                "m.room.topic": 69,
                "m.space.child": 69,
            },
            "events_default": 72,
            "invite": 69,
            "kick": 71,
            "notifications": {
                "room": 70,
            },
            "redact": 70,
            "state_default": 73,
            "users": {
                own_user_id.as_str(): 70,
                ADMIN_USER_ID: 100,
                MODERATOR_USER_ID: 50,
                MEMBER_USER_ID: 1,
                BANNED_USER_ID: 40,
            },
            "users_default": 0,
        },
        "event_id": "$member-read-power-levels:example.org",
        "origin_server_ts": 1,
        "sender": own_user_id,
        "state_key": "",
        "type": "m.room.power_levels",
    }))
    .expect("valid raw power-level state event")
}
