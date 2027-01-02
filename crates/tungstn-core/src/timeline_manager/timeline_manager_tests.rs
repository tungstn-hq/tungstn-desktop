use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use matrix_sdk::{
    Room as MatrixRoom,
    ruma::{event_id, events::room::message::RoomMessageEventContent, room_id},
    send_queue::{LocalEchoContent, RoomSendQueueUpdate},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_ui::timeline::TimelineBuilder;
use tokio::time::timeout;

use crate::{event_bus::EventBus, search::SearchIndexService};

use super::{
    TimelineManager, generation_registry::TimelineKey, paginate_room_backwards_skipping_hidden,
    sdk_adapter::SdkVisibleEventSnapshot, session::TimelineSession, timeline_item_id_scope,
};

fn test_timeline_manager(name: &str) -> TimelineManager {
    let path = std::env::temp_dir().join(format!(
        "tungstn-timeline-manager-{name}-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(path).expect("open test search index")),
    )
}

async fn replacement_timeline_without_local_echo(
    mock: &MatrixMockServer,
    client: &matrix_sdk::Client,
) -> Arc<matrix_sdk_ui::timeline::Timeline> {
    let replacement_room = mock
        .sync_joined_room(client, room_id!("!replacement:example.com"))
        .await;
    Arc::new(
        TimelineBuilder::new(&replacement_room)
            .build()
            .await
            .expect("replacement timeline builds"),
    )
}

fn install_replacement_entry(
    manager: &TimelineManager,
    client_id: &str,
    room: MatrixRoom,
    timeline: Arc<matrix_sdk_ui::timeline::Timeline>,
) {
    let room_id = room.room_id().to_string();
    let key = TimelineKey::new(client_id, &room_id);
    let reservation = manager.sessions.reserve(key);
    let generation = reservation.generation();
    let session = TimelineSession::prepared(
        timeline,
        room,
        generation,
        timeline_item_id_scope(client_id, &room_id, generation.value()),
    );
    let installed = reservation
        .claim()
        .expect("replacement session claims")
        .install(session);
    assert!(installed.is_ok(), "replacement session installs");
}

async fn queue_wedged_text(mock: &MatrixMockServer, room: &MatrixRoom, body: &str) -> String {
    let queue = room.send_queue();
    let (local_echoes, mut updates) = queue.subscribe().await.expect("subscribe send queue");
    assert!(local_echoes.is_empty());

    mock.mock_room_state_encryption().plain().mount().await;
    mock.mock_room_send()
        .error_too_large()
        .mock_once()
        .mount()
        .await;

    queue
        .send(RoomMessageEventContent::text_plain(body).into())
        .await
        .expect("queue local echo");

    let transaction_id = match timeout(Duration::from_secs(1), updates.recv())
        .await
        .expect("new local echo")
    {
        Ok(RoomSendQueueUpdate::NewLocalEvent(local_echo)) => {
            assert!(matches!(
                local_echo.content,
                LocalEchoContent::Event {
                    send_error: None,
                    ..
                }
            ));
            local_echo.transaction_id.to_string()
        }
        Ok(other) => panic!("expected new local echo, got {other:?}"),
        Err(error) => panic!("send queue update receiver failed: {error}"),
    };

    match timeout(Duration::from_secs(10), updates.recv())
        .await
        .expect("send error")
    {
        Ok(RoomSendQueueUpdate::SendError {
            transaction_id: error_transaction_id,
            is_recoverable,
            ..
        }) => {
            assert_eq!(error_transaction_id.as_str(), transaction_id);
            assert!(!is_recoverable);
        }
        Ok(other) => panic!("expected send error, got {other:?}"),
        Err(error) => panic!("send queue update receiver failed: {error}"),
    }

    let (local_echoes, _) = queue.subscribe().await.expect("subscribe send queue");
    assert!(local_echoes.iter().any(|local_echo| {
        local_echo.transaction_id.as_str() == transaction_id
            && matches!(
                &local_echo.content,
                LocalEchoContent::Event {
                    send_error: Some(_),
                    ..
                }
            )
    }));

    transaction_id
}

async fn queue_pending_text(room: &MatrixRoom, body: &str) -> String {
    let queue = room.send_queue();
    queue.set_enabled(false);

    let (local_echoes, mut updates) = queue.subscribe().await.expect("subscribe send queue");
    assert!(local_echoes.is_empty());

    queue
        .send(RoomMessageEventContent::text_plain(body).into())
        .await
        .expect("queue local echo");

    match timeout(Duration::from_secs(1), updates.recv())
        .await
        .expect("new local echo")
    {
        Ok(RoomSendQueueUpdate::NewLocalEvent(local_echo)) => {
            assert!(matches!(
                local_echo.content,
                LocalEchoContent::Event {
                    send_error: None,
                    ..
                }
            ));
            local_echo.transaction_id.to_string()
        }
        Ok(other) => panic!("expected new local echo, got {other:?}"),
        Err(error) => panic!("send queue update receiver failed: {error}"),
    }
}

#[tokio::test]
async fn retry_local_message_uses_send_queue_after_timeline_replacement() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!retry:example.com"))
        .await;
    let transaction_id = queue_wedged_text(&mock, &room, "retry me").await;

    let manager = test_timeline_manager("retry-replacement");
    let replacement_timeline = replacement_timeline_without_local_echo(&mock, &client).await;
    install_replacement_entry(&manager, "client-1", room.clone(), replacement_timeline);

    let (_, mut updates) = room
        .send_queue()
        .subscribe()
        .await
        .expect("subscribe send queue");

    manager
        .retry_local_message("client-1", room.room_id().as_str(), &transaction_id)
        .await
        .expect("retry resolves through room send queue");

    match timeout(Duration::from_secs(1), updates.recv())
        .await
        .expect("retry event")
    {
        Ok(RoomSendQueueUpdate::RetryEvent {
            transaction_id: retry_transaction_id,
        }) => assert_eq!(retry_transaction_id.as_str(), transaction_id),
        Ok(other) => panic!("expected retry event, got {other:?}"),
        Err(error) => panic!("send queue update receiver failed: {error}"),
    }
}

#[tokio::test]
async fn retry_local_message_reenables_pending_send_queue_entry() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!retry-pending:example.com"))
        .await;
    let transaction_id = queue_pending_text(&room, "retry pending").await;
    let queue = room.send_queue();
    assert!(!queue.is_enabled());

    mock.mock_room_state_encryption().plain().mount().await;
    mock.mock_room_send()
        .ok(event_id!("$retry-pending"))
        .mock_once()
        .mount()
        .await;

    let manager = test_timeline_manager("retry-pending");
    let replacement_timeline = replacement_timeline_without_local_echo(&mock, &client).await;
    install_replacement_entry(&manager, "client-1", room.clone(), replacement_timeline);

    let (_, mut updates) = queue.subscribe().await.expect("subscribe send queue");

    manager
        .retry_local_message("client-1", room.room_id().as_str(), &transaction_id)
        .await
        .expect("retry resolves through room send queue");
    assert!(queue.is_enabled());

    let mut saw_retry = false;
    let mut saw_sent = false;
    for _ in 0..3 {
        match timeout(Duration::from_secs(1), updates.recv())
            .await
            .expect("send queue update")
        {
            Ok(RoomSendQueueUpdate::RetryEvent {
                transaction_id: retry_transaction_id,
            }) if retry_transaction_id.as_str() == transaction_id => saw_retry = true,
            Ok(RoomSendQueueUpdate::SentEvent {
                transaction_id: sent_transaction_id,
                ..
            }) if sent_transaction_id.as_str() == transaction_id => {
                saw_sent = true;
                break;
            }
            Ok(_) => {}
            Err(error) => panic!("send queue update receiver failed: {error}"),
        }
    }

    assert!(saw_retry);
    assert!(saw_sent);
}

