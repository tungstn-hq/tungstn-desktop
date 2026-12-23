use std::sync::Arc;

use matrix_sdk::{
    Room as MatrixRoom,
    ruma::{RoomId, event_id, room_id},
    test_utils::mocks::{
        MatrixMockServer, RoomContextResponseTemplate, RoomMessagesResponseTemplate,
    },
};
use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};
use matrix_sdk_ui::{
    eyeball_im::Vector,
    timeline::{
        Timeline, TimelineBuilder, TimelineEventFocusThreadMode, TimelineFocus, TimelineItem,
    },
};

use crate::{event_bus::EventBus, search::SearchIndexService};

use super::super::{
    TimelineManager, TimelinePaginationDirection, TimelinePaginationMetadata,
    generation_registry::TimelineKey,
    sdk_adapter::{timeline_boundary_item_ids, timeline_item_id_scope},
    session::TimelineSession,
};

const CLIENT_ID: &str = "pagination-client";
const GENERATION: u64 = 1;

fn pagination_room_id() -> &'static RoomId {
    room_id!("!pagination:example.org")
}

struct FocusedPaginationFixture {
    server: MatrixMockServer,
    manager: TimelineManager,
    timeline: Arc<Timeline>,
    scope: String,
}

impl FocusedPaginationFixture {
    async fn new() -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let event_factory = EventFactory::new().room(pagination_room_id());
        let target_event_id = event_id!("$pagination-target");

        server
            .mock_room_event_context()
            .room(pagination_room_id())
            .match_event_id()
            .ok(RoomContextResponseTemplate::new(
                event_factory
                    .text_msg("target")
                    .event_id(target_event_id)
                    .sender(User::Alice)
                    .into_event(),
            )
            .events_before(vec![
                event_factory
                    .text_msg("context before")
                    .event_id(event_id!("$pagination-context-before"))
                    .sender(User::Bob)
                    .into_event(),
            ])
            .events_after(vec![
                event_factory
                    .text_msg("context after")
                    .event_id(event_id!("$pagination-context-after"))
                    .sender(User::Bob)
                    .into_event(),
            ])
            .start("prev1")
            .end("next1"))
            .mock_once()
            .mount()
            .await;
        server.mock_room_state_encryption().plain().mount().await;

        let room = server.sync_joined_room(&client, pagination_room_id()).await;
        let timeline = Arc::new(
            TimelineBuilder::new(&room)
                .with_focus(TimelineFocus::Event {
                    target: target_event_id.to_owned(),
                    num_context_events: 20,
                    thread_mode: TimelineEventFocusThreadMode::Automatic {
                        hide_threaded_events: true,
                    },
                })
                .build()
                .await
                .expect("focused timeline builds"),
        );

        let search_path = std::env::temp_dir().join(format!(
            "tungstn-timeline-pagination-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        let manager = TimelineManager::new(
            Arc::new(EventBus::new()),
            Arc::new(
                SearchIndexService::open(search_path).expect("open pagination test search index"),
            ),
        );
        let scope = install_timeline(&manager, room, timeline.clone());

        Self {
            server,
            manager,
            timeline,
            scope,
        }
    }
}

fn install_timeline(
    manager: &TimelineManager,
    room: MatrixRoom,
    timeline: Arc<Timeline>,
) -> String {
    let room_id = room.room_id().to_string();
    let reservation = manager
        .sessions
        .reserve(TimelineKey::new(CLIENT_ID, &room_id));
    let generation = reservation.generation();
    assert_eq!(generation.value(), GENERATION);
    let scope = timeline_item_id_scope(CLIENT_ID, &room_id, generation.value());
    let session = TimelineSession::prepared(timeline, room, generation, scope.clone());
    let installed = reservation
        .claim()
        .expect("pagination session claims")
        .install(session);
    assert!(installed.is_ok(), "pagination session installs");

    scope
}

fn expected_boundary_item_ids(
    items: &Vector<Arc<TimelineItem>>,
    scope: &str,
) -> (Option<String>, Option<String>) {
    let scoped_id = |item: &Arc<TimelineItem>| format!("{scope}{}", item.unique_id().0);
    (
        items.iter().next().map(scoped_id),
        items.iter().next_back().map(scoped_id),
    )
}

