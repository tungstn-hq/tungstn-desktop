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
        Self::with_key(focused, own_reaction, KEY).await
    }

    async fn with_key(focused: bool, own_reaction: bool, key: &str) -> Self {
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
            .reaction(target_id(), key)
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
            .wait_for_reaction_key(key, |info| info.is_some() == own_reaction)
            .await;
        fixture
    }

    async fn toggle(&self) -> crate::Result<()> {
        self.toggle_key(KEY).await
    }

    async fn toggle_key(&self, key: &str) -> crate::Result<()> {
        self.manager
            .toggle_reaction(
                CLIENT_ID,
                self.timeline.room().room_id().as_str(),
                target_id().as_str(),
                key,
            )
            .await
    }

    async fn wait_for_reaction(&self, predicate: impl Fn(Option<&ReactionInfo>) -> bool) {
        self.wait_for_reaction_key(KEY, predicate).await;
    }

    async fn wait_for_reaction_key(
        &self,
        key: &str,
        predicate: impl Fn(Option<&ReactionInfo>) -> bool,
    ) {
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
                        .get(key)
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

#[tokio::test]
async fn mxc_reactions_accept_valid_uris_and_reject_malformed_uris_on_add() {
    let fixture = Fixture::new(false, false).await;
    fixture.forbid_direct_sends().await;

    let overlong_id = format!("mxc://example.org/{}", "x".repeat(256));
    for malformed in [
        "mxc://",
        "mxc://example.org/",
        "mxc://example.org/bad/path",
        "mxc://example.org/bad?q=1",
        overlong_id.as_str(),
    ] {
        let err = fixture
            .toggle_key(malformed)
            .await
            .expect_err("malformed mxc:// reaction key must be rejected");
        assert!(
            matches!(err, crate::error::CoreError::InvalidInput(_)),
            "expected InvalidInput for {malformed}, got {err:?}"
        );
    }

    let valid_mxc = "mxc://example.org/custom_emoji-1";
    fixture
        .toggle_key(valid_mxc)
        .await
        .expect("valid mxc:// reaction should queue");
    fixture
        .wait_for_reaction_key(valid_mxc, |info| {
            info.is_some_and(|info| {
                matches!(info.send_state, Some(EventSendState::NotSentYet { .. }))
            })
        })
        .await;
}

#[tokio::test]
async fn mxc_reactions_allow_redacting_existing_own_malformed_key_then_block_readd() {
    let malformed = "mxc://example.org/bad/path";
    let fixture = Fixture::with_key(false, true, malformed).await;
    fixture.forbid_direct_sends().await;
    fixture.expect_removal().await;

    fixture
        .toggle_key(malformed)
        .await
        .expect("redacting an existing own malformed mxc:// reaction must be allowed");
    fixture
        .wait_for_reaction_key(malformed, |info| info.is_none())
        .await;

    let err = fixture
        .toggle_key(malformed)
        .await
        .expect_err("re-adding a malformed mxc:// reaction must be rejected");
    assert!(
        matches!(err, crate::error::CoreError::InvalidInput(_)),
        "expected InvalidInput, got: {err:?}"
    );
}

#[tokio::test]
async fn thread_reply_toggle_reaction_guards_mxc_add_but_permits_existing_own_redaction() {
    use matrix_sdk::test_utils::mocks::RoomRelationsResponseTemplate;
    use tungstn_ipc_types::{ThreadReplyAction, TimelineScope, TimelineView};

    let malformed = "mxc://example.org/bad/path";
    let valid_mxc = "mxc://example.org/thread_emoji_1";

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    client.send_queue().set_enabled(false).await;
    let room_id = room_id!("!thread-reactions:example.org");
    let room = server.sync_joined_room(&client, room_id).await;
    server.mock_room_state_encryption().plain().mount().await;

    let root_id = event_id!("$thread-root");
    let reply_id = event_id!("$thread-reply");
    let own_malformed_id = event_id!("$own-malformed-reaction");
    let own_user = client.user_id().expect("own user").to_owned();
    let factory = EventFactory::new().room(room_id);
    let power_levels = serde_json::from_value(serde_json::json!({
        "type": "m.room.power_levels",
        "state_key": "",
        "event_id": "$thread-levels",
        "sender": own_user,
        "origin_server_ts": 1,
        "content": { "events_default": 0, "users_default": 0, "redact": 50 },
    }))
    .expect("valid power levels event");
    let root_event = factory.text_msg("root").sender(User::Bob).event_id(root_id);
    let reply_event = factory
        .text_msg("reply")
        .sender(User::Bob)
        .in_thread(root_id, root_id)
        .event_id(reply_id);
    let own_malformed_reaction = factory
        .reaction(reply_id, malformed)
        .sender(&own_user)
        .event_id(own_malformed_id);

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_state_event(
                    factory
                        .create(&own_user, matrix_sdk::ruma::RoomVersionId::V11)
                        .sender(&own_user),
                )
                .add_state_bulk([power_levels])
                .add_timeline_event(root_event)
                .add_timeline_event(reply_event)
                .add_timeline_event(own_malformed_reaction),
        )
        .await;

    server
        .mock_room_relations()
        .ok(RoomRelationsResponseTemplate::default())
        .mount()
        .await;

    let timeline = Arc::new(
        TimelineBuilder::new(&room)
            .with_focus(TimelineFocus::Thread {
                thread_id: root_id.to_owned(),
            })
            .build()
            .await
            .expect("thread timeline builds"),
    );

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(
            SearchIndexService::open(std::env::temp_dir().join(format!(
                "tungstn-thread-reaction-{}.sqlite3",
                uuid::Uuid::new_v4()
            )))
            .expect("search index opens"),
        ),
    );
    let view = TimelineView::scoped(
        CLIENT_ID,
        room_id.as_str(),
        TimelineScope::Thread {
            root_event_id: root_id.to_string(),
        },
    );
    let reservation = manager.sessions.reserve(view.clone());
    let generation = reservation.generation();
    let scope = timeline_item_id_scope(CLIENT_ID, room_id.as_str(), generation.value());
    let session = TimelineSession::prepared(timeline.clone(), room, generation, scope);
    assert!(
        reservation
            .claim()
            .expect("claim thread session")
            .install(session)
            .is_ok()
    );

    // Wait until the thread reply and its existing malformed reaction are visible in the timeline.
    timeout(Duration::from_secs(5), async {
        loop {
            if let Some(item) = timeline.item_by_event_id(reply_id).await
                && item
                    .reactions()
                    .get(malformed)
                    .and_then(|senders| senders.get(timeline.room().own_user_id()))
                    .is_some()
            {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("thread reply with existing reaction should load");

    // 1. Adding a different malformed mxc:// reaction is rejected with InvalidInput.
    let err = manager
        .apply_thread_reply_action(
            &view,
            generation.value(),
            reply_id.as_str(),
            ThreadReplyAction::ToggleReaction {
                key: "mxc://example.org/".to_owned(),
                metadata: None,
            },
        )
        .await
        .expect_err("malformed mxc:// add in thread must be rejected");
    assert!(
        matches!(err, crate::error::CoreError::InvalidInput(_)),
        "expected InvalidInput, got: {err:?}"
    );

    // 2. Adding a valid mxc:// reaction succeeds (queues locally).
    manager
        .apply_thread_reply_action(
            &view,
            generation.value(),
            reply_id.as_str(),
            ThreadReplyAction::ToggleReaction {
                key: valid_mxc.to_owned(),
                metadata: None,
            },
        )
        .await
        .expect("valid mxc:// add in thread should succeed");

    // 3. Redacting an existing own malformed mxc:// reaction is still permitted.
    Mock::given(method("PUT"))
        .and(path_regex(r"/redact/\$own-malformed-reaction/"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"event_id": "$thread-redaction"})),
        )
        .expect(1)
        .mount(server.server())
        .await;

    manager
        .apply_thread_reply_action(
            &view,
            generation.value(),
            reply_id.as_str(),
            ThreadReplyAction::ToggleReaction {
                key: malformed.to_owned(),
                metadata: None,
            },
        )
        .await
        .expect("redacting existing own malformed reaction in thread should be allowed");
}

#[tokio::test]
async fn toggle_reaction_sends_beeper_shortcode_only_for_valid_mxc_adds() {
    use tungstn_ipc_types::ReactionExtraMetadata;

    let fixture = Fixture::new(false, false).await;
    fixture
        .timeline
        .room()
        .client()
        .send_queue()
        .set_enabled(true)
        .await;
    fixture
        .server
        .mock_room_send()
        .ok(event_id!("$r-mxc"))
        .mock_once()
        .mount()
        .await;
    fixture
        .server
        .mock_room_send()
        .ok(event_id!("$r-unicode"))
        .mock_once()
        .mount()
        .await;
    fixture
        .server
        .mock_room_send()
        .ok(event_id!("$r-sc"))
        .mock_once()
        .mount()
        .await;

    let mxc_key = "mxc://example.org/party_cat";
    let room_id = fixture.timeline.room().room_id().as_str().to_owned();
    let meta = ReactionExtraMetadata {
        shortcode: Some("party_cat".to_owned()),
    };

    // 1. Valid mxc:// add attaches sanitized com.beeper.reaction.shortcode.
    fixture
        .manager
        .toggle_reaction_with_metadata(
            CLIENT_ID,
            &room_id,
            target_id().as_str(),
            mxc_key,
            Some(&meta),
        )
        .await
        .expect("mxc reaction with shortcode sends");

    // 2. Unicode reaction add must NOT attach com.beeper.reaction.shortcode.
    fixture
        .manager
        .toggle_reaction_with_metadata(CLIENT_ID, &room_id, target_id().as_str(), "🔥", Some(&meta))
        .await
        .expect("unicode reaction sends");

    // 3. :shortcode: reaction add must NOT attach com.beeper.reaction.shortcode.
    fixture
        .manager
        .toggle_reaction_with_metadata(
            CLIENT_ID,
            &room_id,
            target_id().as_str(),
            ":custom:",
            Some(&meta),
        )
        .await
        .expect("shortcode reaction sends");

    // 4. Malformed mxc:// add is rejected before sending.
    let err = fixture
        .manager
        .toggle_reaction_with_metadata(
            CLIENT_ID,
            &room_id,
            target_id().as_str(),
            "mxc://example.org/",
            Some(&meta),
        )
        .await
        .expect_err("malformed mxc:// must be rejected");
    assert!(matches!(err, crate::error::CoreError::InvalidInput(_)));

    // Wait for all 3 valid reaction sends to hit the mock server.
    timeout(Duration::from_secs(5), async {
        loop {
            let sends = fixture
                .server
                .received_requests()
                .await
                .unwrap_or_default()
                .into_iter()
                .filter(|req| req.url.path().contains("/send/m.reaction/"))
                .count();
            if sends == 3 {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("three reaction requests should reach homeserver");

    let send_bodies: Vec<serde_json::Value> = fixture
        .server
        .received_requests()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|req| req.url.path().contains("/send/m.reaction/"))
        .map(|req| serde_json::from_slice(&req.body).expect("valid JSON reaction body"))
        .collect();
    assert_eq!(send_bodies.len(), 3);

    let mxc_body = send_bodies
        .iter()
        .find(|body| body["m.relates_to"]["key"] == mxc_key)
        .expect("mxc reaction body");
    assert_eq!(mxc_body["com.beeper.reaction.shortcode"], ":party_cat:");

    for non_mxc in ["🔥", ":custom:"] {
        let body = send_bodies
            .iter()
            .find(|body| body["m.relates_to"]["key"] == non_mxc)
            .expect("non-mxc reaction body");
        assert!(
            body.get("com.beeper.reaction.shortcode").is_none(),
            "non-mxc key {non_mxc} must not carry com.beeper.reaction.shortcode: {body}"
        );
    }

    // 5. Redacting the mxc:// reaction succeeds cleanly without sending.
    fixture
        .server
        .sync_room(
            &fixture.timeline.room().client(),
            JoinedRoomBuilder::new(fixture.timeline.room().room_id()).add_timeline_event(
                EventFactory::new()
                    .reaction(target_id(), mxc_key)
                    .sender(fixture.timeline.room().own_user_id())
                    .event_id(event_id!("$r-mxc")),
            ),
        )
        .await;
    fixture
        .wait_for_reaction_key(mxc_key, |info| {
            info.is_some_and(|info| info.send_state.is_none())
        })
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(r"/redact/\$r-mxc/"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"event_id": "$r-mxc-redact"})),
        )
        .expect(1)
        .mount(fixture.server.server())
        .await;
    fixture
        .manager
        .toggle_reaction_with_metadata(
            CLIENT_ID,
            &room_id,
            target_id().as_str(),
            mxc_key,
            Some(&meta),
        )
        .await
        .expect("mxc reaction redacts cleanly");
    fixture
        .wait_for_reaction_key(mxc_key, |info| info.is_none())
        .await;
}

#[tokio::test]
async fn thread_reply_action_attaches_beeper_shortcode_on_valid_mxc_add_and_omits_on_removal() {
    use matrix_sdk::test_utils::mocks::RoomRelationsResponseTemplate;
    use tungstn_ipc_types::{
        ReactionExtraMetadata, ThreadReplyAction, TimelineScope, TimelineView,
    };

    let valid_mxc = "mxc://example.org/thread_blobcat";
    let meta = ReactionExtraMetadata {
        shortcode: Some("thread_blobcat".to_owned()),
    };

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    client.send_queue().set_enabled(true).await;
    let room_id = room_id!("!thread-shortcode:example.org");
    let room = server.sync_joined_room(&client, room_id).await;
    server.mock_room_state_encryption().plain().mount().await;

    let root_id = event_id!("$sc-root");
    let reply_id = event_id!("$sc-reply");
    let own_user = client.user_id().expect("own user").to_owned();
    let factory = EventFactory::new().room(room_id);
    let power_levels = serde_json::from_value(serde_json::json!({
        "type": "m.room.power_levels",
        "state_key": "",
        "event_id": "$sc-levels",
        "sender": own_user,
        "origin_server_ts": 1,
        "content": { "events_default": 0, "users_default": 0, "redact": 50 },
    }))
    .expect("valid power levels event");

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_state_event(
                    factory
                        .create(&own_user, matrix_sdk::ruma::RoomVersionId::V11)
                        .sender(&own_user),
                )
                .add_state_bulk([power_levels])
                .add_timeline_event(factory.text_msg("root").sender(User::Bob).event_id(root_id))
                .add_timeline_event(
                    factory
                        .text_msg("reply")
                        .sender(User::Bob)
                        .in_thread(root_id, root_id)
                        .event_id(reply_id),
                ),
        )
        .await;

    server
        .mock_room_relations()
        .ok(RoomRelationsResponseTemplate::default())
        .mount()
        .await;

    let timeline = Arc::new(
        TimelineBuilder::new(&room)
            .with_focus(TimelineFocus::Thread {
                thread_id: root_id.to_owned(),
            })
            .build()
            .await
            .expect("thread timeline builds"),
    );

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(
            SearchIndexService::open(std::env::temp_dir().join(format!(
                "tungstn-thread-sc-{}.sqlite3",
                uuid::Uuid::new_v4()
            )))
            .expect("search index opens"),
        ),
    );
    let view = TimelineView::scoped(
        CLIENT_ID,
        room_id.as_str(),
        TimelineScope::Thread {
            root_event_id: root_id.to_string(),
        },
    );
    let reservation = manager.sessions.reserve(view.clone());
    let generation = reservation.generation();
    let scope = timeline_item_id_scope(CLIENT_ID, room_id.as_str(), generation.value());
    let session = TimelineSession::prepared(timeline.clone(), room.clone(), generation, scope);
    assert!(
        reservation
            .claim()
            .expect("claim thread session")
            .install(session)
            .is_ok()
    );

    timeout(Duration::from_secs(5), async {
        loop {
            if timeline.item_by_event_id(reply_id).await.is_some() {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("thread reply loads");

    server
        .mock_room_send()
        .ok(event_id!("$sc-reaction"))
        .mock_once()
        .mount()
        .await;

    manager
        .apply_thread_reply_action(
            &view,
            generation.value(),
            reply_id.as_str(),
            ThreadReplyAction::ToggleReaction {
                key: valid_mxc.to_owned(),
                metadata: Some(meta.clone()),
            },
        )
        .await
        .expect("thread reply mxc reaction with shortcode sends");

    timeout(Duration::from_secs(5), async {
        loop {
            let sends = server
                .received_requests()
                .await
                .unwrap_or_default()
                .into_iter()
                .filter(|req| req.url.path().contains("/send/m.reaction/"))
                .count();
            if sends == 1 {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("reaction send should reach homeserver");

    let send_body: serde_json::Value = server
        .received_requests()
        .await
        .unwrap_or_default()
        .into_iter()
        .find(|req| req.url.path().contains("/send/m.reaction/"))
        .map(|req| serde_json::from_slice(&req.body).expect("valid JSON reaction body"))
        .expect("reaction send body");
    assert_eq!(send_body["m.relates_to"]["key"], valid_mxc);
    assert_eq!(
        send_body["com.beeper.reaction.shortcode"],
        ":thread_blobcat:"
    );

    // Sync the remote echo and verify removal redacts without sending another reaction.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id).add_timeline_event(
                factory
                    .reaction(reply_id, valid_mxc)
                    .sender(&own_user)
                    .event_id(event_id!("$sc-reaction")),
            ),
        )
        .await;
    timeout(Duration::from_secs(5), async {
        loop {
            if let Some(item) = timeline.item_by_event_id(reply_id).await
                && item
                    .reactions()
                    .get(valid_mxc)
                    .and_then(|senders| senders.get(&own_user))
                    .is_some_and(|info| info.send_state.is_none())
            {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("remote echo synced");

    Mock::given(method("PUT"))
        .and(path_regex(r"/redact/\$sc-reaction/"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(serde_json::json!({"event_id": "$sc-redact"})),
        )
        .expect(1)
        .mount(server.server())
        .await;

    manager
        .apply_thread_reply_action(
            &view,
            generation.value(),
            reply_id.as_str(),
            ThreadReplyAction::ToggleReaction {
                key: valid_mxc.to_owned(),
                metadata: Some(meta),
            },
        )
        .await
        .expect("removing reaction with metadata succeeds");

    let reaction_sends = server
        .received_requests()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|req| req.url.path().contains("/send/m.reaction/"))
        .count();
    assert_eq!(reaction_sends, 1, "removal must not send another reaction");
}
