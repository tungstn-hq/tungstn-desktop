use std::{path::PathBuf, sync::Arc, time::Duration};

use matrix_sdk::{
    ruma::{OwnedEventId, event_id, events::AnyRoomAccountDataEvent, room_id, serde::Raw, user_id},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{InvitedRoomBuilder, JoinedRoomBuilder, event_factory::EventFactory};
use matrix_sdk_ui::timeline::TimelineBuilder;
use serde_json::{Value, json};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::*;
use crate::{
    event_bus::EventBus,
    room::RoomHandle,
    search::SearchIndexService,
    timeline_manager::{
        generation_registry::TimelineKey, session::TimelineSession, timeline_item_id_scope,
    },
};

const CLIENT_ID: &str = "active-receipt-client";
const READ_MARKERS_PATH: &str = r"^/_matrix/client/v3/rooms/.*/read_markers$";
const SINGLE_RECEIPT_PATH: &str = r"^/_matrix/client/v3/rooms/.*/receipt/.*$";
const MARKED_UNREAD_PATH: &str =
    r"^/_matrix/client/v3/user/.*/rooms/.*/account_data/m\.marked_unread$";

struct Fixture {
    server: MatrixMockServer,
    manager: TimelineManager,
    room_timeline: RoomTimeline,
}

impl Fixture {
    async fn new() -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room = server
            .sync_joined_room(&client, room_id!("!active-receipts:example.org"))
            .await;
        let timeline = Arc::new(
            TimelineBuilder::new(&room)
                .build()
                .await
                .expect("SDK timeline builds"),
        );
        let manager = TimelineManager::new(
            Arc::new(EventBus::new()),
            Arc::new(
                SearchIndexService::open(search_path()).expect("receipt test search index opens"),
            ),
        );
        let room_id = room.room_id().as_str();
        let reservation = manager
            .sessions
            .reserve(TimelineKey::new(CLIENT_ID, room_id));
        let generation = reservation.generation();
        let session = TimelineSession::prepared(
            timeline,
            room.clone(),
            generation,
            timeline_item_id_scope(CLIENT_ID, room_id, generation.value()),
        );
        let (_, previous) = reservation
            .claim()
            .expect("receipt timeline claims")
            .install(session)
            .unwrap_or_else(|_| panic!("receipt timeline installs"));
        assert!(previous.is_empty());
        let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, room).timeline();

        Self {
            server,
            manager,
            room_timeline,
        }
    }
}

fn search_path() -> PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-active-receipts-{}.sqlite3",
        uuid::Uuid::new_v4()
    ))
}

fn fully_read_account_data(event_id: OwnedEventId) -> Raw<AnyRoomAccountDataEvent> {
    serde_json::from_value(json!({
        "type": "m.fully_read",
        "content": { "event_id": event_id }
    }))
    .expect("serialize m.fully_read account data")
}

fn marked_unread_account_data(unread: bool) -> Raw<AnyRoomAccountDataEvent> {
    serde_json::from_value(json!({
        "type": "m.marked_unread",
        "content": { "unread": unread }
    }))
    .expect("serialize m.marked_unread account data")
}

async fn requests_matching(server: &MatrixMockServer, fragment: &str) -> Vec<(String, Value)> {
    server
        .received_requests()
        .await
        .expect("mock server records requests")
        .into_iter()
        .filter(|request| request.url.path().contains(fragment))
        .map(|request| {
            (
                request.url.path().to_owned(),
                request
                    .body_json::<Value>()
                    .expect("request body is valid JSON"),
            )
        })
        .collect()
}

#[tokio::test]
async fn active_timeline_fully_read_marker_uses_sdk_ui() {
    let fixture = Fixture::new().await;
    Mock::given(method("POST"))
        .and(path_regex(READ_MARKERS_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&fixture.server)
        .await;

    fixture
        .manager
        .send_fully_read_marker(&fixture.room_timeline, "$active-fully-read:example.org")
        .await
        .expect("active fully-read marker succeeds");

    let requests = requests_matching(&fixture.server, "/read_markers").await;
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].1,
        json!({ "m.fully_read": "$active-fully-read:example.org" })
    );
}