#[tokio::test]
async fn discard_local_message_uses_send_queue_after_timeline_replacement() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!discard:example.com"))
        .await;
    let transaction_id = queue_pending_text(&room, "discard me").await;

    let manager = test_timeline_manager("discard-replacement");
    let replacement_timeline = replacement_timeline_without_local_echo(&mock, &client).await;
    install_replacement_entry(&manager, "client-1", room.clone(), replacement_timeline);

    let (local_echoes, mut updates) = room
        .send_queue()
        .subscribe()
        .await
        .expect("subscribe send queue");
    assert!(
        local_echoes
            .iter()
            .any(|local_echo| local_echo.transaction_id.as_str() == transaction_id)
    );

    manager
        .discard_local_message("client-1", room.room_id().as_str(), &transaction_id)
        .await
        .expect("discard resolves through room send queue");

    match timeout(Duration::from_secs(1), updates.recv())
        .await
        .expect("cancelled event")
    {
        Ok(RoomSendQueueUpdate::CancelledLocalEvent {
            transaction_id: cancelled_transaction_id,
        }) => assert_eq!(cancelled_transaction_id.as_str(), transaction_id),
        Ok(other) => panic!("expected cancelled event, got {other:?}"),
        Err(error) => panic!("send queue update receiver failed: {error}"),
    }

    let (local_echoes, _) = room
        .send_queue()
        .subscribe()
        .await
        .expect("subscribe send queue");
    assert!(
        !local_echoes
            .iter()
            .any(|local_echo| local_echo.transaction_id.as_str() == transaction_id)
    );
}

