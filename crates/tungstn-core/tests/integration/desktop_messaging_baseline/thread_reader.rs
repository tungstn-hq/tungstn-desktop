//! T1 production timeline manager, projected snapshots/diffs and page barriers.
use super::*;
use matrix_sdk::ruma::{device_id, events::AnySyncTimelineEvent, user_id};
use tokio::sync::broadcast::Receiver;
use tungstn_core::{
    event_bus::{AppEvent, EventBus},
    search::SearchIndexService,
    timeline_manager::{TimelineManager, TimelineOpen, TimelinePaginationDirection},
};
use tungstn_ipc_types::{
    EventContent, TimelineDiff, TimelineItemData, TimelineScope, TimelineView,
};

#[path = "thread_recovery.rs"]
mod recovery;

#[path = "thread_sending.rs"]
mod sending;

#[path = "thread_search.rs"]
mod search;

struct Mirror {
    subscription: TimelineOpen,
    updates: Receiver<AppEvent>,
    items: Vec<TimelineItemData>,
}

impl Mirror {
    fn new(subscription: TimelineOpen, updates: Receiver<AppEvent>) -> Self {
        let items = subscription.initial_items.clone();
        Self {
            subscription,
            updates,
            items,
        }
    }

    async fn expect_ids(&mut self, expected: &[&EventId]) {
        self.expect_state(
            "projected event IDs are unique and in the expected order",
            |items| {
                items
                    .iter()
                    .filter_map(|i| i.as_event()?.remote_event_id.as_deref())
                    .eq(expected.iter().map(|id| id.as_str()))
            },
        )
        .await;
    }

    async fn expect_state(
        &mut self,
        description: &str,
        check: impl Fn(&[TimelineItemData]) -> bool,
    ) {
        tokio::time::timeout(WAIT, async {
            while !check(&self.items) {
                let event = self
                    .updates
                    .recv()
                    .await
                    .expect("timeline updates are open");
                if let AppEvent::TimelineUpdate {
                    client_id,
                    room_id,
                    scope,
                    generation,
                    diffs,
                } = event
                    && self.subscription.view == TimelineView::scoped(client_id, room_id, scope)
                    && self.subscription.generation == generation
                {
                    for diff in diffs {
                        match diff {
                            TimelineDiff::Append { values } => self.items.extend(values),
                            TimelineDiff::Clear => self.items.clear(),
                            TimelineDiff::PushBack { value } => self.items.push(value),
                            TimelineDiff::PushFront { value } => self.items.insert(0, value),
                            TimelineDiff::Insert { index, value } => {
                                self.items.insert(index, value)
                            }
                            TimelineDiff::Set { index, value } => self.items[index] = value,
                            TimelineDiff::Remove { index } => {
                                self.items.remove(index);
                            }
                            TimelineDiff::PopFront => {
                                self.items.remove(0);
                            }
                            TimelineDiff::PopBack => {
                                self.items.pop();
                            }
                            TimelineDiff::Truncate { length } => self.items.truncate(length),
                            TimelineDiff::Reset { values } => self.items = values,
                        }
                    }
                }
            }
        })
        .await
        .expect(description);
    }
}

#[tokio::test]
async fn plaintext_production_thread_reader() {
    Box::pin(qualify_reader(false)).await;
}

#[tokio::test]
async fn encrypted_production_thread_reader() {
    Box::pin(qualify_reader(true)).await;
}

