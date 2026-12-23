use std::{sync::Arc, time::Duration};

use matrix_sdk::{
    Client, Room,
    ruma::{event_id, room_id},
    test_utils::mocks::{
        MatrixMockServer, RoomContextResponseTemplate, RoomMessagesResponseTemplate,
    },
};
use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};
use matrix_sdk_ui::timeline::TimelineFocus;

use super::super::{TimelineManager, TimelineOpen};
use crate::{
    event_bus::{AppEvent, EventBus},
    search::SearchIndexService,
};

const CLIENT_ID: &str = "handover-client";
const ROOM_ID: &str = "!handover:example.org";

struct Fixture {
    server: MatrixMockServer,
    client: Client,
    room: Room,
    manager: TimelineManager,
}

impl Fixture {
    async fn new() -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        client.send_queue().set_enabled(false).await;
        server.mock_room_state_encryption().plain().mount().await;
        server.mock_get_members().ok(vec![]).mount().await;
        let room = server
            .sync_joined_room(&client, room_id!("!handover:example.org"))
            .await;
        let factory = EventFactory::new().room(room.room_id());
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room.room_id())
                    .set_timeline_prev_batch("before-live")
                    .add_timeline_event(
                        factory
                            .text_msg("newer")
                            .sender(User::Bob)
                            .event_id(event_id!("$newer")),
                    ),
            )
            .await;
        server
            .mock_room_event_context()
            .room(room.room_id())
            .match_event_id()
            .ok(RoomContextResponseTemplate::new(
                factory
                    .text_msg("saved")
                    .sender(User::Bob)
                    .event_id(event_id!("$saved"))
                    .into_event(),
            )
            .events_after(vec![
                factory
                    .text_msg("newer")
                    .sender(User::Bob)
                    .event_id(event_id!("$newer"))
                    .into_event(),
            ]))
            .mount()
            .await;
        let manager = TimelineManager::new(
            Arc::new(EventBus::new()),
            Arc::new(
                SearchIndexService::open(
                    std::env::temp_dir()
                        .join(format!("tungstn-handover-{}.sqlite3", uuid::Uuid::new_v4())),
                )
                .expect("search index opens"),
            ),
        );
        Self {
            server,
            client,
            room,
            manager,
        }
    }

    async fn focus(&self) -> TimelineOpen {
        self.manager
            .open_timeline_around_event(
                CLIENT_ID,
                self.room.clone(),
                self.client.user_id().expect("own user").to_string(),
                "$saved",
                20,
            )
            .await
            .expect("focused timeline opens")
    }

    async fn resume(&self) -> crate::error::Result<TimelineOpen> {
        self.manager
            .open_timeline_with_focus(
                self.manager.reserve_timeline(CLIENT_ID, ROOM_ID),
                self.room.clone(),
                self.client.user_id().expect("own user").to_string(),
                TimelineFocus::Live {
                    hide_threaded_events: true,
                },
                Some("$saved"),
                false,
            )
            .await
    }
}

#[tokio::test]
async fn live_handover_loads_a_contiguous_window_and_delivers_new_messages() {
    let fixture = Fixture::new().await;
    let focused = fixture.focus().await;
    let factory = EventFactory::new().room(fixture.room.room_id());
    fixture
        .server
        .mock_room_messages()
        .match_from("before-live")
        .ok(RoomMessagesResponseTemplate::default().events(vec![
            factory
                .text_msg("saved")
                .sender(User::Bob)
                .event_id(event_id!("$saved"))
                .into_raw_timeline(),
        ]))
        .mount()
        .await;
    let live = fixture.resume().await.expect("live handover succeeds");
    assert!(live.generation > focused.generation);
    assert_eq!(
        live.initial_events
            .iter()
            .filter_map(|event| event.remote_event_id.as_deref())
            .collect::<Vec<_>>(),
        ["$saved", "$newer"]
    );
    // Cleanup of the retired subscription cannot remove the replacement.
    focused.subscription.shutdown().await;
    assert_eq!(
        fixture
            .manager
            .active_session(CLIENT_ID, ROOM_ID)
            .expect("live session remains")
            .generation
            .value(),
        live.generation
    );
    let mut updates = fixture.manager.events.subscribe();
    for id in [event_id!("$incoming1"), event_id!("$incoming2")] {
        fixture
            .server
            .sync_room(
                &fixture.client,
                JoinedRoomBuilder::new(fixture.room.room_id()).add_timeline_event(
                    factory.text_msg("incoming").sender(User::Bob).event_id(id),
                ),
            )
            .await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let AppEvent::TimelineUpdate {
                    generation, diffs, ..
                } = updates.recv().await.expect("timeline update")
                {
                    assert_eq!(generation, live.generation);
                    let encoded = serde_json::to_string(&diffs).expect("diffs serialize");
                    if encoded.contains(id.as_str()) {
                        break;
                    }
                }
            }
        })
        .await
        .expect("incoming event delivered on the live subscription");
    }
    let session = fixture
        .manager
        .active_session(CLIENT_ID, ROOM_ID)
        .expect("live session");
    let items = session.timeline.items().await;
    let ids = items
        .iter()
        .filter_map(|item| {
            item.as_event()
                .and_then(|event| event.event_id())
                .map(ToString::to_string)
        })
        .collect::<Vec<_>>();
    assert_eq!(ids, ["$saved", "$newer", "$incoming1", "$incoming2"]);
    live.subscription.shutdown().await;
    fixture
        .manager
        .shutdown_indexing()
        .await
        .expect("index worker stops");
}