#[tokio::test]
async fn send_fully_read_marker_rejects_synthetic_local_and_invalid_ids_on_both_paths() {
    let fixture = Fixture::new().await;

    for bad_id in ["$local:txn-123", "not-an-event-id", ""] {
        fixture
            .manager
            .send_fully_read_marker(&fixture.room_timeline, bad_id)
            .await
            .expect_err("active path must reject synthetic/invalid event ID");
        fixture
            .room_timeline
            .send_fully_read_marker(bad_id)
            .await
            .expect_err("fallback path must reject synthetic/invalid event ID");
    }

    assert!(
        requests_matching(&fixture.server, "/read_markers")
            .await
            .is_empty(),
        "rejected IDs must never hit the network"
    );
}

#[tokio::test]
async fn send_fully_read_marker_and_room_read_commands_reject_non_joined_rooms() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let invited = server
        .sync_room(
            &client,
            InvitedRoomBuilder::new(room_id!("!invited:example.org")),
        )
        .await;
    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, invited).timeline();

    manager
        .send_fully_read_marker(&room_timeline, "$event:example.org")
        .await
        .expect_err("invited room must reject send_fully_read_marker");
    room_timeline
        .send_fully_read_marker("$event:example.org")
        .await
        .expect_err("invited room fallback must reject send_fully_read_marker");
    manager
        .mark_room_as_read(&room_timeline, TimelineReceiptType::Private)
        .await
        .expect_err("invited room must reject mark_room_as_read");
    room_timeline
        .set_marked_unread(true)
        .await
        .expect_err("invited room must reject set_marked_unread");

    assert!(
        requests_matching(&server, "/read_markers").await.is_empty()
            && requests_matching(&server, "m.marked_unread")
                .await
                .is_empty(),
        "non-joined room commands must never send HTTP requests"
    );
}

#[tokio::test]
async fn send_fully_read_marker_rejects_thread_replies_on_active_and_fallback_paths() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!thread-reject:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let (room_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache available")
        .room(rid)
        .await
        .expect("room cache available");
    let (_, mut cache_updates) = room_cache.subscribe().await.expect("room cache subscribes");

    let peer = user_id!("@bob:example.org");
    let root_id = event_id!("$root:example.org");
    let reply_id = event_id!("$reply:example.org");
    let factory = EventFactory::new().room(rid).sender(peer);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(factory.text_msg("root").event_id(root_id))
                .add_timeline_event(
                    factory
                        .text_msg("reply")
                        .event_id(reply_id)
                        .in_thread(root_id, root_id),
                ),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), cache_updates.recv())
        .await
        .expect("event cache processes synced thread reply")
        .expect("cache channel open");

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, room.clone()).timeline();

    // Open active timeline first.
    let open = manager
        .open_timeline(CLIENT_ID, room.clone(), room.own_user_id().to_string())
        .await
        .expect("open live timeline");
    manager
        .send_fully_read_marker(&room_timeline, reply_id.as_str())
        .await
        .expect_err("active path must reject threaded reply");

    // Close active timeline and test fallback path.
    manager.close_timeline(CLIENT_ID, rid.as_str()).await;
    open.subscription.shutdown().await;
    manager
        .send_fully_read_marker(&room_timeline, reply_id.as_str())
        .await
        .expect_err("fallback path must reject threaded reply");

    assert!(
        requests_matching(&server, "/read_markers").await.is_empty(),
        "thread reply rejection must prevent any /read_markers write"
    );
}