#[tokio::test]
async fn thread_backward_pagination_batches_small_pages_into_single_update() {
    let server = MatrixMockServer::new().await;
    let id = room_id();
    let [a, old, mid, recent, first, sync_marker] = std::array::from_fn(|_| event_id());
    let (client, room, _) = prepare_room(&server, false, &id, &old).await;
    let alice = user_id!("@alice:localhost");
    let make = |ev: &EventId, root: Option<&EventId>, i: u64| -> Raw<AnySyncTimelineEvent> {
        let mut content = json!({"msgtype":"m.text", "body": format!("msg-{i}")});
        if let Some(root) = root {
            content["m.relates_to"] = json!({
                "rel_type": "m.thread",
                "event_id": root,
                "is_falling_back": true,
                "m.in_reply_to": {"event_id": root}
            });
        }
        serde_json::from_value(json!({
            "event_id": ev,
            "content": content,
            "type": "m.room.message",
            "sender": alice,
            "origin_server_ts": 1_720_000_000_000u64 + i
        }))
        .expect("encode fixture event")
    };
    let ev_a = make(&a, None, 1);
    let ev_old = make(&old, Some(&a), 2);
    let ev_mid = make(&mid, Some(&a), 3);
    let ev_recent = make(&recent, Some(&a), 4);
    let ev_first = make(&first, Some(&a), 5);

    let dir = tempfile::tempdir().expect("create disposable index directory");
    let bus = Arc::new(EventBus::new());
    let manager = TimelineManager::new(
        bus.clone(),
        Arc::new(
            SearchIndexService::open(dir.path().join("index.sqlite"))
                .expect("open disposable index"),
        ),
    );
    let user = client.user_id().expect("authenticated").to_string();
    let room_updates = bus.subscribe();
    let mut main = Mirror::new(
        manager
            .open_timeline("reader", room.clone(), user.clone())
            .await
            .expect("open main timeline"),
        room_updates,
    );
    let service = active_room_sync(&client).await;
    let list = service.room_list_service();
    list.set_room_subscriptions(&[&id]).await;
    let mut sync = Box::pin(list.sync());
    sync_batch(
        &server,
        &mut sync,
        &id,
        1,
        json!([ev_first, make(&sync_marker, None, 6)]),
    )
    .await;
    main.expect_ids(&[&sync_marker]).await;

    let scope = TimelineScope::Thread {
        root_event_id: a.to_string(),
    };
    let mut thread_rx = bus.subscribe();
    let opened = manager
        .open_scoped_timeline("reader", room, user, scope, main.subscription.generation)
        .await
        .expect("open thread");
    let view = opened.view.clone();
    let generation = opened.generation;

    let relations = format!("/_matrix/client/v1/rooms/{id}/relations/{a}");
    Mock::given(method("GET"))
        .and(path(format!("/_matrix/client/v3/rooms/{id}/event/{a}")))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(encrypted::history_event(&ev_a, &id)),
        )
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path(relations.clone()))
        .and(wiremock::matchers::query_param("from", "p2"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"chunk": [encrypted::history_event(&ev_old, &id)]})),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path(relations.clone()))
        .and(wiremock::matchers::query_param("from", "p1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"chunk": [encrypted::history_event(&ev_mid, &id)], "next_batch": "p2"}),
        ))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path(relations))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"chunk": [encrypted::history_event(&ev_recent, &id)], "next_batch": "p1"}),
        ))
        .expect(1)
        .mount(&server)
        .await;

    let result = manager
        .paginate_with_limit(
            view.clone(),
            Some(generation),
            TimelinePaginationDirection::Backward,
            20,
        )
        .await
        .expect("batched backward pagination succeeds");
    assert!(result.hit_boundary);

    let mut update_count = 0usize;
    let mut mirror = Mirror {
        subscription: opened,
        updates: bus.subscribe(),
        items: Vec::new(),
    };
    mirror.items = mirror.subscription.initial_items.clone();
    while let Ok(event) = thread_rx.try_recv() {
        if let AppEvent::TimelineUpdate {
            client_id,
            room_id,
            scope,
            generation: ev_gen,
            diffs,
        } = event
            && view == TimelineView::scoped(client_id, room_id, scope)
            && generation == ev_gen
        {
            update_count += 1;
            for diff in diffs {
                match diff {
                    TimelineDiff::Append { values } => mirror.items.extend(values),
                    TimelineDiff::Clear => mirror.items.clear(),
                    TimelineDiff::PushBack { value } => mirror.items.push(value),
                    TimelineDiff::PushFront { value } => mirror.items.insert(0, value),
                    TimelineDiff::Insert { index, value } => mirror.items.insert(index, value),
                    TimelineDiff::Set { index, value } => mirror.items[index] = value,
                    TimelineDiff::Remove { index } => {
                        mirror.items.remove(index);
                    }
                    TimelineDiff::PopFront => {
                        mirror.items.remove(0);
                    }
                    TimelineDiff::PopBack => {
                        mirror.items.pop();
                    }
                    TimelineDiff::Truncate { length } => mirror.items.truncate(length),
                    TimelineDiff::Reset { values } => mirror.items = values,
                }
            }
        }
    }
    assert_eq!(
        update_count, 1,
        "multi-step thread pagination should coalesce into one TimelineUpdate"
    );
    let ids: Vec<&str> = mirror
        .items
        .iter()
        .filter_map(|item| item.as_event()?.remote_event_id.as_deref())
        .collect();
    assert_eq!(
        ids,
        vec![
            a.as_str(),
            old.as_str(),
            mid.as_str(),
            recent.as_str(),
            first.as_str()
        ]
    );

    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join fixture index worker");
}

