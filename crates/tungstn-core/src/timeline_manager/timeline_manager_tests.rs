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