#[tokio::test]
async fn room_backward_pagination_skips_hidden_only_pages_until_older_visible_event_appears() {
    let before: HashSet<String> = ["$e1".to_owned(), "$e2".to_owned()].into_iter().collect();
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_for_page = calls.clone();
    let calls_for_visible = calls.clone();

    let outcome = paginate_room_backwards_skipping_hidden(
        &before,
        0,
        8,
        Duration::from_secs(5),
        false,
        false,
        |_attempt| {
            let calls = calls_for_page.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(false)
            }
        },
        || {
            let calls = calls_for_visible.clone();
            async move {
                match calls.load(Ordering::SeqCst) {
                    // Page 1: only 20 hidden m.call.member events added.
                    1 => SdkVisibleEventSnapshot {
                        visible_event_ids: vec!["$e1".to_owned(), "$e2".to_owned()],
                        hidden_event_count: 20,
                    },
                    // Page 2: 20 more hidden events + unrelated live append at tail must not stop paging.
                    2 => SdkVisibleEventSnapshot {
                        visible_event_ids: vec![
                            "$e1".to_owned(),
                            "$e2".to_owned(),
                            "$live".to_owned(),
                        ],
                        hidden_event_count: 40,
                    },
                    // Page 3: genuinely older visible event appears before $e1.
                    _ => SdkVisibleEventSnapshot {
                        visible_event_ids: vec![
                            "$older".to_owned(),
                            "$e1".to_owned(),
                            "$e2".to_owned(),
                            "$live".to_owned(),
                        ],
                        hidden_event_count: 40,
                    },
                }
            }
        },
    )
    .await
    .expect("pagination succeeds");

    assert!(!outcome.hit_boundary);
    assert_eq!(outcome.visible_items_added, 1);
    assert!(!outcome.scan_budget_exhausted);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn room_backward_pagination_stops_on_boundary_empty_page_or_attempt_cap() {
    let before: HashSet<String> = ["$e1".to_owned()].into_iter().collect();

    // Stops immediately when hit_boundary is true, even with 0 visible additions.
    let boundary_calls = Arc::new(AtomicUsize::new(0));
    let boundary_calls_inner = boundary_calls.clone();
    let boundary_calls_snap = boundary_calls.clone();
    let outcome = paginate_room_backwards_skipping_hidden(
        &before,
        0,
        8,
        Duration::from_secs(5),
        false,
        false,
        |_attempt| {
            let calls = boundary_calls_inner.clone();
            async move {
                let attempt = calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(attempt == 2)
            }
        },
        || {
            let calls = boundary_calls_snap.clone();
            async move {
                SdkVisibleEventSnapshot {
                    visible_event_ids: vec!["$e1".to_owned()],
                    hidden_event_count: calls.load(Ordering::SeqCst) * 20,
                }
            }
        },
    )
    .await
    .expect("boundary pagination succeeds");

    assert!(outcome.hit_boundary);
    assert_eq!(outcome.visible_items_added, 0);
    assert!(!outcome.scan_budget_exhausted);
    assert_eq!(boundary_calls.load(Ordering::SeqCst), 2);

    // Stops after 1 call in non-live mode if the server returned an empty chunk,
    // without falsely reporting scan_budget_exhausted.
    let empty_calls = Arc::new(AtomicUsize::new(0));
    let empty_calls_inner = empty_calls.clone();
    let outcome = paginate_room_backwards_skipping_hidden(
        &before,
        0,
        8,
        Duration::from_secs(5),
        false,
        false,
        |_attempt| {
            let calls = empty_calls_inner.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(false)
            }
        },
        || async {
            SdkVisibleEventSnapshot {
                visible_event_ids: vec!["$e1".to_owned()],
                hidden_event_count: 0,
            }
        },
    )
    .await
    .expect("empty page pagination succeeds");

    assert!(!outcome.hit_boundary);
    assert_eq!(outcome.visible_items_added, 0);
    assert!(!outcome.scan_budget_exhausted);
    assert_eq!(empty_calls.load(Ordering::SeqCst), 1);

    // Retries up to max_attempts in live mode when event_filter drops all fetched events,
    // reporting scan_budget_exhausted = true.
    let filtered_calls = Arc::new(AtomicUsize::new(0));
    let filtered_calls_inner = filtered_calls.clone();
    let outcome = paginate_room_backwards_skipping_hidden(
        &before,
        0,
        4,
        Duration::from_secs(5),
        true,
        false,
        |_attempt| {
            let calls = filtered_calls_inner.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(false)
            }
        },
        || async {
            SdkVisibleEventSnapshot {
                visible_event_ids: vec!["$e1".to_owned()],
                hidden_event_count: 0,
            }
        },
    )
    .await
    .expect("filtered-only live pagination succeeds");

    assert!(!outcome.hit_boundary);
    assert_eq!(outcome.visible_items_added, 0);
    assert!(outcome.scan_budget_exhausted);
    assert_eq!(filtered_calls.load(Ordering::SeqCst), 4);

    // Stops cleanly at max_attempts when every page adds only hidden events.
    let cap_calls = Arc::new(AtomicUsize::new(0));
    let cap_calls_inner = cap_calls.clone();
    let cap_calls_snap = cap_calls.clone();
    let outcome = paginate_room_backwards_skipping_hidden(
        &before,
        0,
        5,
        Duration::from_secs(5),
        false,
        false,
        |_attempt| {
            let calls = cap_calls_inner.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(false)
            }
        },
        || {
            let calls = cap_calls_snap.clone();
            async move {
                SdkVisibleEventSnapshot {
                    visible_event_ids: vec!["$e1".to_owned()],
                    hidden_event_count: calls.load(Ordering::SeqCst) * 20,
                }
            }
        },
    )
    .await
    .expect("capped pagination succeeds");

    assert!(!outcome.hit_boundary);
    assert_eq!(outcome.visible_items_added, 0);
    assert!(outcome.scan_budget_exhausted);
    assert_eq!(cap_calls.load(Ordering::SeqCst), 5);

    // When revealing skipped cached items (has_skipped_cached_items = true),
    // exhausting the single reveal step must NOT report scan_budget_exhausted.
    let skipped_calls = Arc::new(AtomicUsize::new(0));
    let skipped_calls_inner = skipped_calls.clone();
    let skipped_calls_snap = skipped_calls.clone();
    let outcome = paginate_room_backwards_skipping_hidden(
        &before,
        0,
        1,
        Duration::from_secs(5),
        false,
        true,
        |_attempt| {
            let calls = skipped_calls_inner.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(false)
            }
        },
        || {
            let calls = skipped_calls_snap.clone();
            async move {
                SdkVisibleEventSnapshot {
                    visible_event_ids: vec!["$e1".to_owned()],
                    hidden_event_count: calls.load(Ordering::SeqCst) * 20,
                }
            }
        },
    )
    .await
    .expect("skipped cached pagination succeeds");

    assert!(!outcome.hit_boundary);
    assert_eq!(outcome.visible_items_added, 0);
    assert!(!outcome.scan_budget_exhausted);
    assert_eq!(skipped_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn room_backward_pagination_enforces_wall_clock_deadline_after_first_attempt() {
    let before: HashSet<String> = ["$e1".to_owned()].into_iter().collect();
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_inner = calls.clone();

    // Even when attempt 0 exceeds the 400ms ViewportFill wall budget, attempt 0 runs
    // to guarantee forward progress, and attempt 1 is skipped with scan_budget_exhausted.
    let outcome = paginate_room_backwards_skipping_hidden(
        &before,
        0,
        4,
        Duration::from_millis(400),
        true,
        false,
        |_attempt| {
            let calls = calls_inner.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(450)).await;
                Ok(false)
            }
        },
        || async {
            SdkVisibleEventSnapshot {
                visible_event_ids: vec!["$e1".to_owned()],
                hidden_event_count: 0,
            }
        },
    )
    .await
    .expect("deadline-capped pagination succeeds");

    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(!outcome.hit_boundary);
    assert_eq!(outcome.visible_items_added, 0);
    assert!(outcome.scan_budget_exhausted);
}