#[tokio::test]
async fn send_fully_read_marker_deduplicates_and_enforces_monotonicity_on_fallback_and_active_paths()
 {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!monotonic:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let (room_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache available")
        .room(rid)
        .await
        .expect("room cache available");
    let (_, mut cache_updates) = room_cache.subscribe().await.expect("room cache subscribes");

    let peer = user_id!("@bob:example.org");
    let e1 = event_id!("$e1:example.org");
    let e2 = event_id!("$e2:example.org");
    let e3 = event_id!("$e3:example.org");
    let factory = EventFactory::new().room(rid).sender(peer);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(factory.text_msg("one").event_id(e1))
                .add_timeline_event(factory.text_msg("two").event_id(e2))
                .add_timeline_event(factory.text_msg("three").event_id(e3))
                .add_account_data(fully_read_account_data(e2.to_owned())),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), cache_updates.recv())
        .await
        .expect("event cache processes events")
        .expect("cache channel open");

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, room.clone()).timeline();

    // 1. Fallback path (no active session): equal ($e2) and older ($e1) are silent no-ops under AdvanceOnly.
    manager
        .send_fully_read_marker(&room_timeline, e2.as_str())
        .await
        .expect("equal marker deduplicates on fallback path");
    manager
        .send_fully_read_marker(&room_timeline, e1.as_str())
        .await
        .expect("older marker is suppressed under AdvanceOnly on fallback path");
    assert!(
        requests_matching(&server, "/read_markers").await.is_empty(),
        "fallback dedup + AdvanceOnly monotonicity must make zero HTTP calls"
    );

    // 2. Active path: equal ($e2) and older ($e1) are also suppressed under AdvanceOnly.
    let open = manager
        .open_timeline(CLIENT_ID, room.clone(), room.own_user_id().to_string())
        .await
        .expect("open live timeline");
    manager
        .send_fully_read_marker(&room_timeline, e2.as_str())
        .await
        .expect("equal marker deduplicates on active path");
    manager
        .send_fully_read_marker(&room_timeline, e1.as_str())
        .await
        .expect("older marker is suppressed under AdvanceOnly on active path");
    assert!(
        requests_matching(&server, "/read_markers").await.is_empty(),
        "active dedup + AdvanceOnly monotonicity must make zero HTTP calls"
    );

    // 3. ExplicitReposition allows moving backwards to $e1, and AdvanceOnly advances forward to $e3.
    Mock::given(method("POST"))
        .and(path_regex(READ_MARKERS_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(2)
        .mount(&server)
        .await;

    manager
        .send_fully_read_marker_with_mode(
            &room_timeline,
            e1.as_str(),
            FullyReadMarkerMode::ExplicitReposition,
        )
        .await
        .expect("ExplicitReposition allows moving backwards on active path");

    // Close timeline to test advancing forward on fallback path.
    manager.close_timeline(CLIENT_ID, rid.as_str()).await;
    open.subscription.shutdown().await;
    manager
        .send_fully_read_marker(&room_timeline, e3.as_str())
        .await
        .expect("AdvanceOnly advances forward to $e3 on fallback path");

    let bodies: Vec<Value> = requests_matching(&server, "/read_markers")
        .await
        .into_iter()
        .map(|(_, body)| body)
        .collect();
    assert_eq!(
        bodies,
        vec![
            json!({ "m.fully_read": e1.as_str() }),
            json!({ "m.fully_read": e3.as_str() }),
        ]
    );
}

#[tokio::test]
async fn advance_receipt_clears_marked_unread_for_main_timeline_and_tolerates_clear_error() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!clear-unread:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let (room_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache available")
        .room(rid)
        .await
        .expect("room cache available");
    let (_, mut cache_updates) = room_cache.subscribe().await.expect("room cache subscribes");

    let peer = user_id!("@bob:example.org");
    let m1 = event_id!("$m1:example.org");
    let m2 = event_id!("$m2:example.org");
    let factory = EventFactory::new().room(rid).sender(peer);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(factory.text_msg("first").event_id(m1))
                .add_timeline_event(factory.text_msg("second").event_id(m2))
                .add_account_data(marked_unread_account_data(true)),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), cache_updates.recv())
        .await
        .expect("event cache processes messages")
        .expect("cache channel open");
    assert!(room.is_marked_unread());

    Mock::given(method("POST"))
        .and(path_regex(SINGLE_RECEIPT_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(2)
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(MARKED_UNREAD_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(MARKED_UNREAD_PATH))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({
            "errcode": "M_UNKNOWN",
            "error": "transient error"
        })))
        .mount(&server)
        .await;

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let open = manager
        .open_timeline(CLIENT_ID, room.clone(), room.own_user_id().to_string())
        .await
        .expect("open room timeline");
    assert!(open.is_marked_unread);

    // First receipt succeeds and clears m.marked_unread (HTTP 200).
    manager
        .send_timeline_read_receipt(
            &open.view,
            open.generation,
            m1.as_str(),
            TimelineReceiptType::Private,
        )
        .await
        .expect("main receipt succeeds");

    // Second receipt hits HTTP 500 on m.marked_unread clear, but receipt itself still succeeds.
    manager
        .send_timeline_read_receipt(
            &open.view,
            open.generation,
            m2.as_str(),
            TimelineReceiptType::Private,
        )
        .await
        .expect("receipt succeeds even when m.marked_unread clear fails");

    let unread_puts = requests_matching(&server, "m.marked_unread").await;
    assert_eq!(unread_puts.len(), 2);
    assert_eq!(unread_puts[0].1, json!({ "unread": false }));
    assert_eq!(unread_puts[1].1, json!({ "unread": false }));

    let receipt_posts = requests_matching(&server, "/receipt/").await;
    assert_eq!(receipt_posts.len(), 2);
    assert!(receipt_posts[0].0.contains("/m.read.private/"));
    assert_eq!(receipt_posts[0].1, json!({ "thread_id": "main" }));

    manager.close_timeline(CLIENT_ID, rid.as_str()).await;
    open.subscription.shutdown().await;
}

