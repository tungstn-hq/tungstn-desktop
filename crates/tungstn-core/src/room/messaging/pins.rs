use std::collections::HashSet;
use std::sync::LazyLock;

use matrix_sdk::{
    Room, RoomState,
    config::RequestConfig,
    deserialized_responses::RawAnySyncOrStrippedState,
    ruma::{
        EventId,
        api::{
            client::state::{
                get_state_event_for_key::v3 as get_state, send_state_event::v3 as send_state,
            },
            error::ErrorKind,
        },
        events::StateEventType,
        serde::Raw,
    },
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, value::RawValue};

use super::Timeline;
use crate::error::{CoreError, Result};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PinsMissCacheKey {
    client_id: String,
    homeserver: String,
    room_id: String,
}

static PINS_MISS_CACHE: LazyLock<Mutex<HashSet<PinsMissCacheKey>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

#[derive(Default, Deserialize, Serialize)]
struct PinContent {
    pinned: Vec<String>,
    #[serde(flatten)]
    other: Map<String, Value>,
}

enum FetchedPins {
    Found(PinContent),
    NotFound,
}

impl PinContent {
    fn from_event(raw: &RawValue) -> Result<Self> {
        let event: Value = serde_json::from_str(raw.get())?;
        // Servers predating the format parameter can return content alone.
        if event.get("state_key").is_none() && event.get("pinned").is_some() {
            return Ok(serde_json::from_value(event)?);
        }
        if event["type"] != "m.room.pinned_events" || event["state_key"] != "" {
            return Err(CoreError::msg("Unexpected pinned state event"));
        }
        if event
            .pointer("/unsigned/redacted_because")
            .is_some_and(Value::is_object)
        {
            return Ok(Self::default());
        }
        Ok(serde_json::from_value(event["content"].clone())?)
    }

    async fn fetch_outcome(room: &Room) -> Result<FetchedPins> {
        let mut request = get_state::Request::new(
            room.room_id().to_owned(),
            StateEventType::RoomPinnedEvents,
            String::new(),
        );
        request.format = get_state::StateEventFormat::Event;
        match room.client().send(request).await {
            Ok(response) => Ok(FetchedPins::Found(Self::from_event(
                &response.event_or_content,
            )?)),
            Err(error)
                if error.as_client_api_error().is_some_and(|e| {
                    e.status_code.as_u16() == 404
                        && matches!(e.error_kind(), Some(ErrorKind::NotFound))
                }) =>
            {
                Ok(FetchedPins::NotFound)
            }
            Err(error) => Err(error.into()),
        }
    }

    async fn fetch(room: &Room) -> Result<Self> {
        match Self::fetch_outcome(room).await? {
            FetchedPins::Found(content) => Ok(content),
            FetchedPins::NotFound => Ok(Self::default()),
        }
    }
}

impl Timeline {
    pub(crate) fn clear_pins_miss_cache(client_id: &str, homeserver: &str, room_id: &str) {
        PINS_MISS_CACHE.lock().retain(|key| {
            !(key.client_id == client_id && key.homeserver == homeserver && key.room_id == room_id)
        });
    }

    pub(crate) fn clear_pins_miss_cache_for_client(client_id: &str, homeserver: &str) {
        PINS_MISS_CACHE
            .lock()
            .retain(|key| !(key.client_id == client_id && key.homeserver == homeserver));
    }

    fn pins_miss_cache_key(&self) -> PinsMissCacheKey {
        PinsMissCacheKey {
            client_id: self.client_id.clone(),
            homeserver: self.room.client().homeserver().to_string(),
            room_id: self.room.room_id().to_string(),
        }
    }

    /// Membership and display order come from the empty-key state event, including
    /// entries whose timeline event is unavailable to this reader.
    pub async fn list_room_pins(&self) -> Result<Vec<String>> {
        self.list_room_pins_with_sync_status(false).await
    }