#[tokio::test]
async fn open_timeline_does_not_block_on_slow_fetch_members_and_cancels_on_close() {
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!slow-members:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let own = room.own_user_id().to_owned();

    // Stall GET /members for 5 seconds; open_timeline and close must both
    // complete promptly without waiting on it.
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/members$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_secs(5))
                .set_body_json(serde_json::json!({ "chunk": [] })),
        )
        .mount(server.server())
        .await;

    let manager = test_timeline_manager("non-blocking-open");
    let opened = timeout(
        Duration::from_secs(2),
        manager.open_timeline("client-1", room.clone(), own.to_string()),
    )
    .await
    .expect("open_timeline must not block on slow /members")
    .expect("open_timeline succeeds");
    assert!(
        !room.are_members_synced(),
        "open_timeline returned before background /members completed"
    );

    timeout(Duration::from_secs(2), opened.subscription.shutdown())
        .await
        .expect("subscription shutdown aborts and joins background fetch_members without waiting");
}

#[tokio::test]
async fn members_synced_refreshes_read_receipts_and_embedded_reply_and_thread_profiles() {
    use matrix_sdk::ruma::{
        MilliSecondsSinceUnixEpoch,
        events::{
            receipt::{ReceiptThread, ReceiptType},
            room::member::MembershipState,
        },
        mxc_uri, uint, user_id,
    };
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

    use crate::{
        event_bus::AppEvent,
        timeline::{TimelineDiff, TimelineItemData, TimelineReplyDetails},
    };

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!members-synced:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let own = room.own_user_id().to_owned();
    let bob = user_id!("@bob:example.org");
    let carol = user_id!("@carol:example.org");
    let dave = user_id!("@dave:example.org");

    let ev_target = event_id!("$target:example.org");
    let ev_reply = event_id!("$reply:example.org");
    let ev_thread_root = event_id!("$thread_root:example.org");
    let ev_thread_reply = event_id!("$thread_reply:example.org");

    let f = EventFactory::new().room(rid);
    let receipt = f
        .read_receipts()
        .add_with_timestamp(
            ev_reply,
            carol,
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(MilliSecondsSinceUnixEpoch(uint!(2_000))),
        )
        .into_event();

    // Sync messages and read receipt WITHOUT member state events for bob, carol, or dave.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(f.text_msg("original").sender(bob).event_id(ev_target))
                .add_timeline_event(
                    f.text_msg("replying to bob")
                        .sender(&own)
                        .reply_to(ev_target)
                        .event_id(ev_reply),
                )
                .add_timeline_event(
                    f.text_msg("thread root")
                        .sender(&own)
                        .event_id(ev_thread_root),
                )
                .add_timeline_event(
                    f.text_msg("latest thread reply")
                        .sender(dave)
                        .in_thread(ev_thread_root, ev_thread_root)
                        .event_id(ev_thread_reply),
                )
                .add_receipt(receipt),
        )
        .await;

    // Background fetch_members will load bob, carol, and dave from /members.
    server
        .mock_get_members()
        .ok(vec![
            f.member(bob)
                .membership(MembershipState::Join)
                .display_name("Bob")
                .avatar_url(mxc_uri!("mxc://example.org/bob"))
                .into_raw(),
            f.member(carol)
                .membership(MembershipState::Join)
                .display_name("Carol")
                .avatar_url(mxc_uri!("mxc://example.org/carol"))
                .into_raw(),
            f.member(dave)
                .membership(MembershipState::Join)
                .display_name("Dave")
                .avatar_url(mxc_uri!("mxc://example.org/dave"))
                .into_raw(),
        ])
        .mount()
        .await;

    let events = Arc::new(EventBus::new());
    let mut bus_rx = events.subscribe();
    let search_path = std::env::temp_dir().join(format!(
        "tungstn-members-synced-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let manager = TimelineManager::new(
        events,
        Arc::new(SearchIndexService::open(search_path).expect("search index opens")),
    );

    let opened = manager
        .open_timeline("client-1", room.clone(), own.to_string())
        .await
        .expect("open timeline");

    // Initial snapshot has unresolved fallback profiles because /members is
    // spawned only after initial projection completes.
    let initial_receipt = opened
        .read_receipts
        .get(ev_reply.as_str())
        .expect("carol receipt present initially");
    assert_eq!(initial_receipt.readers.len(), 1);
    assert_eq!(initial_receipt.readers[0].user_id, carol.as_str());
    assert_eq!(initial_receipt.readers[0].display_name, None);
    assert_eq!(initial_receipt.readers[0].avatar_url, None);

    let initial_reply = opened
        .initial_items
        .iter()
        .find_map(|item| match item {
            TimelineItemData::Event { event }
                if event.remote_event_id.as_deref() == Some(ev_reply.as_str()) =>
            {
                Some(event)
            }
            _ => None,
        })
        .expect("reply event present initially");
    let Some(TimelineReplyDetails::Ready {
        event: initial_embedded_reply,
    }) = initial_reply.reply_details.as_ref()
    else {
        panic!(
            "expected ready embedded reply details initially, got {:?}",
            initial_reply.reply_details
        );
    };
    assert_eq!(initial_embedded_reply.sender_name, bob.as_str());
    assert_eq!(initial_embedded_reply.sender_avatar_url, None);

    let initial_root = opened
        .initial_items
        .iter()
        .find_map(|item| match item {
            TimelineItemData::Event { event }
                if event.remote_event_id.as_deref() == Some(ev_thread_root.as_str()) =>
            {
                Some(event)
            }
            _ => None,
        })
        .expect("thread root event present initially");
    let Some(TimelineReplyDetails::Ready {
        event: initial_thread_latest,
    }) = initial_root.latest_thread_reply.as_ref()
    else {
        panic!(
            "expected ready latest_thread_reply initially, got {:?}",
            initial_root.latest_thread_reply
        );
    };
    assert_eq!(initial_thread_latest.sender_name, dave.as_str());
    assert_eq!(initial_thread_latest.sender_avatar_url, None);

    // Wait for ProjectionControl::MembersSynced to refresh read receipts AND
    // embedded reply / latest_thread_reply sender profiles.
    let mut receipt_resolved = false;
    let mut reply_resolved = false;
    let mut thread_latest_resolved = false;
    timeout(Duration::from_secs(5), async {
        while !(receipt_resolved && reply_resolved && thread_latest_resolved) {
            match bus_rx.recv().await {
                Ok(AppEvent::TimelineReadReceiptsUpdated { updates, .. }) => {
                    for delta in updates {
                        if delta.event_id == ev_reply.as_str()
                            && let Some(receipts) = delta.receipts
                            && let Some(reader) = receipts
                                .readers
                                .iter()
                                .find(|r| r.user_id == carol.as_str())
                            && reader.display_name.as_deref() == Some("Carol")
                            && reader.avatar_url.as_deref() == Some("mxc://example.org/carol")
                        {
                            receipt_resolved = true;
                        }
                    }
                }
                Ok(AppEvent::TimelineUpdate { diffs, .. }) => {
                    let inspect_item =
                        |item: &TimelineItemData,
                         reply_resolved: &mut bool,
                         thread_latest_resolved: &mut bool| {
                            let TimelineItemData::Event { event } = item else {
                                return;
                            };
                            if event.remote_event_id.as_deref() == Some(ev_reply.as_str())
                                && let Some(TimelineReplyDetails::Ready { event: embedded }) =
                                    event.reply_details.as_ref()
                                && embedded.sender_name == "Bob"
                                && embedded.sender_avatar_url.as_deref()
                                    == Some("mxc://example.org/bob")
                            {
                                *reply_resolved = true;
                            }
                            if event.remote_event_id.as_deref() == Some(ev_thread_root.as_str())
                                && let Some(TimelineReplyDetails::Ready { event: embedded }) =
                                    event.latest_thread_reply.as_ref()
                                && embedded.sender_name == "Dave"
                                && embedded.sender_avatar_url.as_deref()
                                    == Some("mxc://example.org/dave")
                            {
                                *thread_latest_resolved = true;
                            }
                        };
                    for diff in &diffs {
                        match diff {
                            TimelineDiff::Set { value, .. }
                            | TimelineDiff::Insert { value, .. }
                            | TimelineDiff::PushBack { value }
                            | TimelineDiff::PushFront { value } => {
                                inspect_item(
                                    value,
                                    &mut reply_resolved,
                                    &mut thread_latest_resolved,
                                );
                            }
                            TimelineDiff::Append { values } | TimelineDiff::Reset { values } => {
                                for value in values {
                                    inspect_item(
                                        value,
                                        &mut reply_resolved,
                                        &mut thread_latest_resolved,
                                    );
                                }
                            }
                            _ => {}
                        }
                    }
                }
                Ok(_) => {}
                Err(error) => panic!("event bus closed unexpectedly: {error}"),
            }
        }
    })
    .await
    .expect(
        "MembersSynced refreshed read receipt, embedded reply, and latest_thread_reply profiles",
    );

    opened.subscription.shutdown().await;
}