#[tokio::test]
async fn mark_room_as_read_private_never_leaks_public_receipt_and_splits_thread_tail() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!mark-private:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let (room_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache available")
        .room(rid)
        .await
        .expect("room cache available");
    let (_, mut cache_updates) = room_cache.subscribe().await.expect("room cache subscribes");

    let peer = user_id!("@bob:example.org");
    let main_id = event_id!("$main-root:example.org");
    let reply_id = event_id!("$thread-reply:example.org");
    let factory = EventFactory::new().room(rid).sender(peer);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(factory.text_msg("main").event_id(main_id))
                .add_timeline_event(
                    factory
                        .text_msg("thread reply")
                        .event_id(reply_id)
                        .in_thread(main_id, main_id),
                )
                .add_account_data(marked_unread_account_data(true)),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), cache_updates.recv())
        .await
        .expect("event cache processes room events")
        .expect("cache channel open");

    Mock::given(method("POST"))
        .and(path_regex(READ_MARKERS_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(MARKED_UNREAD_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    // Room has NO open timeline session (closed sidebar room).
    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, room).timeline();

    manager
        .mark_room_as_read(&room_timeline, TimelineReceiptType::Private)
        .await
        .expect("private mark_room_as_read succeeds on closed room");

    let markers = requests_matching(&server, "/read_markers").await;
    assert_eq!(markers.len(), 1);
    assert_eq!(
        markers[0].1,
        json!({
            "m.fully_read": main_id.as_str(),
            "m.read.private": reply_id.as_str(),
        })
    );
    assert!(
        markers[0].1.get("m.read").is_none(),
        "private mark_room_as_read MUST NEVER leak public m.read"
    );

    let unread_puts = requests_matching(&server, "m.marked_unread").await;
    assert_eq!(unread_puts.len(), 1);
    assert_eq!(unread_puts[0].1, json!({ "unread": false }));
}

#[tokio::test]
async fn mark_room_as_read_public_and_empty_room_unread_clear_work_correctly() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!mark-public:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let (room_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache available")
        .room(rid)
        .await
        .expect("room cache available");
    let (_, mut cache_updates) = room_cache.subscribe().await.expect("room cache subscribes");

    let main_id = event_id!("$own-main:example.org");
    let own = room.own_user_id().to_owned();
    let factory = EventFactory::new().room(rid).sender(&own);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(factory.text_msg("own tail").event_id(main_id)),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), cache_updates.recv())
        .await
        .expect("event cache processes own tail event")
        .expect("cache channel open");

    Mock::given(method("POST"))
        .and(path_regex(READ_MARKERS_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, room).timeline();
    manager
        .mark_room_as_read(&room_timeline, TimelineReceiptType::Public)
        .await
        .expect("public mark_room_as_read succeeds");

    let markers = requests_matching(&server, "/read_markers").await;
    assert_eq!(markers.len(), 1);
    assert_eq!(
        markers[0].1,
        json!({
            "m.fully_read": main_id.as_str(),
            "m.read": main_id.as_str(),
        })
    );
    assert!(markers[0].1.get("m.read.private").is_none());

    // Empty room with m.marked_unread = true still clears m.marked_unread without /read_markers.
    let empty_rid = room_id!("!empty-unread:example.org");
    let empty_room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(empty_rid).add_account_data(marked_unread_account_data(true)),
        )
        .await;
    assert!(empty_room.is_marked_unread());

    Mock::given(method("PUT"))
        .and(path_regex(MARKED_UNREAD_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    let empty_timeline = RoomHandle::from_matrix_room(CLIENT_ID, empty_room).timeline();
    manager
        .mark_room_as_read(&empty_timeline, TimelineReceiptType::Private)
        .await
        .expect("empty room mark_room_as_read clears unread flag");

    let unread_puts = requests_matching(&server, "m.marked_unread").await;
    assert_eq!(unread_puts.len(), 1);
    assert_eq!(unread_puts[0].1, json!({ "unread": false }));
}

#[tokio::test]
async fn set_marked_unread_toggles_flag_without_touching_read_markers() {
    let fixture = Fixture::new().await;
    Mock::given(method("PUT"))
        .and(path_regex(MARKED_UNREAD_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&fixture.server)
        .await;

    fixture
        .room_timeline
        .set_marked_unread(true)
        .await
        .expect("set_marked_unread(true) succeeds");

    let unread_puts = requests_matching(&fixture.server, "m.marked_unread").await;
    assert_eq!(unread_puts.len(), 1);
    assert_eq!(unread_puts[0].1, json!({ "unread": true }));
    assert!(
        requests_matching(&fixture.server, "/read_markers")
            .await
            .is_empty(),
        "set_marked_unread must never write /read_markers"
    );
    assert!(
        requests_matching(&fixture.server, "/receipt/")
            .await
            .is_empty(),
        "set_marked_unread must never send read receipts"
    );
}

#[tokio::test]
async fn open_timeline_exposes_persisted_fully_read_and_marked_unread_only_for_room_scope() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!open-read-state:example.org");
    let root_id = event_id!("$persisted-root:example.org");
    let room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_account_data(fully_read_account_data(root_id.to_owned()))
                .add_account_data(marked_unread_account_data(true)),
        )
        .await;
    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );

    let room_open = manager
        .open_timeline(CLIENT_ID, room.clone(), room.own_user_id().to_string())
        .await
        .expect("room timeline opens");
    assert_eq!(
        room_open.fully_read_event_id.as_deref(),
        Some(root_id.as_str())
    );
    assert!(room_open.is_marked_unread);

    let thread_open = manager
        .open_scoped_timeline(
            CLIENT_ID,
            room.clone(),
            room.own_user_id().to_string(),
            TimelineScope::Thread {
                root_event_id: root_id.to_string(),
            },
            room_open.generation,
        )
        .await
        .expect("thread timeline opens");
    assert_eq!(thread_open.fully_read_event_id, None);
    assert!(!thread_open.is_marked_unread);

    manager.close_timeline(CLIENT_ID, rid.as_str()).await;
    thread_open.subscription.shutdown().await;
    room_open.subscription.shutdown().await;
}

