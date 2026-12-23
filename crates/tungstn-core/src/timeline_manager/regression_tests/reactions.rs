use std::{sync::Arc, time::Duration};

use matrix_sdk::{
    ruma::{EventId, event_id, room_id},
    test_utils::mocks::{MatrixMockServer, RoomContextResponseTemplate},
};
use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};
use matrix_sdk_ui::timeline::{
    EventSendState, ReactionInfo, Timeline, TimelineBuilder, TimelineEventFocusThreadMode,
    TimelineFocus,
};
use tokio::time::timeout;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use crate::{event_bus::EventBus, search::SearchIndexService};

use super::super::{
    TimelineManager, generation_registry::TimelineKey, session::TimelineSession,
    timeline_item_id_scope,
};

const CLIENT_ID: &str = "reaction-client";
const KEY: &str = "👍";

fn target_id() -> &'static EventId {
    event_id!("$reaction-target")
}

struct Fixture {
    server: MatrixMockServer,
    manager: TimelineManager,
    timeline: Arc<Timeline>,
}

impl Fixture {
    async fn new(focused: bool, own_reaction: bool) -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        client.send_queue().set_enabled(false).await;
        let room_id = room_id!("!reactions:example.org");
        let room = server.sync_joined_room(&client, room_id).await;
        server.mock_room_state_encryption().plain().mount().await;
        let factory = EventFactory::new().room(room_id);
        let message = factory
            .text_msg("target")
            .sender(User::Bob)
            .event_id(target_id());
        let reaction = factory
            .reaction(target_id(), KEY)
            .sender(client.user_id().expect("own user"))
            .event_id(event_id!("$own-reaction"));

        let builder = TimelineBuilder::new(&room);
        let builder = if focused {
            let mut context = RoomContextResponseTemplate::new(message.into_event());
            if own_reaction {
                context = context.events_after(vec![reaction.into_event()]);
            }
            server
                .mock_room_event_context()
                .room(room_id)
                .match_event_id()
                .ok(context)
                .mock_once()
                .mount()
                .await;
            builder.with_focus(TimelineFocus::Event {
                target: target_id().to_owned(),
                num_context_events: 20,
                thread_mode: TimelineEventFocusThreadMode::Automatic {
                    hide_threaded_events: true,
                },
            })
        } else {
            let mut joined = JoinedRoomBuilder::new(room_id).add_timeline_event(message);
            if own_reaction {
                joined = joined.add_timeline_event(reaction);
            }
            server.sync_room(&client, joined).await;
            builder
        };
        let timeline = Arc::new(builder.build().await.expect("timeline builds"));
        let manager = TimelineManager::new(
            Arc::new(EventBus::new()),
            Arc::new(
                SearchIndexService::open(
                    std::env::temp_dir()
                        .join(format!("tungstn-reaction-{}.sqlite3", uuid::Uuid::new_v4())),
                )
                .expect("search index opens"),
            ),
        );
        let reservation = manager
            .sessions
            .reserve(TimelineKey::new(CLIENT_ID, room_id.as_str()));
        let generation = reservation.generation();
        let scope = timeline_item_id_scope(CLIENT_ID, room_id.as_str(), generation.value());
        let session = TimelineSession::prepared(timeline.clone(), room, generation, scope);
        assert!(
            reservation
                .claim()
                .expect("session claims")
                .install(session)
                .is_ok()
        );
        let fixture = Self {
            server,
            manager,
            timeline,
        };
        fixture
            .wait_for_reaction(|info| info.is_some() == own_reaction)
            .await;
        fixture
    }

    async fn toggle(&self) -> crate::Result<()> {
        self.manager
            .toggle_reaction(
                CLIENT_ID,
                self.timeline.room().room_id().as_str(),
                target_id().as_str(),
                KEY,
            )
            .await
    }

    async fn wait_for_reaction(&self, predicate: impl Fn(Option<&ReactionInfo>) -> bool) {
        let result = timeout(Duration::from_secs(5), async {
            loop {
                let items = self.timeline.items().await;
                if let Some(event) = items
                    .iter()
                    .filter_map(|item| item.as_event())
                    .find(|event| event.event_id() == Some(target_id()))
                {
                    let info = event
                        .reactions()
                        .get(KEY)
                        .and_then(|senders| senders.get(self.timeline.room().own_user_id()));
                    if predicate(info) {
                        return;
                    }
                }
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(
            result.is_ok(),
            "reaction state timed out: {:?}",
            self.timeline.items().await
        );
    }

    async fn forbid_direct_sends(&self) {
        self.server
            .mock_room_send()
            .ok(event_id!("$unexpected"))
            .expect(0)
            .mount()
            .await;
    }

    async fn expect_removal(&self) {
        Mock::given(method("PUT"))
            .and(path_regex(r"/redact/\$own-reaction/"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"event_id": "$redaction"})),
            )
            .expect(1)
            .mount(self.server.server())
            .await;
    }
}

#[tokio::test]
async fn native_reactions_remove_remote_events_in_live_and_focused_timelines() {
    for focused in [false, true] {
        let fixture = Fixture::new(focused, true).await;
        fixture.forbid_direct_sends().await;
        fixture.expect_removal().await;
        fixture.toggle().await.expect("native removal succeeds");
        fixture.wait_for_reaction(|info| info.is_none()).await;
    }
}