#[tokio::test]
async fn include_events_false_skips_initial_events_while_true_preserves_them() {
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use crate::room::RoomHandle;

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!include-events:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let own = room.own_user_id().to_owned();
    let ev = event_id!("$msg1:example.org");

    let f = EventFactory::new().room(rid);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_timeline_event(f.text_msg("hello items only").sender(&own).event_id(ev)),
        )
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/members$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "chunk": [] })))
        .mount(server.server())
        .await;

    let manager = test_timeline_manager("include-events");
    let handle = RoomHandle::from_matrix_room("client-1", room.clone());

    // Unencrypted room (!has_index()) with include_events = false skips
    // initial_events while preserving initial_items.
    let res_items_only = manager.reserve_timeline("client-1", rid.as_str());
    let opened_items_only = manager
        .open_reserved_timeline_with_options_and_events(
            res_items_only,
            RoomHandle::from_matrix_room("client-1", room.clone()),
            false,
            false,
        )
        .await
        .expect("open with include_events = false");
    assert!(opened_items_only.initial_events.is_empty());
    assert!(opened_items_only.initial_items.iter().any(|item| matches!(
        item,
        crate::timeline::TimelineItemData::Event { event }
            if event.remote_event_id.as_deref() == Some(ev.as_str())
    )));
    opened_items_only.subscription.shutdown().await;

    // Default open_reserved_timeline_with_options delegates with
    // include_events = true and preserves opened.initial_events.
    let res_with_events = manager.reserve_timeline("client-1", rid.as_str());
    let opened_with_events = manager
        .open_reserved_timeline_with_options(res_with_events, handle, false)
        .await
        .expect("open with include_events = true");
    assert_eq!(opened_with_events.initial_events.len(), 1);
    assert_eq!(
        opened_with_events.initial_events[0]
            .remote_event_id
            .as_deref(),
        Some(ev.as_str())
    );
    opened_with_events.subscription.shutdown().await;
}

