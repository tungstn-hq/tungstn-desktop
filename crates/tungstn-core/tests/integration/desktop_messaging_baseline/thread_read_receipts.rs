//! Scoped thread read receipts issued by the production manager, captured before sync echoes.
use super::*;
use matrix_sdk::{
    Room,
    ruma::events::receipt::{ReceiptThread, ReceiptType},
};
use tungstn_ipc_types::TimelineReceiptType;
use wiremock::matchers::path_regex;

#[tokio::test]
async fn plaintext_scoped_read_progress() {
    for reverse in [false, true] {
        Box::pin(qualify(false, reverse)).await;
    }
}

#[tokio::test]
async fn encrypted_scoped_read_progress() {
    for reverse in [false, true] {
        Box::pin(qualify(true, reverse)).await;
    }
}

async fn message(
    server: &MatrixMockServer,
    room: &Room,
    e2ee: bool,
    id: &EventId,
    root: Option<&EventId>,
) -> Raw<AnySyncTimelineEvent> {
    let mut content = json!({"msgtype":"m.text", "body":"unread fixture"});
    if let Some(root) = root {
        content["m.relates_to"] = json!({"rel_type":"m.thread","event_id":root,"is_falling_back":true,"m.in_reply_to":{"event_id":root}});
    }
    if e2ee {
        encrypted::capture_encrypted(server, room, id, content).await
    } else {
        serde_json::from_value(json!({"type":"m.room.message","event_id":id,"origin_server_ts":2000,"sender":room.own_user_id(),"content":content})).expect("sync message")
    }
}

async fn writes(server: &MatrixMockServer) -> Vec<(String, Value)> {
    server
        .received_requests()
        .await
        .expect("Matrix capture")
        .into_iter()
        .filter(|r| r.url.path().contains("/receipt/") || r.url.path().ends_with("/read_markers"))
        .map(|r| {
            (
                r.url.path().to_owned(),
                r.body_json().expect("Matrix payload"),
            )
        })
        .collect()
}

async fn stored(
    room: &Room,
    user: &matrix_sdk::ruma::UserId,
    kind: ReceiptType,
    thread: &ReceiptThread,
) -> Option<OwnedEventId> {
    room.load_user_receipt(kind, thread, user)
        .await
        .expect("SDK receipt store")
        .map(|(id, _)| id)
}

// Model homeserver visibility from the *captured request*, then compare the two
// independent SDK stores. A public write feeds both sync streams.
async fn echo(server: &MatrixMockServer, reader: &Room, peer: &Room, request: &(String, Value)) {
    let (_, suffix) = request
        .0
        .split_once("/receipt/")
        .expect("single receipt path");
    let (kind, event) = suffix.split_once('/').expect("kind and event");
    let kind = ReceiptType::from(kind);
    let id: &EventId = event.try_into().expect("test event ID");
    let thread = match request.1.get("thread_id").and_then(Value::as_str) {
        Some("main") => ReceiptThread::Main,
        Some(root) => ReceiptThread::Thread(root.parse().expect("thread root")),
        None => ReceiptThread::Unthreaded,
    };
    let f = EventFactory::new().room(reader.room_id());
    for room in [reader, peer] {
        if room.own_user_id() != reader.own_user_id() && kind == ReceiptType::ReadPrivate {
            continue;
        }
        let receipt = f
            .read_receipts()
            .add(id, reader.own_user_id(), kind.clone(), thread.clone())
            .into_event();
        server
            .sync_room(
                &room.client(),
                JoinedRoomBuilder::new(room.room_id()).add_receipt(receipt),
            )
            .await;
    }
}

async fn read(
    manager: &TimelineManager,
    view: &TimelineOpen,
    id: &EventId,
    kind: TimelineReceiptType,
) -> tungstn_core::error::Result<()> {
    manager
        .send_timeline_read_receipt(&view.view, view.generation, id.as_str(), kind)
        .await
}

async fn record_main_receipt(server: &MatrixMockServer, room: &Room, id: &EventId) {
    let receipt = EventFactory::new()
        .read_receipts()
        .add(
            id,
            room.own_user_id(),
            ReceiptType::Read,
            ReceiptThread::Main,
        )
        .into_event();
    server
        .sync_room(
            &room.client(),
            JoinedRoomBuilder::new(room.room_id()).add_receipt(receipt),
        )
        .await;
    assert_eq!(
        stored(
            room,
            room.own_user_id(),
            ReceiptType::Read,
            &ReceiptThread::Main
        )
        .await
        .as_deref(),
        Some(id)
    );
}