#[tokio::test]
async fn mark_room_as_read_omits_fully_read_when_cache_holds_only_a_thread_reply() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!thread-only-cache:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let (room_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache available")
        .room(rid)
        .await
        .expect("room cache available");
    let (_, mut cache_updates) = room_cache.subscribe().await.expect("room cache subscribes");

    let peer = user_id!("@bob:example.org");
    let root_id = event_id!("$external-root:example.org");
    let reply_id = event_id!("$only-thread-reply:example.org");
    let factory = EventFactory::new().room(rid).sender(peer);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(
                    factory
                        .text_msg("only threaded reply in cache")
                        .event_id(reply_id)
                        .in_thread(root_id, root_id),
                )
                .add_account_data(marked_unread_account_data(true)),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), cache_updates.recv())
        .await
        .expect("event cache processes threaded reply")
        .expect("cache channel open");

    Mock::given(method("POST"))
        .and(path_regex(READ_MARKERS_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(MARKED_UNREAD_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, room).timeline();
    manager
        .mark_room_as_read(&room_timeline, TimelineReceiptType::Private)
        .await
        .expect("mark_room_as_read succeeds when cache only has a thread reply");

    let markers = requests_matching(&server, "/read_markers").await;
    assert_eq!(markers.len(), 1);
    assert_eq!(
        markers[0].1,
        json!({ "m.read.private": reply_id.as_str() }),
        "m.fully_read MUST be omitted rather than pointing at a threaded reply"
    );
    assert!(markers[0].1.get("m.fully_read").is_none());
    assert!(markers[0].1.get("m.read").is_none());

    let unread_puts = requests_matching(&server, "m.marked_unread").await;
    assert_eq!(unread_puts.len(), 1);
    assert_eq!(unread_puts[0].1, json!({ "unread": false }));
}

#[tokio::test]
async fn mark_room_as_read_omits_redundant_fully_read_when_already_equal() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!equal-fully-read:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let (room_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache available")
        .room(rid)
        .await
        .expect("room cache available");
    let (_, mut cache_updates) = room_cache.subscribe().await.expect("room cache subscribes");

    let peer = user_id!("@bob:example.org");
    let main_id = event_id!("$already-read-main:example.org");
    let factory = EventFactory::new().room(rid).sender(peer);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(factory.text_msg("main").event_id(main_id))
                .add_account_data(fully_read_account_data(main_id.to_owned()))
                .add_account_data(marked_unread_account_data(true)),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), cache_updates.recv())
        .await
        .expect("event cache processes main event")
        .expect("cache channel open");

    Mock::given(method("POST"))
        .and(path_regex(READ_MARKERS_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(MARKED_UNREAD_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, room).timeline();
    manager
        .mark_room_as_read(&room_timeline, TimelineReceiptType::Private)
        .await
        .expect("mark_room_as_read succeeds when m.fully_read is already equal");

    let markers = requests_matching(&server, "/read_markers").await;
    assert_eq!(markers.len(), 1);
    assert_eq!(
        markers[0].1,
        json!({ "m.read.private": main_id.as_str() }),
        "equal m.fully_read should be omitted rather than redundantly re-sent"
    );
    assert!(markers[0].1.get("m.fully_read").is_none());

    let unread_puts = requests_matching(&server, "m.marked_unread").await;
    assert_eq!(unread_puts.len(), 1);
    assert_eq!(unread_puts[0].1, json!({ "unread": false }));
}