fn event_ids(items: &Vector<Arc<TimelineItem>>) -> Vec<&str> {
    items
        .iter()
        .filter_map(|item| {
            item.as_event()
                .and_then(|event| event.event_id())
                .map(|event_id| event_id.as_str())
        })
        .collect()
}

fn assert_pagination_metadata(
    metadata: &TimelinePaginationMetadata,
    expected_direction: TimelinePaginationDirection,
    expected_limit: u16,
    expected_hit_boundary: bool,
    before: &Vector<Arc<TimelineItem>>,
    after: &Vector<Arc<TimelineItem>>,
    scope: &str,
) {
    match expected_direction {
        TimelinePaginationDirection::Backward => {
            assert!(matches!(
                metadata.direction,
                TimelinePaginationDirection::Backward
            ));
        }
        TimelinePaginationDirection::Forward => {
            assert!(matches!(
                metadata.direction,
                TimelinePaginationDirection::Forward
            ));
        }
    }

    assert_eq!(metadata.requested_limit, expected_limit);
    assert_eq!(metadata.hit_boundary, expected_hit_boundary);
    assert_eq!(metadata.generation, GENERATION);
    assert_eq!(
        metadata.item_count_before,
        u32::try_from(before.len()).expect("fixture item count fits in u32")
    );
    assert_eq!(
        metadata.item_count_after,
        u32::try_from(after.len()).expect("fixture item count fits in u32")
    );

    let expected_before = expected_boundary_item_ids(before, scope);
    let expected_after = expected_boundary_item_ids(after, scope);
    assert_eq!(
        (
            &metadata.first_item_id_before,
            &metadata.last_item_id_before
        ),
        (&expected_before.0, &expected_before.1)
    );
    assert_eq!(
        (&metadata.first_item_id_after, &metadata.last_item_id_after),
        (&expected_after.0, &expected_after.1)
    );
}

#[tokio::test]
async fn boundary_item_ids_use_the_first_and_last_sdk_items_with_scope() {
    let fixture = FocusedPaginationFixture::new().await;
    let empty_items = Vector::<Arc<TimelineItem>>::new();
    assert_eq!(
        timeline_boundary_item_ids(&empty_items, &fixture.scope),
        (None, None)
    );

    let items = fixture.timeline.items().await;
    let expected = expected_boundary_item_ids(&items, &fixture.scope);
    let actual = timeline_boundary_item_ids(&items, &fixture.scope);

    assert_eq!(actual, expected);
    assert!(
        actual
            .0
            .as_deref()
            .is_some_and(|item_id| item_id.starts_with(&fixture.scope))
    );
    assert!(
        actual
            .1
            .as_deref()
            .is_some_and(|item_id| item_id.starts_with(&fixture.scope))
    );
}

#[tokio::test]
async fn backward_pagination_clamps_zero_and_reports_metadata() {
    let fixture = FocusedPaginationFixture::new().await;
    let before = fixture.timeline.items().await;
    assert_eq!(
        event_ids(&before),
        [
            "$pagination-context-before",
            "$pagination-target",
            "$pagination-context-after",
        ]
    );

    let _messages_mock = fixture
        .server
        .mock_room_messages()
        .match_from("prev1")
        .match_limit(1)
        .ok(RoomMessagesResponseTemplate::default().end_token("prev2"))
        .mock_once()
        .mount_as_scoped()
        .await;

    let metadata = fixture
        .manager
        .paginate_backward_with_limit(CLIENT_ID, pagination_room_id().as_str(), 0)
        .await
        .expect("backward pagination succeeds");
    let after = fixture.timeline.items().await;

    assert_eq!(
        event_ids(&after),
        [
            "$pagination-context-before",
            "$pagination-target",
            "$pagination-context-after",
        ]
    );
    assert_pagination_metadata(
        &metadata,
        TimelinePaginationDirection::Backward,
        1,
        false,
        &before,
        &after,
        &fixture.scope,
    );
}