#[tokio::test]
async fn native_reactions_cancel_pending_sends_without_sending_duplicates() {
    let fixture = Fixture::new(false, false).await;
    fixture.forbid_direct_sends().await;
    fixture.toggle().await.expect("reaction queues");
    fixture
        .wait_for_reaction(|info| {
            info.is_some_and(|info| {
                matches!(info.send_state, Some(EventSendState::NotSentYet { .. }))
            })
        })
        .await;
    fixture.toggle().await.expect("pending reaction cancels");
    fixture.wait_for_reaction(|info| info.is_none()).await;
    let (echoes, _) = fixture
        .timeline
        .room()
        .send_queue()
        .subscribe()
        .await
        .expect("send queue");
    assert!(
        echoes.is_empty(),
        "cancelled reactions leave no queued send"
    );
}

#[tokio::test]
async fn native_reactions_add_reconcile_and_remove_remote_echoes() {
    let fixture = Fixture::new(false, false).await;
    fixture
        .server
        .mock_room_send()
        .ok(event_id!("$own-reaction"))
        .mock_once()
        .mount()
        .await;
    fixture
        .timeline
        .room()
        .client()
        .send_queue()
        .set_enabled(true)
        .await;
    fixture.toggle().await.expect("reaction queues");
    fixture
        .wait_for_reaction(|info| {
            info.is_some_and(|info| {
                info.send_state.is_none()
                    || matches!(info.send_state, Some(EventSendState::Sent { .. }))
            })
        })
        .await;

    let room = fixture.timeline.room();
    fixture
        .server
        .sync_room(
            &room.client(),
            JoinedRoomBuilder::new(room.room_id()).add_timeline_event(
                EventFactory::new()
                    .reaction(target_id(), KEY)
                    .sender(room.own_user_id())
                    .event_id(event_id!("$own-reaction")),
            ),
        )
        .await;
    fixture
        .wait_for_reaction(|info| info.is_some_and(|info| info.send_state.is_none()))
        .await;
    fixture.expect_removal().await;
    fixture.toggle().await.expect("synced reaction removes");
    fixture.wait_for_reaction(|info| info.is_none()).await;
}

#[tokio::test]
async fn failed_native_removal_preserves_reaction_and_retries_without_direct_fallback() {
    let fixture = Fixture::new(false, true).await;
    fixture.forbid_direct_sends().await;
    let failure = fixture
        .server
        .mock_room_redact()
        .error500()
        .mock_once()
        .mount_as_scoped()
        .await;
    assert!(
        fixture.toggle().await.is_err(),
        "SDK errors reach the caller"
    );
    fixture
        .wait_for_reaction(|info| info.is_some_and(|info| info.send_state.is_none()))
        .await;
    drop(failure);
    fixture.expect_removal().await;
    fixture.toggle().await.expect("removal retries");
    fixture.wait_for_reaction(|info| info.is_none()).await;
}

#[tokio::test]
async fn failed_native_reaction_send_retries_the_same_queue_entry() {
    let fixture = Fixture::new(false, false).await;
    let failure = fixture
        .server
        .mock_room_send()
        .error_too_large()
        .mock_once()
        .mount_as_scoped()
        .await;
    fixture
        .timeline
        .room()
        .client()
        .send_queue()
        .set_enabled(true)
        .await;
    fixture
        .toggle()
        .await
        .expect("reaction queues before HTTP failure");
    fixture
        .wait_for_reaction(|info| {
            info.is_some_and(|info| {
                matches!(info.send_state, Some(EventSendState::SendingFailed { .. }))
            })
        })
        .await;
    let queue = fixture.timeline.room().send_queue();
    let (echoes, _) = queue.subscribe().await.expect("send queue");
    assert_eq!(echoes.len(), 1);
    drop(failure);
    fixture
        .server
        .mock_room_send()
        .ok(event_id!("$own-reaction"))
        .mock_once()
        .mount()
        .await;
    fixture
        .manager
        .retry_local_message(
            CLIENT_ID,
            fixture.timeline.room().room_id().as_str(),
            echoes[0].transaction_id.as_str(),
        )
        .await
        .expect("reaction send retries");
    fixture
        .wait_for_reaction(|info| {
            info.is_some_and(|info| {
                info.send_state.is_none()
                    || matches!(info.send_state, Some(EventSendState::Sent { .. }))
            })
        })
        .await;
    fixture.expect_removal().await;
    fixture.toggle().await.expect("retried reaction removes");
    fixture.wait_for_reaction(|info| info.is_none()).await;
}

#[tokio::test]
async fn missing_reaction_target_does_not_fall_back_to_a_direct_send() {
    let fixture = Fixture::new(false, false).await;
    fixture.forbid_direct_sends().await;
    assert!(
        fixture
            .manager
            .toggle_reaction(
                CLIENT_ID,
                fixture.timeline.room().room_id().as_str(),
                "$missing",
                KEY
            )
            .await
            .is_err()
    );
}