#[tokio::test]
async fn include_events_false_still_indexes_encrypted_room_initial_events() {
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use crate::{room::RoomHandle, search::SearchScope};

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!encrypted-items-only:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let own = room.own_user_id().to_owned();
    let ev = event_id!("$enc-msg:example.org");

    let f = EventFactory::new().room(rid).sender(&own);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_state_event(f.room_encryption())
                .add_timeline_event(
                    f.text_msg("indexed encrypted needle")
                        .sender(&own)
                        .event_id(ev),
                ),
        )
        .await;
    assert!(room.encryption_state().is_encrypted());
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/members$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "chunk": [] })))
        .mount(server.server())
        .await;

    let search_path = std::env::temp_dir().join(format!(
        "tungstn-encrypted-items-only-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let search = Arc::new(SearchIndexService::open(search_path).expect("open search index"));
    let manager = TimelineManager::new(Arc::new(EventBus::new()), search.clone());

    let reservation = manager.reserve_timeline("client-1", rid.as_str());
    let opened = manager
        .open_reserved_timeline_with_options_and_events(
            reservation,
            RoomHandle::from_matrix_room("client-1", room),
            false,
            false,
        )
        .await
        .expect("open encrypted timeline with include_events = false");
    assert!(opened.initial_events.is_empty());
    assert!(opened.initial_items.iter().any(|item| matches!(
        item,
        crate::timeline::TimelineItemData::Event { event }
            if event.remote_event_id.as_deref() == Some(ev.as_str())
    )));

    opened.subscription.shutdown().await;
    manager
        .shutdown_indexing()
        .await
        .expect("search index worker drains");

    let results = search
        .search(
            "client-1".to_owned(),
            "indexed encrypted needle".to_owned(),
            SearchScope::Room {
                room_id: rid.to_string(),
            },
            10,
        )
        .await
        .expect("search encrypted index");
    assert_eq!(results.results.len(), 1);
    assert_eq!(results.results[0].event_id, ev.as_str());
}

#[tokio::test]
async fn warm_room_intent_is_local_only_extracts_avatars_and_never_touches_generation_registry() {
    use matrix_sdk::ruma::{OwnedMxcUri, OwnedUserId, events::room::member::MembershipState};
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use crate::room::RoomHandle;

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!intent-local:example.org");
    let room = server.sync_joined_room(&client, rid).await;

    let f = EventFactory::new().room(rid);
    let mut builder = JoinedRoomBuilder::new(rid);
    // Sync 14 distinct senders (15 messages with 1 duplicate sender) to verify
    // the 12-avatar cap and deduplication purely from local synced profiles.
    for i in 0..14u32 {
        let user: OwnedUserId = format!("@user{i}:example.org").try_into().expect("user id");
        let mxc: OwnedMxcUri = format!("mxc://example.org/avatar-{i}").into();
        let event_id: matrix_sdk::ruma::OwnedEventId =
            format!("$ev-{i}:example.org").try_into().expect("event id");
        builder = builder
            .add_state_event(
                f.member(&user)
                    .membership(MembershipState::Join)
                    .display_name(format!("User {i}"))
                    .avatar_url(mxc),
            )
            .add_timeline_event(
                f.text_msg(format!("msg {i}"))
                    .sender(&user)
                    .event_id(event_id),
            );
    }
    // Repeat the latest sender to ensure deduplication keeps distinct URLs.
    let latest_user: OwnedUserId = "@user13:example.org".try_into().expect("user id");
    builder = builder.add_timeline_event(
        f.text_msg("duplicate sender")
            .sender(&latest_user)
            .event_id(event_id!("$ev-dup:example.org")),
    );
    server.sync_room(&client, builder).await;
    // Mark encryption state as locally known (as sliding sync does via required_state)
    // before asserting zero speculative HTTP traffic during warm_room_intent.
    {
        let _enc_guard = server
            .mock_room_state_encryption()
            .plain()
            .mount_as_scoped()
            .await;
        let _ = room.latest_encryption_state().await;
    }
    assert!(!room.encryption_state().is_unknown());

    // Strictly enforce ZERO speculative HTTP requests during intent warming.
    let manager = test_timeline_manager("intent-local");
    let key = TimelineKey::new("client-1", rid.as_str());

    // Reserve a pending foreground open BEFORE warming to prove warm_room_intent
    // never touches TimelineGenerationRegistry or supersedes pending reservations.
    let pending_reservation = manager.reserve_timeline("client-1", rid.as_str());

    let result = {
        let mut _guards = Vec::new();
        for pattern in [
            r"^/_matrix/client/v3/rooms/.*/members$",
            r"^/_matrix/client/v3/rooms/.*/messages$",
            r"^/_matrix/client/v3/rooms/.*/state",
        ] {
            _guards.push(
                Mock::given(method("GET"))
                    .and(path_regex(pattern))
                    .respond_with(ResponseTemplate::new(200))
                    .expect(0)
                    .mount_as_scoped(server.server())
                    .await,
            );
        }

        let first = manager
            .warm_room_intent(
                "client-1",
                RoomHandle::from_matrix_room("client-1", room.clone()),
            )
            .await;
        assert!(first.warmed);
        assert_eq!(first.sender_avatar_urls.len(), 12);
        assert_eq!(
            first.sender_avatar_urls[0], "mxc://example.org/avatar-13",
            "most recent sender avatar appears first"
        );
        assert_eq!(
            first
                .sender_avatar_urls
                .iter()
                .collect::<HashSet<_>>()
                .len(),
            12,
            "avatar URLs must be deduplicated"
        );
        assert!(manager.warm_pool.has_intent(&key));
        assert!(manager.sessions.active_generation(&key).is_none());

        // Calling warm_room_intent again while already parked skips TimelineBuilder::build
        // (warmed = false) yet still returns the cached local sender avatars.
        let second = manager
            .warm_room_intent(
                "client-1",
                RoomHandle::from_matrix_room("client-1", room.clone()),
            )
            .await;
        assert!(!second.warmed);
        assert_eq!(second.sender_avatar_urls, first.sender_avatar_urls);
        assert!(manager.warm_pool.has_intent(&key));

        first
    };
    assert!(result.warmed);

    // Pending foreground reservation was NEVER superseded and now reuses the warm intent!
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/members$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "chunk": [] })))
        .mount(server.server())
        .await;
    let opened = manager
        .open_reserved_timeline(
            pending_reservation,
            RoomHandle::from_matrix_room("client-1", room.clone()),
        )
        .await
        .expect("pending reservation remains valid and reuses warmed intent");
    assert_eq!(manager.foreground_builds_started.load(Ordering::SeqCst), 0);
    assert!(!manager.warm_pool.has_intent(&key));

    // While active, warm_room_intent skips without rebuilding or parking.
    let while_active = manager
        .warm_room_intent("client-1", RoomHandle::from_matrix_room("client-1", room))
        .await;
    assert!(!while_active.warmed);
    assert!(while_active.sender_avatar_urls.is_empty());
    assert!(!manager.warm_pool.has_intent(&key));

    opened.subscription.shutdown().await;
}