#[tokio::test]
async fn forward_pagination_clamps_large_limit_and_reports_reached_boundary() {
    let fixture = FocusedPaginationFixture::new().await;
    let before = fixture.timeline.items().await;

    let _messages_mock = fixture
        .server
        .mock_room_messages()
        .match_from("next1")
        .match_limit(100)
        .ok(RoomMessagesResponseTemplate::default())
        .mock_once()
        .mount_as_scoped()
        .await;

    let metadata = fixture
        .manager
        .paginate_forward_with_limit(CLIENT_ID, pagination_room_id().as_str(), u16::MAX)
        .await
        .expect("forward pagination succeeds");
    let after = fixture.timeline.items().await;

    assert_eq!(
        event_ids(&after),
        [
            "$pagination-context-before",
            "$pagination-target",
            "$pagination-context-after",
        ]
    );
    assert_pagination_metadata(
        &metadata,
        TimelinePaginationDirection::Forward,
        100,
        true,
        &before,
        &after,
        &fixture.scope,
    );
}

#[tokio::test]
async fn backward_pagination_skips_hidden_call_member_page_and_loads_older_visible_event() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    client.send_queue().set_enabled(false).await;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;

    let room = server.sync_joined_room(&client, pagination_room_id()).await;
    let event_factory = EventFactory::new().room(pagination_room_id());
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(pagination_room_id())
                .set_timeline_prev_batch("prev1")
                .add_timeline_event(
                    event_factory
                        .text_msg("latest")
                        .event_id(event_id!("$latest-visible"))
                        .sender(User::Bob),
                ),
        )
        .await;

    let events = Arc::new(EventBus::new());
    let mut event_rx = events.subscribe();
    let search_path = std::env::temp_dir().join(format!(
        "tungstn-timeline-hidden-page-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let manager = TimelineManager::new(
        events,
        Arc::new(SearchIndexService::open(search_path).expect("open pagination test search index")),
    );
    let opened = manager
        .open_timeline(CLIENT_ID, room.clone(), "@me:example.org".to_owned())
        .await
        .expect("live timeline opens");
    assert_eq!(opened.initial_events.len(), 1);
    assert_eq!(
        opened.initial_events[0].remote_event_id.as_deref(),
        Some("$latest-visible")
    );

    let hidden_call_member: matrix_sdk::ruma::serde::Raw<
        matrix_sdk::ruma::events::AnyTimelineEvent,
    > = serde_json::from_value(serde_json::json!({
        "content": {},
        "event_id": "$hidden-call-member-1",
        "origin_server_ts": 1_700_000_000_001_u64,
        "room_id": pagination_room_id(),
        "sender": "@alice:example.org",
        "state_key": "@alice:example.org_DEV1",
        "type": "org.matrix.msc3401.call.member"
    }))
    .expect("deserialize call member timeline event");

    let _hidden_page = server
        .mock_room_messages()
        .match_from("prev1")
        .match_limit(20)
        .ok(RoomMessagesResponseTemplate::default()
            .events(vec![hidden_call_member])
            .end_token("prev2"))
        .mock_once()
        .mount_as_scoped()
        .await;
    let _visible_page = server
        .mock_room_messages()
        .match_from("prev2")
        .match_limit(100)
        .ok(RoomMessagesResponseTemplate::default()
            .events(vec![
                event_factory
                    .text_msg("older visible")
                    .event_id(event_id!("$older-visible"))
                    .sender(User::Alice),
            ])
            .end_token("prev3"))
        .mock_once()
        .mount_as_scoped()
        .await;

    let metadata = manager
        .paginate_backward_with_limit(CLIENT_ID, pagination_room_id().as_str(), 20)
        .await
        .expect("backward pagination skips hidden page");
    assert!(!metadata.hit_boundary);

    // The single batched TimelineUpdate emitted before projection_barrier resolved
    // contains the older visible message and hides the call.member state event.
    let mut emitted_event_ids = Vec::new();
    while let Ok(app_event) = event_rx.try_recv() {
        if let crate::event_bus::AppEvent::TimelineUpdate { diffs, .. } = app_event {
            for diff in diffs {
                match diff {
                    crate::timeline::TimelineDiff::Append { values }
                    | crate::timeline::TimelineDiff::Reset { values } => {
                        for item in values {
                            if let Some(event) = item.as_event()
                                && let Some(id) = &event.remote_event_id
                            {
                                emitted_event_ids.push(id.clone());
                            }
                        }
                    }
                    crate::timeline::TimelineDiff::PushFront { value }
                    | crate::timeline::TimelineDiff::PushBack { value }
                    | crate::timeline::TimelineDiff::Insert { value, .. }
                    | crate::timeline::TimelineDiff::Set { value, .. } => {
                        if let Some(event) = value.as_event()
                            && let Some(id) = &event.remote_event_id
                        {
                            emitted_event_ids.push(id.clone());
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    assert!(
        emitted_event_ids.iter().any(|id| id == "$older-visible"),
        "expected $older-visible in projected diffs, got: {emitted_event_ids:?}"
    );
    assert!(
        !emitted_event_ids
            .iter()
            .any(|id| id == "$hidden-call-member-1"),
        "hidden call.member must not appear in projected diffs, got: {emitted_event_ids:?}"
    );

    opened.subscription.shutdown().await;
}

#[tokio::test]
async fn live_open_filters_cached_call_member_tail_so_visible_messages_appear_immediately() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    client.send_queue().set_enabled(false).await;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;

    let room = server.sync_joined_room(&client, pagination_room_id()).await;
    let event_factory = EventFactory::new().room(pagination_room_id());
    let mut builder = JoinedRoomBuilder::new(pagination_room_id()).add_timeline_event(
        event_factory
            .text_msg("visible message before voice churn")
            .event_id(event_id!("$visible-before-calls"))
            .sender(User::Bob)
            .server_ts(1_700_000_000_000),
    );
    // Add more than matrix-sdk-ui's initial skip window (20) of call.member
    // events across later days so unfiltered timelines would hide the visible
    // message behind SkipCount and emit empty initial snapshots.
    for index in 0..25_u64 {
        let call_member: matrix_sdk::ruma::serde::Raw<
            matrix_sdk::ruma::events::AnySyncTimelineEvent,
        > = serde_json::from_value(serde_json::json!({
            "content": {},
            "event_id": format!("$tail-call-member-{index}"),
            "origin_server_ts": 1_700_100_000_000_u64 + index * 86_400_000,
            "sender": "@alice:example.org",
            "state_key": format!("@alice:example.org_DEV{index}"),
            "type": "org.matrix.msc3401.call.member"
        }))
        .expect("deserialize sync call member event");
        builder = builder.add_timeline_bulk([call_member]);
    }
    server.sync_room(&client, builder).await;

    let search_path = std::env::temp_dir().join(format!(
        "tungstn-timeline-filtered-open-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path).expect("open test search index")),
    );

    let opened = manager
        .open_timeline(CLIENT_ID, room, "@me:example.org".to_owned())
        .await
        .expect("live timeline opens");

    assert_eq!(opened.initial_events.len(), 1);
    assert_eq!(
        opened.initial_events[0].remote_event_id.as_deref(),
        Some("$visible-before-calls")
    );
    let date_dividers = opened
        .initial_items
        .iter()
        .filter(|item| matches!(item, crate::timeline::TimelineItemData::DateDivider { .. }))
        .count();
    assert_eq!(
        date_dividers, 1,
        "hidden call.member days must not create orphan date dividers"
    );

    opened.subscription.shutdown().await;
}

#[tokio::test]
async fn closing_timeline_cancels_inflight_pagination_as_superseded() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    client.send_queue().set_enabled(false).await;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;

    let room = server.sync_joined_room(&client, pagination_room_id()).await;
    let event_factory = EventFactory::new().room(pagination_room_id());
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(pagination_room_id())
                .set_timeline_prev_batch("prev-slow")
                .add_timeline_event(
                    event_factory
                        .text_msg("latest")
                        .event_id(event_id!("$latest-before-close"))
                        .sender(User::Bob),
                ),
        )
        .await;

    let _slow_messages = server
        .mock_room_messages()
        .match_from("prev-slow")
        .respond_with(
            wiremock::ResponseTemplate::new(200)
                .set_delay(std::time::Duration::from_secs(5))
                .set_body_json(serde_json::json!({
                    "chunk": [],
                    "start": "prev-slow",
                })),
        )
        .mount_as_scoped()
        .await;

    let search_path = std::env::temp_dir().join(format!(
        "tungstn-timeline-close-cancel-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let manager = Arc::new(TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path).expect("open test search index")),
    ));
    let opened = manager
        .open_timeline(CLIENT_ID, room, "@me:example.org".to_owned())
        .await
        .expect("live timeline opens");

    let paginate_manager = manager.clone();
    let paginate_task = tokio::spawn(async move {
        paginate_manager
            .paginate_backward_with_limit(CLIENT_ID, pagination_room_id().as_str(), 20)
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    manager
        .close_timeline(CLIENT_ID, pagination_room_id().as_str())
        .await;

    let error = tokio::time::timeout(std::time::Duration::from_secs(2), paginate_task)
        .await
        .expect("closing timeline cancels slow pagination promptly")
        .expect("pagination task joins")
        .expect_err("pagination fails cleanly when closed");
    assert!(
        error
            .to_string()
            .contains("Timeline generation was superseded"),
        "expected superseded error instead of projection driver error, got: {error}"
    );
    drop(opened.subscription);
}

#[tokio::test]
async fn warm_pool_reopen_preserves_backpaginated_items_and_hit_start_until_evicted() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    client.send_queue().set_enabled(false).await;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;

    let room = server.sync_joined_room(&client, pagination_room_id()).await;
    let event_factory = EventFactory::new().room(pagination_room_id());
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(pagination_room_id())
                .set_timeline_prev_batch("prev-warm-1")
                .add_timeline_event(
                    event_factory
                        .text_msg("latest")
                        .event_id(event_id!("$warm-latest"))
                        .sender(User::Bob)
                        .server_ts(1_700_000_002_000),
                ),
        )
        .await;

    let _older_page = server
        .mock_room_messages()
        .match_from("prev-warm-1")
        .ok(RoomMessagesResponseTemplate::default().events(vec![
            event_factory
                .text_msg("older-at-start")
                .event_id(event_id!("$warm-older"))
                .sender(User::Alice)
                .server_ts(1_700_000_001_000),
        ]))
        .mock_once()
        .mount_as_scoped()
        .await;

    let search_path = std::env::temp_dir().join(format!(
        "tungstn-timeline-warm-pool-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path).expect("open warm test search index")),
    );

    let first = manager
        .open_timeline(CLIENT_ID, room.clone(), "@me:example.org".to_owned())
        .await
        .expect("initial live timeline opens");
    assert!(!first.hit_start);
    assert_eq!(first.initial_events.len(), 1);

    let page = manager
        .paginate_backward_with_limit(CLIENT_ID, pagination_room_id().as_str(), 20)
        .await
        .expect("back-paginate to timeline start");
    assert!(page.hit_boundary);
    assert_eq!(page.visible_items_added, 1);
    assert!(!page.scan_budget_exhausted);

    // Normal unsubscribe shutdown parks the live room Timeline handle.
    first.subscription.shutdown().await;
    assert_eq!(manager.warm_pool.len(), 1);

    // Reopening reuses the parked handle, preserving all items and authoritative hit_start.
    let warm = manager
        .open_timeline(CLIENT_ID, room.clone(), "@me:example.org".to_owned())
        .await
        .expect("warm timeline reopens");
    assert!(
        warm.hit_start,
        "warm reopen preserves authoritative hit_start"
    );
    assert_eq!(manager.warm_pool.len(), 0);
    let warm_event_ids: Vec<_> = warm
        .initial_events
        .iter()
        .filter_map(|event| event.remote_event_id.as_deref())
        .collect();
    assert_eq!(warm_event_ids, ["$warm-older", "$warm-latest"]);

    // Park again, then verify evict_client drops the warm handle.
    warm.subscription.shutdown().await;
    assert_eq!(manager.warm_pool.len(), 1);
    manager.evict_client(CLIENT_ID);
    assert_eq!(manager.warm_pool.len(), 0);

    // Open fresh, park, then verify force_refresh evicts without reusing.
    let rebuilt = manager
        .open_timeline(CLIENT_ID, room.clone(), "@me:example.org".to_owned())
        .await
        .expect("fresh timeline opens after evict_client");
    rebuilt.subscription.shutdown().await;
    assert_eq!(manager.warm_pool.len(), 1);

    let forced = manager
        .open_timeline_with_force_refresh(
            CLIENT_ID,
            room.clone(),
            "@me:example.org".to_owned(),
            true,
        )
        .await
        .expect("force_refresh opens cleanly");
    assert_eq!(manager.warm_pool.len(), 0);

    // Explicit close_timeline evicts without parking.
    manager
        .close_timeline(CLIENT_ID, pagination_room_id().as_str())
        .await;
    forced.subscription.shutdown().await;
    assert_eq!(manager.warm_pool.len(), 0);
}

#[tokio::test]
async fn live_open_hides_room_soundboard_state_events_and_respects_include_state_events_on_paginate()
 {
    use super::super::TimelinePaginationRequestOptions;
    use tungstn_ipc_types::{TimelinePaginationReason, TimelineView};

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    client.send_queue().set_enabled(false).await;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;

    let room = server.sync_joined_room(&client, pagination_room_id()).await;
    let event_factory = EventFactory::new().room(pagination_room_id());
    let soundboard_unstable: matrix_sdk::ruma::serde::Raw<
        matrix_sdk::ruma::events::AnySyncTimelineEvent,
    > = serde_json::from_value(serde_json::json!({
        "content": { "sounds": {} },
        "event_id": "$soundboard-unstable",
        "origin_server_ts": 1_700_000_002_000_u64,
        "sender": "@alice:example.org",
        "state_key": "default",
        "type": "moe.crafty.room_soundboard"
    }))
    .expect("deserialize unstable soundboard event");
    let soundboard_stable: matrix_sdk::ruma::serde::Raw<
        matrix_sdk::ruma::events::AnySyncTimelineEvent,
    > = serde_json::from_value(serde_json::json!({
        "content": { "sounds": {} },
        "event_id": "$soundboard-stable",
        "origin_server_ts": 1_700_000_003_000_u64,
        "sender": "@alice:example.org",
        "state_key": "default",
        "type": "m.room.soundboard"
    }))
    .expect("deserialize stable soundboard event");

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(pagination_room_id())
                .set_timeline_prev_batch("prev-state-1")
                .add_timeline_event(
                    event_factory
                        .text_msg("hello")
                        .event_id(event_id!("$chat-msg"))
                        .sender(User::Bob)
                        .server_ts(1_700_000_001_000),
                )
                .add_timeline_bulk([soundboard_unstable, soundboard_stable]),
        )
        .await;

    let search_path = std::env::temp_dir().join(format!(
        "tungstn-timeline-soundboard-state-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path).expect("open test search index")),
    );
    let opened = manager
        .open_timeline(CLIENT_ID, room, "@me:example.org".to_owned())
        .await
        .expect("live timeline opens");
    assert_eq!(opened.initial_events.len(), 1);
    assert_eq!(
        opened.initial_events[0].remote_event_id.as_deref(),
        Some("$chat-msg")
    );

    // Mount a single page containing only an m.room.name state event (with another prev token).
    // With include_state_events = true, pagination stops after this 1 page and counts it as visible!
    let _state_page = server
        .mock_room_messages()
        .match_from("prev-state-1")
        .ok(RoomMessagesResponseTemplate::default()
            .events(vec![
                event_factory
                    .room_name("Renamed Room")
                    .event_id(event_id!("$older-room-name"))
                    .sender(User::Alice)
                    .server_ts(1_700_000_000_500),
            ])
            .end_token("prev-state-2"))
        .mock_once()
        .mount_as_scoped()
        .await;

    let metadata = manager
        .paginate_with_options(
            TimelineView::new(CLIENT_ID, pagination_room_id().as_str()),
            Some(opened.generation),
            TimelinePaginationDirection::Backward,
            TimelinePaginationRequestOptions {
                limit: 20,
                reason: TimelinePaginationReason::ViewportFill,
                include_state_events: true,
            },
        )
        .await
        .expect("pagination with include_state_events = true succeeds");
    assert!(!metadata.hit_boundary);
    assert_eq!(metadata.visible_items_added, 1);
    assert!(!metadata.scan_budget_exhausted);

    manager
        .close_timeline(CLIENT_ID, pagination_room_id().as_str())
        .await;
    drop(opened.subscription);
}