#[tokio::test]
async fn disjoint_windows_compare_each_side_of_the_synced_receipt() {
    use matrix_sdk::test_utils::mocks::RoomContextResponseTemplate;

    let (server, peer, room, _, _) = peer_rooms(false, false).await;
    let dir = tempfile::tempdir().expect("index");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    let updates = bus.subscribe();
    let open = manager
        .open_timeline("reader", room.clone(), room.own_user_id().to_string())
        .await
        .expect("open live main");
    let mut live = Mirror::new(open, updates);
    let (older, previous, newer) = (event_id(), event_id(), event_id());
    let f = EventFactory::new()
        .room(room.room_id())
        .sender(peer.own_user_id());
    let mut batch = JoinedRoomBuilder::new(room.room_id())
        .add_timeline_event(f.text_msg("receipt fixture").event_id(&older));
    for id in [&previous, &newer] {
        // Span multiple SDK cache chunks and keep the prior outside either context.
        for _ in 0..130 {
            batch = batch.add_timeline_event(f.text_msg("other row"));
        }
        batch = batch.add_timeline_event(f.text_msg("receipt fixture").event_id(id));
    }
    server.sync_room(&room.client(), batch).await;
    live.expect_state("latest event reached the live tail", |items| {
        items
            .iter()
            .filter_map(|i| i.as_event())
            .any(|event| event.remote_event_id.as_deref() == Some(newer.as_str()))
    })
    .await;
    {
        use matrix_sdk_base::linked_chunk::LinkedChunkId;
        let client = room.client();
        let lock = client
            .event_cache_store()
            .lock()
            .await
            .expect("event cache lock");
        let positions = lock
            .as_clean()
            .expect("clean fixture store")
            .filter_duplicated_events(
                LinkedChunkId::Room(room.room_id()),
                vec![older.clone(), previous.clone(), newer.clone()],
            )
            .await
            .expect("persisted SDK event positions");
        let chunks: std::collections::HashSet<_> = positions
            .iter()
            .map(|(_, p)| p.chunk_identifier())
            .collect();
        assert_eq!(
            chunks.len(),
            3,
            "each window and the receipt occupy separate chunks"
        );
    }
    record_main_receipt(&server, &room, &previous).await;
    Mock::given(method("POST"))
        .and(path_regex(r"/receipt/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    for (id, expected_posts) in [(&older, 0), (&newer, 1)] {
        let _context = server
            .mock_room_event_context()
            .expect_any_access_token()
            .match_event_id()
            .ok(RoomContextResponseTemplate::new(
                f.text_msg("receipt fixture").event_id(id).into_event(),
            ))
            .mount_as_scoped()
            .await;
        let focus = manager
            .open_timeline_around_event(
                "reader",
                room.clone(),
                room.own_user_id().to_string(),
                id.as_str(),
                0,
            )
            .await
            .expect("open independent one-row context");
        let visible: Vec<_> = focus
            .initial_events
            .iter()
            .filter_map(|e| e.remote_event_id.as_deref())
            .collect();
        assert_eq!(
            visible,
            [id.as_str()],
            "the synced position is outside this view"
        );
        read(&manager, &focus, id, TimelineReceiptType::Public)
            .await
            .expect("read visible context");
        let captured = writes(&server).await;
        assert_eq!(
            captured.len(),
            expected_posts,
            "keep the later of the visible and synced positions"
        );
        if let Some(request) = captured.first() {
            assert!(request.0.ends_with(&format!("/m.read/{newer}")));
            assert_eq!(request.1, json!({"thread_id":"main"}));
            echo(&server, &room, &peer, request).await;
        }
    }
    assert_eq!(
        stored(
            &room,
            room.own_user_id(),
            ReceiptType::Read,
            &ReceiptThread::Main
        )
        .await
        .as_deref(),
        Some(&*newer)
    );
}

#[tokio::test]
async fn fresh_live_row_can_advance_past_a_receipt_with_no_cached_event() {
    let (server, peer, room, _, _) = peer_rooms(false, false).await;
    let dir = tempfile::tempdir().expect("index");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    let updates = bus.subscribe();
    let open = manager
        .open_timeline("reader", room.clone(), room.own_user_id().to_string())
        .await
        .expect("open live main");
    let mut live = Mirror::new(open, updates);
    let (outside, fresh) = (event_id(), event_id());
    record_main_receipt(&server, &room, &outside).await;
    let batch = JoinedRoomBuilder::new(room.room_id())
        .add_timeline_event(message(&server, &peer, false, &fresh, None).await);
    server.sync_room(&room.client(), batch).await;
    live.expect_ids(&[&fresh]).await;
    Mock::given(method("POST"))
        .and(path_regex(r"/receipt/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    read(
        &manager,
        &live.subscription,
        &fresh,
        TimelineReceiptType::Public,
    )
    .await
    .expect("read fresh visible row");
    let requests = writes(&server).await;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].1, json!({"thread_id":"main"}));
    assert!(requests[0].0.ends_with(&format!("/m.read/{fresh}")));
    assert_eq!(
        stored(
            &room,
            room.own_user_id(),
            ReceiptType::Read,
            &ReceiptThread::Main
        )
        .await
        .as_deref(),
        Some(&*outside)
    );
    echo(&server, &room, &peer, &requests[0]).await;
    assert_eq!(
        stored(
            &room,
            room.own_user_id(),
            ReceiptType::Read,
            &ReceiptThread::Main
        )
        .await
        .as_deref(),
        Some(&*fresh)
    );
}