#[tokio::test]
async fn warm_room_intent_skips_non_joined_space_and_voip_rooms() {
    use matrix_sdk::ruma::{
        RoomVersionId, events::room::create::RoomCreateEventContent,
        room::RoomType as MatrixRoomType,
    };
    use matrix_sdk_test::{InvitedRoomBuilder, JoinedRoomBuilder, event_factory::EventFactory};

    use crate::room::RoomHandle;

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let uid = client.user_id().expect("client has user_id");

    let invited_id = room_id!("!invited-intent:example.org");
    let invited_room = server
        .sync_room(&client, InvitedRoomBuilder::new(invited_id))
        .await;

    let space_id = room_id!("!space-intent:example.org");
    let space_factory = EventFactory::new().room(space_id).sender(uid);
    let space_room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(space_id).add_state_event(
                space_factory
                    .create(uid, RoomVersionId::V11)
                    .with_space_type(),
            ),
        )
        .await;

    let voip_id = room_id!("!voip-intent:example.org");
    let voip_factory = EventFactory::new().room(voip_id).sender(uid);
    let mut voip_create = RoomCreateEventContent::new_v11();
    voip_create.room_type = Some(MatrixRoomType::from("org.matrix.msc3417.call"));
    let voip_room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(voip_id)
                .add_state_event(voip_factory.event(voip_create).state_key("")),
        )
        .await;
    let unknown_enc_id = room_id!("!unknown-enc-intent:example.org");
    let unknown_enc_room = server.sync_joined_room(&client, unknown_enc_id).await;
    assert!(space_room.is_space());
    assert_eq!(
        voip_room.room_type().as_ref().map(|rt| rt.as_str()),
        Some("org.matrix.msc3417.call")
    );
    assert!(unknown_enc_room.encryption_state().is_unknown());

    let manager = test_timeline_manager("intent-skips");

    for room in [invited_room, space_room, voip_room, unknown_enc_room] {
        let key = TimelineKey::new("client-1", room.room_id().as_str());
        let res = manager
            .warm_room_intent("client-1", RoomHandle::from_matrix_room("client-1", room))
            .await;
        assert!(!res.warmed);
        assert!(res.sender_avatar_urls.is_empty());
        assert!(!manager.warm_pool.has_intent(&key));
    }
}