#[tokio::test]
async fn live_handover_reveals_a_cached_anchor_outside_the_subscriber_window() {
    let fixture = Fixture::new().await;
    let factory = EventFactory::new().room(fixture.room.room_id());
    let mut update = JoinedRoomBuilder::new(fixture.room.room_id()).add_timeline_event(
        factory
            .text_msg("saved")
            .sender(User::Bob)
            .event_id(event_id!("$saved")),
    );
    for index in 0..50 {
        update = update.add_timeline_event(
            factory
                .text_msg(format!("cached {index}"))
                .sender(User::Bob)
                .event_id(
                    matrix_sdk::ruma::OwnedEventId::try_from(format!("$cached{index}"))
                        .expect("event ID"),
                ),
        );
    }
    fixture.server.sync_room(&fixture.client, update).await;
    fixture
        .server
        .mock_room_messages()
        .match_from("before-live")
        .ok(RoomMessagesResponseTemplate::default())
        .mount()
        .await;
    let focused = fixture.focus().await;

    // The SDK caches the anchor, but a new live subscriber initially exposes
    // only its recent tail. Preparation must reveal the older cached rows too.
    let live = fixture.resume().await.expect("cached anchor is revealed");
    assert!(live.generation > focused.generation);
    let ids = live
        .initial_events
        .iter()
        .filter_map(|event| event.remote_event_id.as_deref())
        .collect::<Vec<_>>();
    assert!(ids.contains(&"$saved"));
    assert!(ids.contains(&"$cached49"));
    focused.subscription.shutdown().await;
    live.subscription.shutdown().await;
    fixture
        .manager
        .shutdown_indexing()
        .await
        .expect("index worker stops");
}

#[tokio::test]
async fn failed_live_preparation_retains_the_installed_history_subscription() {
    let fixture = Fixture::new().await;
    let focused = fixture.focus().await;
    fixture
        .server
        .mock_room_messages()
        .match_from("before-live")
        .ok(RoomMessagesResponseTemplate::default())
        .mount()
        .await;
    assert!(fixture.resume().await.is_err());
    assert_eq!(
        fixture
            .manager
            .active_session(CLIENT_ID, ROOM_ID)
            .expect("history retained")
            .generation
            .value(),
        focused.generation
    );
    focused.subscription.shutdown().await;
    fixture
        .manager
        .shutdown_indexing()
        .await
        .expect("index worker stops");
}

#[tokio::test]
async fn focused_context_not_found_remains_distinct_from_a_temporary_open_failure() {
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };
    let fixture = Fixture::new().await;
    Mock::given(method("GET"))
        .and(path_regex("/context/.*deleted"))
        .respond_with(ResponseTemplate::new(404).set_body_json(serde_json::json!({
            "errcode": "M_NOT_FOUND", "error": "Not found",
        })))
        .mount(fixture.server.server())
        .await;
    let result = fixture
        .manager
        .open_timeline_around_event(
            CLIENT_ID,
            fixture.room.clone(),
            fixture.client.user_id().expect("own user").to_string(),
            "$deleted",
            20,
        )
        .await;
    assert!(
        matches!(result, Err(crate::error::CoreError::MatrixApi { kind, code, .. })
        if kind == "M_NOT_FOUND" && code.as_deref() == Some("404"))
    );
    fixture
        .manager
        .shutdown_indexing()
        .await
        .expect("index worker stops");
}
