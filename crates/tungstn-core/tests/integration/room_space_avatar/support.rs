use matrix_sdk::{
    ruma::{RoomVersionId, events::room::member::MembershipState, room_id},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::json;
use tungstn_core::{error::Result, room::RoomHandle, space::SpaceHandle};
use wiremock::{
    Mock, Request, ResponseTemplate,
    matchers::{method, path},
};

pub(super) const AVATAR_BYTES: &[u8] =
    include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png");
pub(super) const AVATAR_MIME_TYPE: &str = "image/png";
pub(super) const AVATAR_MXC_URI: &str = "mxc://example.org/room-avatar";
pub(super) const MAX_UPLOAD_SIZE: u64 = 1_000_000;
pub(super) const MEDIA_CONFIG_PATH: &str = "/_matrix/client/v1/media/config";
pub(super) const MEDIA_UPLOAD_PATH: &str = "/_matrix/media/v3/upload";
pub(super) const AVATAR_STATE_PATH: &str =
    "/_matrix/client/v3/rooms/!avatar:example.org/state/m.room.avatar/";

#[derive(Clone, Copy, Debug)]
pub(super) enum AvatarApi {
    RoomSettings,
    SpaceHandle,
}

impl AvatarApi {
    pub(super) const ALL: [Self; 2] = [Self::RoomSettings, Self::SpaceHandle];

    pub(super) async fn set_avatar(
        self,
        fixture: &AvatarFixture,
        avatar: Option<(Vec<u8>, String)>,
    ) -> Result<()> {
        match self {
            Self::RoomSettings => fixture.room_handle.settings().set_avatar(avatar).await,
            Self::SpaceHandle => fixture.space_handle.set_avatar(avatar).await,
        }
    }
}

pub(super) struct AvatarFixture {
    pub(super) server: MatrixMockServer,
    room_handle: RoomHandle,
    space_handle: SpaceHandle,
}

impl AvatarFixture {
    pub(super) async fn joined_space() -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!avatar:example.org");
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
                    .membership(MembershipState::Join),
            );
        server.sync_room(&client, room).await;
        let room = client
            .get_room(room_id)
            .expect("mock sync should create the joined space");

        Self {
            server,
            room_handle: RoomHandle::from_matrix_room("client-a", room.clone()),
            space_handle: SpaceHandle::from_matrix_room("client-a", room),
        }
    }

    pub(super) async fn mock_media_config_ok(&self, max_upload_size: u64) {
        Mock::given(method("GET"))
            .and(path(MEDIA_CONFIG_PATH))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "m.upload.size": max_upload_size })),
            )
            .expect(1)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn mock_media_config_error(&self, kind: &str, message: &str) {
        Mock::given(method("GET"))
            .and(path(MEDIA_CONFIG_PATH))
            .respond_with(matrix_error(kind, message))
            .expect(1)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn mock_upload_ok(&self) {
        Mock::given(method("POST"))
            .and(path(MEDIA_UPLOAD_PATH))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "content_uri": AVATAR_MXC_URI })),
            )
            .expect(1)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn mock_upload_error(&self, kind: &str, message: &str) {
        Mock::given(method("POST"))
            .and(path(MEDIA_UPLOAD_PATH))
            .respond_with(matrix_error(kind, message))
            .expect(1)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn mock_avatar_state_ok(&self) {
        Mock::given(method("PUT"))
            .and(path(AVATAR_STATE_PATH))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$avatar-state" })),
            )
            .expect(1)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn mock_avatar_state_error(&self, kind: &str, message: &str) {
        Mock::given(method("PUT"))
            .and(path(AVATAR_STATE_PATH))
            .respond_with(matrix_error(kind, message))
            .expect(1)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn avatar_requests(&self) -> Vec<Request> {
        self.server
            .received_requests()
            .await
            .expect("mock server records requests")
            .into_iter()
            .filter(|request| {
                matches!(
                    request.url.path(),
                    MEDIA_CONFIG_PATH | MEDIA_UPLOAD_PATH | AVATAR_STATE_PATH
                )
            })
            .collect()
    }
}

fn matrix_error(kind: &str, message: &str) -> ResponseTemplate {
    ResponseTemplate::new(403).set_body_json(json!({
        "errcode": kind,
        "error": message,
    }))
}