    /// Read pinned event IDs from local state, skipping the remote 404 fallback
    /// once the room list is loaded and this room's state has already been at
    /// least partially synced (never skipping when local state is stripped or
    /// unsynced).
    pub async fn list_room_pins_with_sync_status(
        &self,
        room_list_loaded: bool,
    ) -> Result<Vec<String>> {
        if self.room.state() != RoomState::Joined {
            return Err(CoreError::RoomNotFound(self.room_id()));
        }
        match self
            .room
            .get_state_event(StateEventType::RoomPinnedEvents, "")
            .await?
        {
            Some(RawAnySyncOrStrippedState::Sync(event)) => {
                let state = PinContent::from_event(event.json())?;
                Ok(state.pinned)
            }
            Some(RawAnySyncOrStrippedState::Stripped(_)) => {
                // Never skip remote fallback when local state is only stripped.
                let state = PinContent::fetch(&self.room).await?;
                Ok(state.pinned)
            }
            None => {
                let cache_key = self.pins_miss_cache_key();
                if PINS_MISS_CACHE.lock().contains(&cache_key) {
                    return Ok(Vec::new());
                }
                if room_list_loaded && self.room.is_state_partially_or_fully_synced() {
                    return Ok(Vec::new());
                }
                match PinContent::fetch_outcome(&self.room).await? {
                    FetchedPins::Found(state) => Ok(state.pinned),
                    FetchedPins::NotFound => {
                        PINS_MISS_CACHE.lock().insert(cache_key);
                        Ok(Vec::new())
                    }
                }
            }
        }
    }