#[tokio::test]
async fn thread_backward_pagination_stops_on_empty_page_limit_and_partial_error() {
    let server = MatrixMockServer::new().await;
    let id = room_id();
    let [a, p1, p2, p3, first, sync_marker] = std::array::from_fn(|_| event_id());
    let (client, room, _) = prepare_room(&server, false, &id, &p1).await;
    let alice = user_id!("@alice:localhost");
    let make = |ev: &EventId, i: u64| -> Raw<AnySyncTimelineEvent> {
        serde_json::from_value(json!({
            "event_id": ev,
            "content": {
                "msgtype": "m.text",
                "body": format!("msg-{i}"),
                "m.relates_to": {
                    "rel_type": "m.thread",
                    "event_id": a,
                    "is_falling_back": true,
                    "m.in_reply_to": {"event_id": a}
                }
            },
            "type": "m.room.message",
            "sender": alice,
            "origin_server_ts": 1_720_000_000_000u64 + i
        }))
        .expect("encode fixture event")
    };
    let dir = tempfile::tempdir().expect("create disposable index directory");
    let bus = Arc::new(EventBus::new());
    let manager = TimelineManager::new(
        bus.clone(),
        Arc::new(
            SearchIndexService::open(dir.path().join("index.sqlite"))
                .expect("open disposable index"),
        ),
    );
    let user = client.user_id().expect("authenticated").to_string();
    let room_updates = bus.subscribe();
    let mut main = Mirror::new(
        manager
            .open_timeline("reader", room.clone(), user.clone())
            .await
            .expect("open main timeline"),
        room_updates,
    );
    let service = active_room_sync(&client).await;
    let list = service.room_list_service();
    list.set_room_subscriptions(&[&id]).await;
    let mut sync = Box::pin(list.sync());
    let marker_event: Raw<AnySyncTimelineEvent> = serde_json::from_value(json!({
        "event_id": sync_marker,
        "content": { "msgtype": "m.text", "body": "marker" },
        "type": "m.room.message",
        "sender": alice,
        "origin_server_ts": 1_720_000_000_011u64
    }))
    .expect("encode fixture marker event");
    sync_batch(
        &server,
        &mut sync,
        &id,
        1,
        json!([make(&first, 10), marker_event]),
    )
    .await;
    main.expect_ids(&[&sync_marker]).await;

    let scope = TimelineScope::Thread {
        root_event_id: a.to_string(),
    };
    let opened = manager
        .open_scoped_timeline("reader", room, user, scope, main.subscription.generation)
        .await
        .expect("open thread");
    let view = opened.view.clone();
    let generation = opened.generation;
    let relations = format!("/_matrix/client/v1/rooms/{id}/relations/{a}");

    // 1. Stops at target limit (2) before hitting boundary.
    {
        let _g2 = Mock::given(method("GET"))
            .and(path(relations.clone()))
            .and(wiremock::matchers::query_param("from", "c1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "chunk": [encrypted::history_event(&make(&p2, 8), &id)],
                "next_batch": "c2"
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let _g1 = Mock::given(method("GET"))
            .and(path(relations.clone()))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "chunk": [encrypted::history_event(&make(&p3, 9), &id)],
                "next_batch": "c1"
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let page = manager
            .paginate_with_limit(
                view.clone(),
                Some(generation),
                TimelinePaginationDirection::Backward,
                2,
            )
            .await
            .expect("stops at limit 2");
        assert!(!page.hit_boundary);
    }

    // 2. Stops immediately on an empty continuation page (0 added events) even when limit is 20.
    {
        let _empty = Mock::given(method("GET"))
            .and(path(relations.clone()))
            .and(wiremock::matchers::query_param("from", "c2"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "chunk": [],
                "next_batch": "c3"
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let page = manager
            .paginate_with_limit(
                view.clone(),
                Some(generation),
                TimelinePaginationDirection::Backward,
                20,
            )
            .await
            .expect("stops on empty continuation");
        assert!(!page.hit_boundary);
        assert_eq!(page.item_count_after, page.item_count_before);
    }

    // 3. Returns Ok(false) when a later step errors after adding items, and Err when the first step errors.
    {
        let _err = Mock::given(method("GET"))
            .and(path(relations.clone()))
            .and(wiremock::matchers::query_param("from", "c4"))
            .respond_with(ResponseTemplate::new(500))
            .expect(2)
            .mount_as_scoped(&server)
            .await;
        let _one = Mock::given(method("GET"))
            .and(path(relations))
            .and(wiremock::matchers::query_param("from", "c3"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "chunk": [encrypted::history_event(&make(&p1, 7), &id)],
                "next_batch": "c4"
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let partial = manager
            .paginate_with_limit(
                view.clone(),
                Some(generation),
                TimelinePaginationDirection::Backward,
                20,
            )
            .await
            .expect("preserves partial progress when later step fails");
        assert!(!partial.hit_boundary);
        assert!(partial.item_count_after > partial.item_count_before);

        assert!(
            manager
                .paginate_with_limit(
                    view,
                    Some(generation),
                    TimelinePaginationDirection::Backward,
                    20,
                )
                .await
                .is_err(),
            "first-step error propagates"
        );
    }

    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join fixture index worker");
}

async fn qualify_reader(encrypted: bool) {
    let server = MatrixMockServer::new().await;
    let id = room_id();
    let [
        a,
        old,
        recent,
        anchor,
        b,
        b1,
        first,
        ordinary,
        room_live,
        a_live,
        after,
    ] = std::array::from_fn(|_| event_id());
    let (client, room, sender) = prepare_room(&server, encrypted, &id, &old).await;
    let alice = user_id!("@alice:localhost");
    let key_capture = if encrypted {
        Some(server.mock_capture_put_to_device(alice).await)
    } else {
        None
    };
    let mut events = std::collections::HashMap::new();
    for (i, (event_id, root)) in [
        (&a, None),
        (&old, Some(&a)),
        (&recent, Some(&a)),
        (&anchor, None),
        (&b, None),
        (&b1, Some(&b)),
        (&first, Some(&a)),
        (&ordinary, None),
        (&room_live, None),
        (&a_live, Some(&a)),
        (&after, None),
    ]
    .into_iter()
    .enumerate()
    {
        let mut content = json!({"msgtype":"m.text", "body":"fixture"});
        if let Some(root) = root {
            content["m.relates_to"] = json!({"rel_type":"m.thread", "event_id":root, "is_falling_back":true, "m.in_reply_to":{"event_id":root}});
        } else if event_id == &ordinary {
            content["m.relates_to"] = json!({"m.in_reply_to":{"event_id":a}});
        }
        let event: Raw<AnySyncTimelineEvent> = if let Some(sender) = &sender {
            encrypted::capture_encrypted(&server, sender, event_id, content).await
        } else {
            serde_json::from_value(
                json!({"event_id":event_id,"content":content,"type":"m.room.message",
                "sender":alice,"origin_server_ts":1_720_000_000_000u64+i as u64}),
            )
            .expect("encode plaintext fixture event")
        };
        events.insert(event_id.clone(), event);
    }
    if let Some((_guard, key)) = key_capture {
        let key = tokio::time::timeout(WAIT, key)
            .await
            .expect("receive room key");
        server
            .mock_sync()
            .ok_and_run(&client, |sync| {
                sync.add_to_device_event(key.deserialize_as().expect("decode test room key"));
            })
            .await;
    }
    let dir = tempfile::tempdir().expect("create disposable index directory");
    let bus = Arc::new(EventBus::new());
    let manager = TimelineManager::new(
        bus.clone(),
        Arc::new(
            SearchIndexService::open(dir.path().join("index.sqlite"))
                .expect("open disposable index"),
        ),
    );
    let user = client
        .user_id()
        .expect("fixture client is authenticated")
        .to_string();
    let room_updates = bus.subscribe();
    let mut main = Mirror::new(
        manager
            .open_timeline("reader", room.clone(), user.clone())
            .await
            .expect("open main timeline"),
        room_updates,
    );
    let service = active_room_sync(&client).await;
    let list = service.room_list_service();
    list.set_room_subscriptions(&[&id]).await;
    let mut sync = Box::pin(list.sync());
    sync_batch(
        &server,
        &mut sync,
        &id,
        1,
        json!([
            events[&a],
            events[&anchor],
            events[&b],
            events[&b1],
            events[&first],
            events[&ordinary]
        ]),
    )
    .await;
    let initial = [&*a, &anchor, &b, &ordinary];
    main.expect_ids(&initial).await;
    let scope = TimelineScope::Thread {
        root_event_id: a.to_string(),
    };
    let thread_updates = bus.subscribe();
    let mut pane = Mirror::new(
        manager
            .open_scoped_timeline("reader", room, user, scope, main.subscription.generation)
            .await
            .expect("open thread at the room generation"),
        thread_updates,
    );
    let view = &pane.subscription.view;
    let generation = pane.subscription.generation;
    assert_ne!(generation, main.subscription.generation);
    let relations = format!("/_matrix/client/v1/rooms/{id}/relations/{a}");
    Mock::given(method("GET"))
        .and(path(format!("/_matrix/client/v3/rooms/{id}/event/{a}")))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(encrypted::history_event(&events[&a], &id)),
        )
        .mount(&server)
        .await;
    for (cursor, page, boundary) in [
        (
            None,
            json!({"chunk":[encrypted::history_event(&events[&recent],&id)],"next_batch":"older"}),
            false,
        ),
        (
            Some("older"),
            json!({"chunk":[],"next_batch":"last"}),
            false,
        ),
        (
            Some("last"),
            json!({"chunk":[encrypted::history_event(&events[&old],&id)]}),
            true,
        ),
    ] {
        let mut route = Mock::given(method("GET")).and(path(relations.clone()));
        if let Some(from) = cursor {
            route = route.and(wiremock::matchers::query_param("from", from));
        }
        let _guard = route
            .respond_with(ResponseTemplate::new(200).set_body_json(page))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let result = manager
            .paginate_with_limit(
                view.clone(),
                Some(generation),
                TimelinePaginationDirection::Backward,
                1,
            )
            .await
            .expect("page the exact thread generation");
        assert_eq!(
            (&result.view, result.generation, result.hit_boundary),
            (view, generation, boundary)
        );
        if cursor == Some("older") {
            assert_eq!(result.item_count_after, result.item_count_before);
        }
    }
    pane.expect_ids(&[&a, &old, &recent, &first]).await;
    sync_batch(
        &server,
        &mut sync,
        &id,
        2,
        json!([events[&room_live], events[&a_live]]),
    )
    .await;
    main.expect_ids(&[&a, &anchor, &b, &ordinary, &room_live])
        .await;
    pane.expect_ids(&[&a, &old, &recent, &first, &a_live]).await;
    for item in pane.items.iter().filter_map(TimelineItemData::as_event) {
        assert!(matches!(item.content, EventContent::Text { .. }));
        if item.remote_event_id.as_deref() != Some(a.as_str()) {
            assert_eq!(item.thread_root_event_id.as_deref(), Some(a.as_str()));
        }
    }
    let ordinary_row = main
        .items
        .iter()
        .filter_map(TimelineItemData::as_event)
        .find(|e| e.remote_event_id.as_deref() == Some(ordinary.as_str()))
        .expect("find ordinary room reply");
    assert!(ordinary_row.thread_root_event_id.is_none());
    assert_eq!(ordinary_row.reply_to_event_id.as_deref(), Some(a.as_str()));
    manager
        .close_scoped_timeline(&pane.subscription.view, Some(generation))
        .await;
    assert!(
        manager
            .paginate_with_limit(
                pane.subscription.view.clone(),
                Some(generation),
                TimelinePaginationDirection::Backward,
                1
            )
            .await
            .is_err()
    );
    sync_batch(&server, &mut sync, &id, 3, json!([events[&after]])).await;
    main.expect_ids(&[&a, &anchor, &b, &ordinary, &room_live, &after])
        .await;
    assert_room_subscription_and_receipts(&server, &id).await;
    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join fixture index worker");
}

async fn prepare_room(
    server: &MatrixMockServer,
    encrypted: bool,
    id: &RoomId,
    pin: &EventId,
) -> (
    matrix_sdk::Client,
    matrix_sdk::Room,
    Option<matrix_sdk::Room>,
) {
    prepare_room_with_threading(server, encrypted, id, pin, ThreadingSupport::Disabled).await
}

async fn prepare_room_with_threading(
    server: &MatrixMockServer,
    encrypted: bool,
    id: &RoomId,
    pin: &EventId,
    threading: ThreadingSupport,
) -> (
    matrix_sdk::Client,
    matrix_sdk::Room,
    Option<matrix_sdk::Room>,
) {
    let alice = user_id!("@alice:localhost");
    let bob = user_id!("@bob:localhost");
    let factory = EventFactory::new().room(id).sender(alice);
    let mut joined = joined_fixture(id, alice, bob, pin);
    let (client, sender) = if encrypted {
        server.mock_crypto_endpoints_preset().await;
        let sender = server
            .client_builder_for_crypto_end_to_end(alice, device_id!("SENDER"))
            .build()
            .await;
        let reader = server
            .client_builder_for_crypto_end_to_end(bob, device_id!("READER"))
            .on_builder(|b| b.with_threading_support(threading))
            .build()
            .await;
        server.exchange_e2ee_identities(&sender, &reader).await;
        joined = joined.add_state_event(factory.room_encryption());
        let sending_room = server.sync_room(&sender, joined.clone()).await;
        (reader, Some(sending_room))
    } else {
        server.mock_room_state_encryption().plain().mount().await;
        (server.client_builder().build().await, None)
    };
    let room = server.sync_room(&client, joined).await;
    server
        .mock_get_members()
        .ok(vec![
            factory.member(alice).into_raw(),
            factory.member(bob).into_raw(),
        ])
        .mount()
        .await;
    (client, room, sender)
}

async fn assert_room_subscription_and_receipts(server: &MatrixMockServer, id: &RoomId) {
    let requests = server
        .received_requests()
        .await
        .expect("read fixture requests");
    let sync_requests = requests
        .iter()
        .filter(|r| r.url.path() == SYNC)
        .map(|r| r.body_json::<Value>().expect("decode sliding sync request"))
        .collect::<Vec<_>>();
    assert_eq!(sync_requests.len(), 3);
    for request in sync_requests {
        assert_eq!(request["conn_id"], "tungstn-main-v3");
        let subscriptions = request["room_subscriptions"]
            .as_object()
            .expect("active room set is present");
        assert_eq!(subscriptions.len(), 1);
        assert!(subscriptions.contains_key(id.as_str()));
        assert!(request.get("unsubscribe_rooms").is_none());
    }
    assert!(
        !requests
            .iter()
            .any(|r| r.url.path().contains("/receipt/") || r.url.path().ends_with("/read_markers"))
    );
}
