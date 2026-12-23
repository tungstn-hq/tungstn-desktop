use std::collections::BTreeMap;

use matrix_sdk::{
    ruma::{
        RoomVersionId,
        events::{AnySyncStateEvent, room::member::MembershipState},
        int, room_id,
        serde::Raw,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::{Value, json};
use tungstn_core::room::RoomHandle;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{header, method, path_regex},
};

pub(super) const LEGACY_PACK_EVENT_TYPE: &str = "im.ponies.room_emotes";
pub(super) const STABLE_PACK_EVENT_TYPE: &str = "m.image_pack";
pub(super) const ROOM_STATE_PATH: &str = r"^/_matrix/client/v3/rooms/.*/state$";
const ROOM_STATE_WRITE_PATH: &str =
    r"^/_matrix/client/v3/rooms/.*/state/(m\.image_pack|im\.ponies\.room_emotes)/.*$";

pub(super) struct EmoticonPackFixture {
    pub(super) server: MatrixMockServer,
    pub(super) handle: RoomHandle,
    own_user_id: String,
}

impl EmoticonPackFixture {
    pub(super) async fn joined() -> Self {
        Self::joined_with_local_state(Vec::new()).await
    }

    pub(super) async fn joined_with_local_state(local_state: Vec<(String, String, Value)>) -> Self {
        Self::joined_configured(local_state, None).await
    }

    pub(super) async fn joined_with_repair_authority() -> Self {
        Self::joined_configured(Vec::new(), Some(true)).await
    }

    pub(super) async fn joined_without_repair_authority() -> Self {
        Self::joined_configured(Vec::new(), Some(false)).await
    }

    async fn joined_configured(
        local_state: Vec<(String, String, Value)>,
        repair_authority: Option<bool>,
    ) -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!emoticon-packs:example.org");
        let own_user_id = client
            .user_id()
            .expect("mock client should have a user ID")
            .to_owned();
        let events = EventFactory::new().room(room_id).sender(&own_user_id);
        let mut room = JoinedRoomBuilder::new(room_id)
            .add_state_event(events.create(&own_user_id, RoomVersionId::V1))
            .add_state_event(
                events
                    .member(&own_user_id)
                    .membership(MembershipState::Join),
            );

        if let Some(can_repair) = repair_authority {
            let power_level = if can_repair { int!(100) } else { int!(0) };
            let mut power_levels =
                matrix_sdk::ruma::events::room::power_levels::RoomPowerLevelsEventContent::new(
                    &matrix_sdk::ruma::room_version_rules::AuthorizationRules::V1,
                );
            power_levels.users = BTreeMap::from([(own_user_id.clone(), power_level)]);
            room = room.add_state_event(events.event(power_levels).state_key(""));
        }

        for (index, (event_type, state_key, content)) in local_state.into_iter().enumerate() {
            let event: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
                "content": content,
                "event_id": format!("$local-state-{index}:example.org"),
                "origin_server_ts": index + 2,
                "sender": own_user_id.as_str(),
                "state_key": state_key,
                "type": event_type,
            }))
            .expect("valid raw local state event");
            room = room.add_state_event(event);
        }

        if repair_authority.is_some() {
            server
                .mock_get_members()
                .ok(vec![
                    events
                        .member(&own_user_id)
                        .membership(MembershipState::Join)
                        .into_raw(),
                ])
                .mount()
                .await;
        }
        server.sync_room(&client, room).await;
        let room = client
            .get_room(room_id)
            .expect("mock sync should create the joined room");

        Self {
            server,
            handle: RoomHandle::from_matrix_room("client-a", room),
            own_user_id: own_user_id.to_string(),
        }
    }

    pub(super) fn state_event(&self, event_type: &str, state_key: &str, content: Value) -> Value {
        json!({
            "content": content,
            "event_id": format!("${state_key}:example.org"),
            "origin_server_ts": 1,
            "sender": self.own_user_id,
            "state_key": state_key,
            "type": event_type,
        })
    }

    pub(super) fn own_user_id(&self) -> &str {
        &self.own_user_id
    }

    pub(super) async fn mock_room_state(&self, events: Vec<Value>, expected_requests: u64) {
        Mock::given(method("GET"))
            .and(path_regex(ROOM_STATE_PATH))
            .respond_with(ResponseTemplate::new(200).set_body_json(events))
            .expect(expected_requests)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn mock_state_writes(&self, expected_requests: u64) {
        Mock::given(method("PUT"))
            .and(path_regex(ROOM_STATE_WRITE_PATH))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$pack-state" })),
            )
            .expect(expected_requests)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn mock_media_uploads(&self, expected_requests: u64) {
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v1/media/config$"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "m.upload.size": 1_000_000 })),
            )
            .mount(&self.server)
            .await;
        Mock::given(method("POST"))
            .and(header("content-type", "image/png"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "content_uri": "mxc://example.org/pack-avatar" })),
            )
            .expect(expected_requests)
            .mount(&self.server)
            .await;
    }

    pub(super) async fn state_writes(&self) -> Vec<(String, Value)> {
        self.server
            .received_requests()
            .await
            .expect("mock server records requests")
            .into_iter()
            .filter(|request| request.method.as_str() == "PUT")
            .filter_map(|request| {
                let marker = "/state/";
                let path = request.url.path();
                path.find(marker).map(|index| {
                    (
                        path[index + marker.len()..].to_string(),
                        request
                            .body_json()
                            .expect("room state request body is JSON"),
                    )
                })
            })
            .collect()
    }

    pub(super) async fn upload_request_count(&self) -> usize {
        self.server
            .received_requests()
            .await
            .expect("mock server records requests")
            .iter()
            .filter(|request| {
                request
                    .headers
                    .get("content-type")
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| value.starts_with("image/"))
            })
            .count()
    }

    pub(super) async fn media_uploads(&self) -> Vec<(String, Vec<u8>)> {
        self.server
            .received_requests()
            .await
            .expect("mock server records requests")
            .into_iter()
            .filter(|request| {
                request.method.as_str() == "POST"
                    && request
                        .headers
                        .get("content-type")
                        .and_then(|value| value.to_str().ok())
                        .is_some_and(|value| value.starts_with("image/"))
            })
            .map(|request| {
                let content_type = request
                    .headers
                    .get("content-type")
                    .expect("media upload should carry a content type")
                    .to_str()
                    .expect("media upload content type should be text")
                    .to_string();
                (content_type, request.body)
            })
            .collect()
    }
}