    /// The timeline manager holds the room lock through this read and replacement.
    pub(crate) async fn set_room_pin(
        &self,
        event_id: &EventId,
        pinned: bool,
    ) -> Result<Vec<String>> {
        if self.room.state() != RoomState::Joined {
            return Err(CoreError::RoomNotFound(self.room_id()));
        }
        if !self
            .room
            .power_levels_or_default()
            .await
            .user_can_send_state(self.room.own_user_id(), StateEventType::RoomPinnedEvents)
        {
            return Err(CoreError::msg(
                "Permission to change pinned messages is required",
            ));
        }
        let mut state = PinContent::fetch(&self.room).await?;
        if state.pinned.iter().any(|id| id == event_id.as_str()) == pinned {
            return Ok(state.pinned);
        }
        if pinned {
            state.pinned.push(event_id.to_string());
        } else {
            state.pinned.retain(|id| id != event_id.as_str());
        }
        let request = send_state::Request::new_raw(
            self.room.room_id().to_owned(),
            StateEventType::RoomPinnedEvents,
            String::new(),
            Raw::new(&state)?.cast_unchecked(),
        );
        // A retry must repeat the GET as a peer may have changed the list since this attempt.
        self.room
            .client()
            .send(request)
            .with_request_config(RequestConfig::new().disable_retry())
            .await?;
        let homeserver = self.room.client().homeserver().to_string();
        Self::clear_pins_miss_cache(&self.client_id, &homeserver, self.room.room_id().as_str());
        Ok(state.pinned)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use matrix_sdk::{
        deserialized_responses::RawAnySyncOrStrippedState,
        ruma::{
            OwnedRoomId, RoomVersionId,
            events::{AnyStrippedStateEvent, AnySyncStateEvent, StateEventType},
            event_id,
            serde::Raw,
        },
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::{InvitedRoomBuilder, JoinedRoomBuilder, event_factory::EventFactory};
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use super::Timeline;

    const PIN_STATE_PATH: &str =
        r"^/_matrix/client/(?:v3|r0)/rooms/[^/]*/state/m\.room\.pinned_events/?$";

    static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(1);

    fn unique_ids(prefix: &str) -> (String, OwnedRoomId) {
        let id = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
        (
            format!("client-{prefix}-{id}"),
            OwnedRoomId::try_from(format!("!{prefix}-{id}:example.org")).expect("valid room id"),
        )
    }

    #[tokio::test]
    async fn miss_cache_caches_not_found_does_not_poison_on_errors_and_clears_on_mutation_or_teardown()
     {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client.user_id().expect("user id").to_owned();
        let (client_id, room_id) = unique_ids("pins-miss-cache");
        let events = EventFactory::new().room(&room_id).sender(&own_user_id);
        let power_levels: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
            "type": "m.room.power_levels",
            "state_key": "",
            "event_id": "$pl-pins",
            "sender": own_user_id,
            "origin_server_ts": 1,
            "content": { "state_default": 100, "events": { "m.room.pinned_events": 0 } }
        }))
        .expect("power levels");
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(&room_id)
                    .add_state_event(events.create(&own_user_id, RoomVersionId::V11))
                    .add_state_event(power_levels),
            )
            .await;
        let timeline = Timeline::from_matrix_room(client_id.clone(), room.clone());

        // 1. Transient HTTP 500 surfaces an error and must NOT poison the miss cache.
        {
            let _transient = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(500).set_body_json(json!({
                    "errcode": "M_UNKNOWN",
                    "error": "Internal error"
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            assert!(timeline.list_room_pins().await.is_err());
        }

        // 2. HTTP 404 M_NOT_FOUND populates miss cache so the second call makes zero HTTP calls.
        {
            let _not_found = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                    "errcode": "M_NOT_FOUND",
                    "error": "Not found"
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            assert!(
                timeline
                    .list_room_pins()
                    .await
                    .expect("first 404 returns empty")
                    .is_empty()
            );
            assert!(
                timeline
                    .list_room_pins()
                    .await
                    .expect("second call hits miss cache")
                    .is_empty()
            );
        }

        // 3. Clearing via set_room_pin invalidates the miss cache so subsequent reads query server.
        {
            let _get = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                    "errcode": "M_NOT_FOUND",
                    "error": "Not found"
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            let _put = Mock::given(method("PUT"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "event_id": "$pin-write"
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            let updated = timeline
                .set_room_pin(event_id!("$pinned-1"), true)
                .await
                .expect("pin mutation succeeds");
            assert_eq!(updated, vec!["$pinned-1"]);
        }

        // After set_room_pin cleared the miss cache, a read hits the server again.
        {
            let _after_mutation = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "type": "m.room.pinned_events",
                    "state_key": "",
                    "content": { "pinned": ["$pinned-1"] }
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            assert_eq!(
                timeline
                    .list_room_pins()
                    .await
                    .expect("post-mutation read fetches server"),
                vec!["$pinned-1"]
            );
        }

        // 4. Populate miss cache again, then clear via client teardown helper.
        {
            let _not_found = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                    "errcode": "M_NOT_FOUND",
                    "error": "Not found"
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            assert!(timeline.list_room_pins().await.expect("404").is_empty());
        }
        let homeserver = room.client().homeserver().to_string();
        Timeline::clear_pins_miss_cache_for_client(&client_id, &homeserver);
        {
            let _refetched = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "type": "m.room.pinned_events",
                    "state_key": "",
                    "content": { "pinned": ["$after-clear"] }
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            assert_eq!(
                timeline
                    .list_room_pins()
                    .await
                    .expect("post-teardown read fetches server"),
                vec!["$after-clear"]
            );
        }
    }

    #[tokio::test]
    async fn synced_room_skips_404_when_room_list_loaded_but_unsynced_and_stripped_rooms_still_fetch()
     {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client.user_id().expect("user id").to_owned();

        // Case A: Synced joined room with `room_list_loaded = true` skips remote 404 fallback.
        let (client_id, synced_room_id) = unique_ids("pins-synced");
        let synced_room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(&synced_room_id).add_state_event(
                    EventFactory::new()
                        .room(&synced_room_id)
                        .sender(&own_user_id)
                        .create(&own_user_id, RoomVersionId::V11),
                ),
            )
            .await;
        assert!(synced_room.is_state_partially_or_fully_synced());
        let synced_timeline = Timeline::from_matrix_room(client_id.clone(), synced_room);
        {
            let _no_fetch = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                    "errcode": "M_NOT_FOUND",
                    "error": "Not found"
                })))
                .expect(0)
                .mount_as_scoped(&server)
                .await;
            assert!(
                synced_timeline
                    .list_room_pins_with_sync_status(true)
                    .await
                    .expect("loaded + synced room skips 404 fallback")
                    .is_empty()
            );
        }

        // Same room with `room_list_loaded = false` MUST still fall back to remote.
        {
            let _fetch = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "type": "m.room.pinned_events",
                    "state_key": "",
                    "content": { "pinned": ["$from-server"] }
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            assert_eq!(
                synced_timeline
                    .list_room_pins_with_sync_status(false)
                    .await
                    .expect("unloaded room list must still fetch"),
                vec!["$from-server"]
            );
        }

        // Case B: Newly joined room (`SyncInfo::NoState`) MUST still fetch even when `room_list_loaded = true`.
        let (_, unsynced_room_id) = unique_ids("pins-newly-joined");
        let unsynced_room = {
            let _join = Mock::given(method("POST"))
                .and(path_regex(r"^/_matrix/client/(?:v3|r0)/rooms/[^/]*/join$"))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "room_id": unsynced_room_id
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            client
                .join_room_by_id(&unsynced_room_id)
                .await
                .expect("join room by id")
        };
        assert!(
            !unsynced_room.is_state_partially_or_fully_synced(),
            "newly joined room must have NoState before sync"
        );
        let unsynced_timeline = Timeline::from_matrix_room(client_id.clone(), unsynced_room);
        {
            let _fetch_unsynced = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "type": "m.room.pinned_events",
                    "state_key": "",
                    "content": { "pinned": ["$newly-joined-pin"] }
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            assert_eq!(
                unsynced_timeline
                    .list_room_pins_with_sync_status(true)
                    .await
                    .expect("newly joined unsynced room must still fetch"),
                vec!["$newly-joined-pin"]
            );
        }

        // Case C: Accepted invite with local `Stripped(_)` state MUST still fetch even when `room_list_loaded = true`.
        let (_, stripped_room_id) = unique_ids("pins-stripped");
        let stripped_pin_event: Raw<AnyStrippedStateEvent> = serde_json::from_value(json!({
            "type": "m.room.pinned_events",
            "state_key": "",
            "sender": own_user_id,
            "content": { "pinned": ["$stale-stripped"] }
        }))
        .expect("valid stripped pin event");
        let invited_room = server
            .sync_room(
                &client,
                InvitedRoomBuilder::new(&stripped_room_id).add_state_event(stripped_pin_event),
            )
            .await;
        {
            let _join = Mock::given(method("POST"))
                .and(path_regex(r"^/_matrix/client/(?:v3|r0)/rooms/[^/]*/join$"))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "room_id": stripped_room_id
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            invited_room.join().await.expect("accept invite");
        }
        let accepted_room = client.get_room(&stripped_room_id).expect("accepted room");
        assert!(
            matches!(
                accepted_room
                    .get_state_event(StateEventType::RoomPinnedEvents, "")
                    .await
                    .expect("read local state"),
                Some(RawAnySyncOrStrippedState::Stripped(_))
            ),
            "accepted invite before sync retains stripped pinned_events state"
        );
        let stripped_timeline = Timeline::from_matrix_room(client_id, accepted_room);
        {
            let _fetch_stripped = Mock::given(method("GET"))
                .and(path_regex(PIN_STATE_PATH))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "type": "m.room.pinned_events",
                    "state_key": "",
                    "content": { "pinned": ["$fresh-after-invite"] }
                })))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            assert_eq!(
                stripped_timeline
                    .list_room_pins_with_sync_status(true)
                    .await
                    .expect("stripped room must never skip remote fallback"),
                vec!["$fresh-after-invite"]
            );
        }
    }
}