struct ReceiptObservers<'a> {
    manager: &'a TimelineManager,
    bus: &'a EventBus,
    server: &'a MatrixMockServer,
    reader: &'a Room,
    peer: &'a Room,
}

impl ReceiptObservers<'_> {
    async fn qualify_positions(
        &self,
        [main, pane_a, pane_b]: [&TimelineOpen; 3],
        [a, a1, a2, b, b1]: [&EventId; 5],
    ) {
        let public = TimelineReceiptType::Public;
        let private = TimelineReceiptType::Private;
        let user = self.reader.own_user_id();
        let (ta, tb) = (
            ReceiptThread::Thread(a.to_owned()),
            ReceiptThread::Thread(b.to_owned()),
        );
        for thread in [&ta, &tb, &ReceiptThread::Main] {
            assert_eq!(
                stored(self.reader, user, ReceiptType::Read, thread).await,
                None
            );
        }
        self.expect_read(pane_a, a1, public, &ta, 1).await;
        self.expect_read(pane_a, a2, private, &ta, 2).await;
        assert_eq!(
            stored(self.reader, user, ReceiptType::Read, &ReceiptThread::Main).await,
            None
        );
        assert_eq!(
            stored(self.reader, user, ReceiptType::ReadPrivate, &tb).await,
            None
        );
        assert_eq!(
            stored(self.peer, user, ReceiptType::Read, &ta)
                .await
                .as_deref(),
            Some(a1)
        );

        self.expect_read(pane_b, b1, private, &tb, 3).await;
        assert_eq!(stored(self.peer, user, ReceiptType::Read, &tb).await, None);
        assert_eq!(
            stored(self.reader, user, ReceiptType::Read, &ReceiptThread::Main).await,
            None
        );
        self.expect_read(main, b, private, &ReceiptThread::Main, 4)
            .await;
        assert_eq!(
            stored(self.peer, user, ReceiptType::Read, &ReceiptThread::Main).await,
            None
        );
        // Deliberately read the same visible targets after enabling public receipts.
        self.expect_read(pane_b, b1, public, &tb, 5).await;
        self.expect_read(main, b, public, &ReceiptThread::Main, 6)
            .await;
    }

    async fn expect_read(
        &self,
        view: &TimelineOpen,
        id: &EventId,
        kind: TimelineReceiptType,
        scope: &ReceiptThread,
        count: usize,
    ) {
        let mut events = self.bus.subscribe();
        read(self.manager, view, id, kind)
            .await
            .expect("read confirmed visible event");
        let mut emitted = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let AppEvent::ThreadReadReceiptUpdated {
                root_id, event_id, ..
            } = event
            {
                emitted.push((root_id, event_id));
            }
        }
        match scope {
            ReceiptThread::Thread(root) => {
                assert_eq!(emitted, vec![(Some(root.to_string()), id.to_string())]);
            }
            _ => assert!(emitted.is_empty()),
        }
        let requests = writes(self.server).await;
        assert_eq!(
            requests.len(),
            count,
            "one target per gesture and zero room markers"
        );
        let req = requests.last().expect("receipt");
        let wire_kind = match kind {
            TimelineReceiptType::Public => ReceiptType::Read,
            TimelineReceiptType::Private => ReceiptType::ReadPrivate,
        };
        assert_eq!(
            req.0,
            format!(
                "/_matrix/client/v3/rooms/{}/receipt/{wire_kind}/{id}",
                self.reader.room_id()
            )
        );
        assert_eq!(req.1, json!({"thread_id":scope.as_str()}));
        for _ in 0..2 {
            echo(self.server, self.reader, self.peer, req).await;
            read(self.manager, view, id, kind)
                .await
                .expect("read after replay");
        }
        let user = self.reader.own_user_id();
        assert_eq!(
            stored(self.reader, user, wire_kind.clone(), scope)
                .await
                .as_deref(),
            Some(id)
        );
        let peer = stored(self.peer, user, wire_kind, scope).await;
        assert_eq!(
            peer.as_deref(),
            (kind == TimelineReceiptType::Public).then_some(id)
        );
        assert_eq!(
            writes(self.server).await,
            requests,
            "sync replay must stay silent"
        );
    }
}