#[tokio::test]
async fn warm_room_intent_is_adopted_by_matching_foreground_open_and_cancelled_by_other_rooms() {
    use tokio::sync::{Notify, oneshot};
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use crate::room::RoomHandle;

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid_a = room_id!("!intent-adopt-a:example.org");
    let rid_b = room_id!("!intent-adopt-b:example.org");
    let room_a = server.sync_joined_room(&client, rid_a).await;
    let room_b = server.sync_joined_room(&client, rid_b).await;
    server.mock_room_state_encryption().plain().mount().await;
    let _ = room_a.latest_encryption_state().await;
    let _ = room_b.latest_encryption_state().await;

    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/members$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "chunk": [] })))
        .mount(server.server())
        .await;

    // Case 1: Matching foreground live open adopts the in-flight intent build
    // directly without running a duplicate foreground TimelineBuilder.
    let manager = Arc::new(test_timeline_manager("intent-adopt"));
    let (started_tx, started_rx) = oneshot::channel::<()>();
    let release = Arc::new(Notify::new());
    let started_tx = Arc::new(parking_lot::Mutex::new(Some(started_tx)));
    {
        let release = Arc::clone(&release);
        *manager.intent_build_hook.lock() = Some(Arc::new(move |room_id| {
            let release = Arc::clone(&release);
            let started = if room_id == rid_a.as_str() {
                started_tx.lock().take()
            } else {
                None
            };
            Box::pin(async move {
                if let Some(tx) = started {
                    let _ = tx.send(());
                    release.notified().await;
                }
            })
        }));
    }

    let warm_manager = Arc::clone(&manager);
    let warm_room_a = room_a.clone();
    let warm_task = tokio::spawn(async move {
        warm_manager
            .warm_room_intent(
                "client-1",
                RoomHandle::from_matrix_room("client-1", warm_room_a),
            )
            .await
    });
    started_rx.await.expect("intent warm paused in flight");

    let open_manager = Arc::clone(&manager);
    let open_room_a = room_a.clone();
    let open_task = tokio::spawn(async move {
        open_manager
            .open_timeline(
                "client-1",
                open_room_a.clone(),
                open_room_a.own_user_id().to_string(),
            )
            .await
    });
    // Let open_timeline enter and adopt the in-flight slot before releasing the build.
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    release.notify_waiters();

    let opened_a = timeout(Duration::from_secs(5), open_task)
        .await
        .expect("open completes")
        .expect("open task succeeds")
        .expect("open_timeline succeeds");
    let warm_res = timeout(Duration::from_secs(5), warm_task)
        .await
        .expect("warm completes")
        .expect("warm task succeeds");
    assert!(
        !warm_res.warmed,
        "adopted warm does not also park into pool"
    );
    assert_eq!(
        manager.foreground_builds_started.load(Ordering::SeqCst),
        0,
        "foreground open adopted in-flight intent without duplicate TimelineBuilder"
    );
    assert!(
        !manager
            .warm_pool
            .has_intent(&TimelineKey::new("client-1", rid_a.as_str()))
    );
    opened_a.subscription.shutdown().await;
    manager.warm_pool.evict_all();

    // Case 2: Hovering Room B cancels an in-flight intent for Room A immediately.
    let (started_a2_tx, started_a2_rx) = oneshot::channel::<()>();
    let started_a2_tx = Arc::new(parking_lot::Mutex::new(Some(started_a2_tx)));
    let never_release = Arc::new(Notify::new());
    {
        let never_release = Arc::clone(&never_release);
        *manager.intent_build_hook.lock() = Some(Arc::new(move |room_id| {
            let never_release = Arc::clone(&never_release);
            let started = if room_id == rid_a.as_str() {
                started_a2_tx.lock().take()
            } else {
                None
            };
            Box::pin(async move {
                if let Some(tx) = started {
                    let _ = tx.send(());
                    never_release.notified().await;
                }
            })
        }));
    }

    let warm_a2 = {
        let manager = Arc::clone(&manager);
        let room_a = room_a.clone();
        tokio::spawn(async move {
            manager
                .warm_room_intent("client-1", RoomHandle::from_matrix_room("client-1", room_a))
                .await
        })
    };
    started_a2_rx
        .await
        .expect("room A intent warm paused in flight");

    let res_b = manager
        .warm_room_intent(
            "client-1",
            RoomHandle::from_matrix_room("client-1", room_b.clone()),
        )
        .await;
    assert!(res_b.warmed);
    let res_a2 = timeout(Duration::from_secs(2), warm_a2)
        .await
        .expect("cancelled intent A finishes immediately without waiting on hook")
        .expect("task join");
    assert!(!res_a2.warmed);
    assert!(
        manager
            .warm_pool
            .has_intent(&TimelineKey::new("client-1", rid_b.as_str()))
    );
    manager.warm_pool.evict_all();

    // Case 3: Foreground open of Room B cancels an in-flight intent for Room A immediately.
    let (started_a3_tx, started_a3_rx) = oneshot::channel::<()>();
    let started_a3_tx = Arc::new(parking_lot::Mutex::new(Some(started_a3_tx)));
    {
        let never_release = Arc::clone(&never_release);
        *manager.intent_build_hook.lock() = Some(Arc::new(move |room_id| {
            let never_release = Arc::clone(&never_release);
            let started = if room_id == rid_a.as_str() {
                started_a3_tx.lock().take()
            } else {
                None
            };
            Box::pin(async move {
                if let Some(tx) = started {
                    let _ = tx.send(());
                    never_release.notified().await;
                }
            })
        }));
    }

    let warm_a3 = {
        let manager = Arc::clone(&manager);
        let room_a = room_a.clone();
        tokio::spawn(async move {
            manager
                .warm_room_intent("client-1", RoomHandle::from_matrix_room("client-1", room_a))
                .await
        })
    };
    started_a3_rx
        .await
        .expect("room A intent warm paused in flight");

    let opened_b = manager
        .open_timeline("client-1", room_b.clone(), room_b.own_user_id().to_string())
        .await
        .expect("foreground open B succeeds");
    let res_a3 = timeout(Duration::from_secs(2), warm_a3)
        .await
        .expect("foreground open B cancelled intent A immediately")
        .expect("task join");
    assert!(!res_a3.warmed);
    assert!(
        !manager
            .warm_pool
            .has_intent(&TimelineKey::new("client-1", rid_a.as_str()))
    );
    opened_b.subscription.shutdown().await;
}