async fn reject_foreign_targets(
    manager: &TimelineManager,
    main: &TimelineOpen,
    pane_a: &TimelineOpen,
    pane_b: &TimelineOpen,
    [a1, b1, unread]: [&EventId; 3],
) {
    for (view, id) in [(main, a1), (pane_a, b1), (pane_b, unread)] {
        read(manager, view, id, TimelineReceiptType::Public)
            .await
            .expect_err("foreign target rejected");
    }
    for view in [
        TimelineView::scoped(
            "other",
            main.view.room_id.as_str(),
            pane_a.view.scope.clone(),
        ),
        TimelineView::scoped("sender", room_id().as_str(), pane_a.view.scope.clone()),
    ] {
        manager
            .send_timeline_read_receipt(
                &view,
                pane_a.generation,
                a1.as_str(),
                TimelineReceiptType::Private,
            )
            .await
            .expect_err("unknown account or room");
    }
}

async fn qualify(e2ee: bool, reverse: bool) {
    let (server, peer, reader, a, root_event) = Box::pin(peer_rooms(e2ee, reverse)).await;
    let dir = tempfile::tempdir().expect("isolated search index");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    let (main, mut pane_a) = Box::pin(open_pane(&manager, &bus, &reader, &a)).await;
    let [a1, a2, b, b1, unread] = std::array::from_fn(|_| event_id());
    let b_scope = TimelineScope::Thread {
        root_event_id: b.to_string(),
    };
    let mut pane_b = Mirror::new(
        manager
            .open_scoped_timeline(
                "sender",
                reader.clone(),
                reader.own_user_id().to_string(),
                b_scope,
                main.generation,
            )
            .await
            .expect("open B"),
        bus.subscribe(),
    );
    let mut seed = JoinedRoomBuilder::new(reader.room_id()).add_timeline_event(root_event);
    for (id, root) in [
        (&a1, Some(&*a)),
        (&b, None),
        (&b1, Some(&*b)),
        (&a2, Some(&*a)),
        (&unread, None),
    ] {
        seed = seed.add_timeline_event(message(&server, &peer, e2ee, id, root).await);
    }
    server.sync_room(&reader.client(), seed.clone()).await;
    server.sync_room(&peer.client(), seed).await;
    pane_a.expect_ids(&[&a, &a1, &a2]).await;
    pane_b.expect_ids(&[&b, &b1]).await;

    let receipt = Mock::given(method("POST")).and(path_regex(r"/receipt/"));
    receipt
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    assert!(
        writes(&server).await.is_empty(),
        "mount and sync are passive"
    );
    let public = TimelineReceiptType::Public;
    let private = TimelineReceiptType::Private;
    reject_foreign_targets(
        &manager,
        &main,
        &pane_a.subscription,
        &pane_b.subscription,
        [&a1, &b1, &unread],
    )
    .await;
    ReceiptObservers {
        manager: &manager,
        bus: &bus,
        server: &server,
        reader: &reader,
        peer: &peer,
    }
    .qualify_positions(
        [&main, &pane_a.subscription, &pane_b.subscription],
        [&a, &a1, &a2, &b, &b1],
    )
    .await;
    let finished = writes(&server).await;
    read(&manager, &pane_a.subscription, &a1, private)
        .await
        .expect("older target");
    manager
        .close_timeline("sender", reader.room_id().as_str())
        .await;
    for view in [&main, &pane_a.subscription, &pane_b.subscription] {
        read(&manager, view, &unread, public)
            .await
            .expect_err("closed views cannot fall back");
    }
    let (_reopened, new_a) = Box::pin(open_pane(&manager, &bus, &reader, &a)).await;
    assert_ne!(
        new_a.subscription.generation,
        pane_a.subscription.generation
    );
    read(&manager, &pane_a.subscription, &a2, public)
        .await
        .expect_err("old generation");
    read(&manager, &new_a.subscription, &a2, private)
        .await
        .expect("use stored scoped receipt after reopening");
    assert_eq!(writes(&server).await, finished);
}

#[tokio::test]
async fn retiring_a_cancels_in_flight_and_waiting_reads() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let (server, peer, room, root, root_event) = peer_rooms(false, false).await;
    let dir = tempfile::tempdir().expect("index");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    let (_main, mut pane) = open_pane(&manager, &bus, &room, &root).await;
    let [first, second] = std::array::from_fn(|_| event_id());
    let batch = JoinedRoomBuilder::new(room.room_id())
        .add_timeline_event(root_event)
        .add_timeline_event(message(&server, &peer, false, &first, Some(&root)).await)
        .add_timeline_event(message(&server, &peer, false, &second, Some(&root)).await);
    server.sync_room(&room.client(), batch).await;
    pane.expect_ids(&[&root, &first, &second]).await;
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    Mock::given(method("POST"))
        .and(path_regex(r"/receipt/"))
        .respond_with(move |_: &Request| {
            seen.fetch_add(1, Ordering::SeqCst);
            ResponseTemplate::new(503)
                .set_delay(Duration::from_secs(5))
                .set_body_json(json!({"errcode":"M_UNKNOWN","error":"offline"}))
        })
        .mount(&server)
        .await;
    let reconnect = async {
        tokio::time::timeout(WAIT, async {
            while count.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("first request reached the server");
        Box::pin(open_pane(&manager, &bus, &room, &root)).await
    };
    let (outstanding, queued, (_new_main, mut reopened)) =
        tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(biased;
            read(&manager,&pane.subscription,&first,TimelineReceiptType::Public),
            read(&manager,&pane.subscription,&second,TimelineReceiptType::Private),
            reconnect)
        })
        .await
        .expect("retirement interrupts the request and the waiting read");
    assert!(outstanding.is_err() && queued.is_err());
    let writes = writes(&server).await;
    assert_eq!(writes.len(), 1);
    assert!(writes[0].0.ends_with(first.as_str()));
    assert_eq!(writes[0].1, json!({"thread_id":root}));
    assert_ne!(
        reopened.subscription.generation,
        pane.subscription.generation
    );
    read(
        &manager,
        &pane.subscription,
        &second,
        TimelineReceiptType::Public,
    )
    .await
    .expect_err("read from before reconnect");
    reopened
        .expect_state("second reply in reopened A", |items| {
            items
                .iter()
                .filter_map(TimelineItemData::as_event)
                .any(|event| event.remote_event_id.as_deref() == Some(second.as_str()))
        })
        .await;
    Mock::given(method("POST"))
        .and(path(format!(
            "/_matrix/client/v3/rooms/{}/receipt/m.read.private/{second}",
            room.room_id()
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .with_priority(1)
        .mount(&server)
        .await;
    read(
        &manager,
        &reopened.subscription,
        &second,
        TimelineReceiptType::Private,
    )
    .await
    .expect("fresh read after reconnect");
    let after = self::writes(&server).await;
    assert_eq!(after.len(), 2);
    assert!(
        after[1]
            .0
            .ends_with(&format!("/receipt/m.read.private/{second}"))
    );
    assert_eq!(after[1].1, json!({"thread_id":root}));
}
