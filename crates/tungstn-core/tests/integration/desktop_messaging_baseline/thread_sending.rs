//! T3 production send entry points, peer-decrypted wire and durable queue recovery.
use super::*;
use tungstn_core::{room::RoomHandle, timeline_manager::ThreadSubmission};
use tungstn_ipc_types::{LocalSendFailureAction, ThreadSubmissionState};

#[path = "thread_submission.rs"]
mod acceptance;
#[path = "thread_reply_actions.rs"]
mod actions;
#[path = "thread_read_receipts.rs"]
mod receipts;
#[path = "thread_send_restart.rs"]
mod restart;

fn submission(generation: u64) -> ThreadSubmission {
    ThreadSubmission {
        id: Uuid::new_v4(),
        generation,
    }
}

#[tokio::test]
async fn plaintext_production_sends_in_both_peer_directions() {
    for reverse in [false, true] {
        Box::pin(wire_run(false, reverse)).await;
    }
}

#[tokio::test]
async fn encrypted_production_sends_in_both_peer_directions() {
    for reverse in [false, true] {
        Box::pin(wire_run(true, reverse)).await;
    }
}

#[tokio::test]
async fn thread_emote_sends_emote_relation_sanitized_html_and_mentions() {
    let (server, room, peer_room, root, root_event) = peer_rooms(false, false).await;
    let id = room.room_id().to_owned();
    let sender = room.client();
    let peer = peer_room.client();
    let peer_id = peer.user_id().expect("authenticated fixture user");
    let dir = tempfile::tempdir().expect("disposable fixture directory");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    let (_main, mut pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
    server
        .sync_room(
            &sender,
            JoinedRoomBuilder::new(&id).add_timeline_event(root_event),
        )
        .await;
    pane.expect_ids(&[&root]).await;

    for explicit_reply in [false, true] {
        let sent = event_id();
        let submission_id = Uuid::new_v4();
        let (capture, mock) = server
            .mock_room_send()
            .ok_with_capture(sent.clone(), room.own_user_id());
        let _guard = mock.mount_as_scoped().await;

        manager
            .send_thread_emote_message(
                &pane.subscription.view,
                ThreadSubmission {
                    id: submission_id,
                    generation: pane.subscription.generation,
                },
                "waves hello",
                Some("<em>waves</em><script>alert(1)</script>"),
                explicit_reply.then_some(root.as_str()),
                &[peer_id.to_string()],
            )
            .await
            .expect("thread emote send");

        let raw = tokio::time::timeout(WAIT, capture)
            .await
            .expect("queued PUT")
            .expect("wire event");
        let wire: Value = raw.deserialize_as().expect("valid captured event");

        assert_eq!(wire["content"]["msgtype"], "m.emote");
        assert_eq!(wire["content"]["body"], "waves hello");
        assert_eq!(wire["content"]["format"], "org.matrix.custom.html");
        let html = wire["content"]["formatted_body"]
            .as_str()
            .expect("formatted body");
        assert!(html.contains("<em>waves</em>") && !html.contains("<script>"));
        let rel = &wire["content"]["m.relates_to"];
        assert_eq!(rel["rel_type"], "m.thread");
        assert_eq!(rel["event_id"], root.as_str());
        assert_eq!(rel["m.in_reply_to"]["event_id"], root.as_str());
        assert_eq!(
            rel["is_falling_back"].as_bool().unwrap_or(false),
            !explicit_reply
        );
        assert_eq!(
            wire["content"]["chat.tungstn.submission_id"],
            submission_id.to_string()
        );
        assert!(
            wire["content"]["m.mentions"]["user_ids"]
                .as_array()
                .expect("mentions user_ids")
                .contains(&json!(peer_id))
        );
    }

    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
}

#[tokio::test]
async fn room_timeline_emote_sends_emote_with_reply_sanitized_html_mentions_and_local_echo() {
    let (server, room, peer_room, root, root_event) = peer_rooms(false, false).await;
    let id = room.room_id().to_owned();
    let sender = room.client();
    let peer = peer_room.client();
    let peer_id = peer.user_id().expect("authenticated fixture user");
    let dir = tempfile::tempdir().expect("disposable fixture directory");
    let bus = Arc::new(EventBus::new());
    let updates = bus.subscribe();
    let manager = manager(&bus, dir.path());
    let main = manager
        .open_timeline("sender", room.clone(), room.own_user_id().to_string())
        .await
        .expect("open room timeline");
    let mut mirror = Mirror::new(main, updates);
    server
        .sync_room(
            &sender,
            JoinedRoomBuilder::new(&id).add_timeline_event(root_event),
        )
        .await;
    mirror.expect_ids(&[&root]).await;

    let sent = event_id();
    let (capture, mock) = server
        .mock_room_send()
        .ok_with_capture(sent.clone(), room.own_user_id());
    let _guard = mock.mount_as_scoped().await;

    manager
        .send_emote_message(
            "sender",
            id.as_str(),
            "waves at peer",
            Some("<em>waves</em><script>alert(1)</script>"),
            Some(root.as_str()),
            &[peer_id.to_string()],
        )
        .await
        .expect("room timeline emote send");

    let raw = tokio::time::timeout(WAIT, capture)
        .await
        .expect("queued PUT")
        .expect("wire event");
    let wire: Value = raw.deserialize_as().expect("valid captured event");

    assert_eq!(wire["content"]["msgtype"], "m.emote");
    assert_eq!(wire["content"]["body"], "waves at peer");
    assert_eq!(wire["content"]["format"], "org.matrix.custom.html");
    let html = wire["content"]["formatted_body"]
        .as_str()
        .expect("formatted body");
    assert!(html.contains("<em>waves</em>") && !html.contains("<script>"));
    assert_eq!(
        wire["content"]["m.relates_to"]["m.in_reply_to"]["event_id"],
        root.as_str()
    );
    assert!(
        wire["content"]["m.mentions"]["user_ids"]
            .as_array()
            .expect("mentions user_ids")
            .contains(&json!(peer_id))
    );

    mirror
        .expect_state(
            "room timeline should project local echo as EventContent::Emote",
            |items| {
                items.iter().any(|item| {
                    item.as_event().is_some_and(|event| {
                        matches!(
                            &event.content,
                            EventContent::Emote { body, .. } if body == "waves at peer"
                        )
                    })
                })
            },
        )
        .await;

    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
}

fn manager(bus: &Arc<EventBus>, dir: &std::path::Path) -> TimelineManager {
    TimelineManager::new(
        bus.clone(),
        Arc::new(SearchIndexService::open(dir.join("index.sqlite")).expect("test index")),
    )
}

async fn open_pane(
    manager: &TimelineManager,
    bus: &Arc<EventBus>,
    room: &matrix_sdk::Room,
    root: &EventId,
) -> (TimelineOpen, Mirror) {
    let main = manager
        .open_timeline("sender", room.clone(), room.own_user_id().to_string())
        .await
        .expect("open room");
    let updates = bus.subscribe();
    let pane = Mirror::new(
        manager
            .open_scoped_timeline(
                "sender",
                room.clone(),
                room.own_user_id().to_string(),
                TimelineScope::Thread {
                    root_event_id: root.to_string(),
                },
                main.generation,
            )
            .await
            .expect("open thread"),
        updates,
    );
    (main, pane)
}

async fn peer_rooms(
    e2ee: bool,
    reverse: bool,
) -> (
    MatrixMockServer,
    matrix_sdk::Room,
    matrix_sdk::Room,
    OwnedEventId,
    Raw<AnySyncTimelineEvent>,
) {
    let server = MatrixMockServer::new().await;
    server.mock_crypto_endpoints_preset().await;
    server
        .mock_room_state_encryption()
        .expect_any_access_token()
        .plain()
        .mount()
        .await;
    let alice = server
        .client_builder_for_crypto_end_to_end(user_id!("@alice:localhost"), device_id!("ALICE"))
        .build()
        .await;
    let bob = server
        .client_builder_for_crypto_end_to_end(user_id!("@bob:localhost"), device_id!("BOB"))
        .build()
        .await;
    if e2ee {
        server.exchange_e2ee_identities(&alice, &bob).await;
    }
    let (sender, peer) = if reverse { (bob, alice) } else { (alice, bob) };
    let id = room_id();
    let root = event_id();
    let f = EventFactory::new()
        .room(&id)
        .sender(sender.user_id().expect("authenticated fixture user"));
    let mut joined = joined_fixture(
        &id,
        sender.user_id().expect("authenticated fixture user"),
        peer.user_id().expect("authenticated fixture user"),
        &root,
    );
    if e2ee {
        joined = joined.add_state_event(f.room_encryption());
    }
    let room = server.sync_room(&sender, joined.clone()).await;
    let peer_room = server.sync_room(&peer, joined).await;
    server
        .mock_get_members()
        .expect_any_access_token()
        .ok(vec![
            f.member(sender.user_id().expect("authenticated fixture user"))
                .into_raw(),
            f.member(peer.user_id().expect("authenticated fixture user"))
                .into_raw(),
        ])
        .mount()
        .await;
    let root_event = if e2ee {
        let (_guard, key) = server
            .mock_capture_put_to_device(sender.user_id().expect("authenticated fixture user"))
            .await;
        let raw = encrypted::capture_encrypted(
            &server,
            &room,
            &root,
            json!({"msgtype":"m.text","body":"root"}),
        )
        .await;
        let key = tokio::time::timeout(WAIT, key)
            .await
            .expect("sender shared key");
        server
            .mock_sync()
            .ok_and_run(&peer, |s| {
                s.add_to_device_event(key.deserialize_as().expect("room key"));
            })
            .await;
        raw
    } else {
        f.text_msg("root").event_id(&root).into_raw_sync()
    };
    (server, room, peer_room, root, root_event)
}

async fn wire_run(e2ee: bool, reverse: bool) {
    let (server, room, peer_room, root, root_event) = peer_rooms(e2ee, reverse).await;
    let id = room.room_id().to_owned();
    let (sender, peer) = (room.client(), peer_room.client());
    let dir = tempfile::tempdir().expect("disposable fixture directory");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    let (_main, mut pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
    let peer_dir = tempfile::tempdir().expect("disposable fixture directory");
    let peer_bus = Arc::new(EventBus::new());
    let peer_manager = self::manager(&peer_bus, peer_dir.path());
    let (_peer_main, mut peer_pane) =
        Box::pin(open_pane(&peer_manager, &peer_bus, &peer_room, &root)).await;
    for c in [&sender, &peer] {
        server
            .sync_room(
                c,
                JoinedRoomBuilder::new(&id).add_timeline_event(root_event.clone()),
            )
            .await;
    }
    pane.expect_ids(&[&root]).await;
    peer_pane.expect_ids(&[&root]).await;
    let mut expected = vec![root.clone()];
    for intent in ["first", "followup", "explicit", "ordinary"] {
        let sent = event_id();
        let submission_id = Uuid::new_v4();
        let (capture, mock) = server
            .mock_room_send()
            .ok_with_capture(sent.clone(), room.own_user_id());
        let _guard = mock.mount_as_scoped().await;
        if intent == "ordinary" {
            RoomHandle::from_matrix_room("sender", room.clone())
                .timeline()
                .send_text_message("ordinary", None, Some(root.as_str()), &[])
                .await
                .expect("ordinary reply control");
        } else {
            manager
                .send_thread_message(
                    &pane.subscription.view,
                    ThreadSubmission {
                        id: submission_id,
                        generation: pane.subscription.generation,
                    },
                    intent,
                    Some("<strong>fixture</strong><script>bad()</script>"),
                    (intent == "explicit").then_some(expected[1.min(expected.len() - 1)].as_str()),
                    &[peer
                        .user_id()
                        .expect("authenticated fixture user")
                        .to_string()],
                )
                .await
                .expect("production thread send");
        }
        let raw = tokio::time::timeout(WAIT, capture)
            .await
            .expect("queued PUT")
            .expect("wire event");
        let mut wire: Value = raw.deserialize_as().expect("valid captured event");
        let plain: Value = if e2ee {
            assert_eq!(wire["type"], "m.room.encrypted");
            assert!(wire["content"].get("body").is_none());
            peer_room
                .decrypt_event(raw.cast_ref_unchecked(), None)
                .await
                .expect("peer decryption")
                .raw()
                .deserialize_as()
                .expect("fixture value is present and valid")
        } else {
            wire.clone()
        };
        assert_submission_marker(&plain, intent, submission_id, &manager, &room, &pane).await;
        assert_wire_relations(
            &plain,
            intent,
            &root,
            &mut expected,
            &sent,
            peer.user_id().expect("authenticated fixture user"),
        );
        let requests = server
            .received_requests()
            .await
            .expect("recorded mock requests");
        let request = requests
            .iter()
            .rev()
            .find(|r| r.url.path().contains("/send/"))
            .expect("fixture value is present and valid");
        let txn = request
            .url
            .path_segments()
            .expect("send endpoint path")
            .next_back()
            .expect("send transaction ID");
        wire["unsigned"] = json!({"transaction_id":txn});
        for c in [&sender, &peer, &sender, &peer] {
            server
                .sync_room(
                    c,
                    JoinedRoomBuilder::new(&id).add_timeline_event(
                        serde_json::from_value::<Raw<AnySyncTimelineEvent>>(wire.clone())
                            .expect("fixture value is present and valid"),
                    ),
                )
                .await;
        }
        let expected_refs: Vec<_> = expected.iter().map(|e| &**e).collect();
        pane.expect_ids(&expected_refs).await;
        peer_pane.expect_ids(&expected_refs).await;
        pane.expect_state(
            "one authoritative projected row per queued message",
            |items| {
                items
                    .iter()
                    .filter_map(TimelineItemData::as_event)
                    .all(|e| e.local_send_state.is_none())
            },
        )
        .await;
    }
    continue_after_redaction(
        &server,
        [&sender, &peer],
        [&room, &peer_room],
        &manager,
        &mut pane,
        &expected,
        e2ee,
    )
    .await;
    verify_rejections(&server, &room, &manager, &pane).await;
    for m in [&manager, &peer_manager] {
        m.close_all_timelines().await;
        m.shutdown_indexing().await.expect("join index worker");
    }
}

#[tokio::test]
async fn unavailable_wrong_root_and_superseded_lookup_cannot_enqueue() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let id = room_id();
    let room = server.sync_joined_room(&client, &id).await;
    server
        .mock_room_state_encryption()
        .expect_any_access_token()
        .plain()
        .mount()
        .await;
    let dir = tempfile::tempdir().expect("disposable fixture directory");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    for status in [403, 404, 200] {
        let root = event_id();
        let (_main, pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
        let content = if status == 200 {
            let actual_root = event_id();
            serde_json::to_value(
                EventFactory::new()
                    .room(&id)
                    .sender(User::Bob)
                    .text_msg("a reply cannot be a root")
                    .event_id(&root)
                    .in_thread(&actual_root, &actual_root)
                    .into_raw_timeline(),
            )
            .expect("fixture value is present and valid")
        } else {
            json!({"errcode":if status == 403 {"M_FORBIDDEN"} else {"M_NOT_FOUND"}, "error":"unavailable"})
        };
        let _guard = Mock::given(method("GET"))
            .and(path(format!("/_matrix/client/v3/rooms/{id}/event/{root}")))
            .respond_with(ResponseTemplate::new(status).set_body_json(content))
            .mount_as_scoped(&server)
            .await;
        assert!(
            manager
                .send_thread_message(
                    &pane.subscription.view,
                    submission(pane.subscription.generation),
                    "must not queue",
                    None,
                    None,
                    &[]
                )
                .await
                .is_err()
        );
        manager
            .close_scoped_timeline(&pane.subscription.view, Some(pane.subscription.generation))
            .await;
    }
    let root = event_id();
    let (_main, pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
    let entered = Arc::new(tokio::sync::Notify::new());
    let signal = entered.clone();
    let event = EventFactory::new()
        .room(&id)
        .sender(User::Bob)
        .text_msg("root")
        .event_id(&root)
        .into_raw_timeline();
    let _guard = Mock::given(method("GET"))
        .and(path(format!("/_matrix/client/v3/rooms/{id}/event/{root}")))
        .respond_with(move |_: &Request| {
            signal.notify_one();
            ResponseTemplate::new(200)
                .set_body_json(&event)
                .set_delay(Duration::from_millis(100))
        })
        .mount_as_scoped(&server)
        .await;
    let send = manager.send_thread_message(
        &pane.subscription.view,
        submission(pane.subscription.generation),
        "stale in-flight submission",
        None,
        None,
        &[],
    );
    let close = async {
        tokio::time::timeout(WAIT, entered.notified())
            .await
            .expect("root validation entered network");
        manager
            .close_scoped_timeline(&pane.subscription.view, Some(pane.subscription.generation))
            .await;
    };
    let (result, ()) = tokio::join!(send, close);
    let error =
        result.expect_err("async root lookup must revalidate its generation before queueing");
    assert!(
        error.to_string().contains("superseded"),
        "expected generation rejection, got {error}"
    );
    assert!(
        room.send_queue()
            .subscribe()
            .await
            .expect("read SDK send queue")
            .0
            .is_empty()
    );
    assert!(
        !server
            .received_requests()
            .await
            .expect("fixture value is present and valid")
            .iter()
            .any(|r| r.url.path().contains("/send/"))
    );
    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
}

async fn continue_after_redaction(
    server: &MatrixMockServer,
    clients: [&matrix_sdk::Client; 2],
    rooms: [&matrix_sdk::Room; 2],
    manager: &TimelineManager,
    pane: &mut Mirror,
    expected: &[OwnedEventId],
    e2ee: bool,
) {
    let [sender, peer] = clients;
    let [room, peer_room] = rooms;
    let id = room.room_id();
    let root = &expected[0];
    let f = EventFactory::new().room(id).sender(room.own_user_id());
    // A redacted newest reply is not a renderable fallback. Either choose an
    // earlier readable A member or refuse this scoped send without posting.
    let latest = expected.last().expect("thread contains its root").clone();
    let redaction = f.redaction(&latest).event_id(event_id()).into_raw_sync();
    for c in [sender, peer] {
        server
            .sync_room(
                c,
                JoinedRoomBuilder::new(id).add_timeline_event(redaction.clone()),
            )
            .await;
    }
    pane.expect_state("newest A member is redacted", |items| {
        items
            .iter()
            .filter_map(TimelineItemData::as_event)
            .find(|e| e.remote_event_id.as_deref() == Some(latest.as_str()))
            .is_none_or(|e| e.is_redacted)
    })
    .await;
    let sent = event_id();
    let (capture, mock) = server
        .mock_room_send()
        .ok_with_capture(sent.clone(), room.own_user_id());
    let guard = mock.mount_as_scoped().await;
    let sends = server
        .received_requests()
        .await
        .expect("fixture value is present and valid")
        .iter()
        .filter(|r| r.url.path().contains("/send/"))
        .count();
    let result = manager
        .send_thread_message(
            &pane.subscription.view,
            submission(pane.subscription.generation),
            "continue after redaction",
            None,
            None,
            &[],
        )
        .await;
    if result.is_ok() {
        let raw = tokio::time::timeout(WAIT, capture)
            .await
            .expect("continuation PUT")
            .expect("fixture value is present and valid");
        let plain: Value = if e2ee {
            peer_room
                .decrypt_event(raw.cast_ref_unchecked(), None)
                .await
                .expect("fixture value is present and valid")
                .raw()
                .deserialize_as()
                .expect("fixture value is present and valid")
        } else {
            raw.deserialize_as().expect("valid captured event")
        };
        let relation = &plain["content"]["m.relates_to"];
        assert_eq!(
            relation["rel_type"], "m.thread",
            "redacted latest reply cannot change the destination relation"
        );
        assert_eq!(
            relation["event_id"],
            root.as_str(),
            "redacted latest reply cannot change the root"
        );
        let fallback = relation["m.in_reply_to"]["event_id"]
            .as_str()
            .expect("fallback target");
        assert!(
            expected[..expected.len() - 1]
                .iter()
                .any(|id| id.as_str() == fallback),
            "fallback must name a renderable A member, not the redacted latest reply"
        );
    } else {
        assert_eq!(
            server
                .received_requests()
                .await
                .expect("fixture value is present and valid")
                .iter()
                .filter(|r| r.url.path().contains("/send/"))
                .count(),
            sends,
            "refusal cannot post an event"
        );
    }
    drop(guard);
    tokio::time::timeout(WAIT, async {
        while !room
            .send_queue()
            .subscribe()
            .await
            .expect("read SDK send queue")
            .0
            .is_empty()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("accepted continuation drains before rejection probes");
}

async fn verify_rejections(
    server: &MatrixMockServer,
    room: &matrix_sdk::Room,
    manager: &TimelineManager,
    pane: &Mirror,
) {
    let id = room.room_id();
    let f = EventFactory::new().room(id).sender(room.own_user_id());
    // These guards must reject before any new queue entry or wire PUT exists.
    let before = room
        .send_queue()
        .subscribe()
        .await
        .expect("read SDK send queue")
        .0
        .len();
    let sends_before = server
        .received_requests()
        .await
        .expect("fixture value is present and valid")
        .iter()
        .filter(|r| r.url.path().contains("/send/"))
        .count();
    let foreign = event_id();
    let other_root = event_id();
    let bad = f
        .text_msg("other thread")
        .event_id(&foreign)
        .in_thread(&other_root, &other_root);
    server
        .mock_room_event()
        .match_event_id()
        .ok(bad.into())
        .mount()
        .await;
    assert!(
        manager
            .send_thread_message(
                &pane.subscription.view,
                submission(pane.subscription.generation),
                "rejected",
                None,
                Some(foreign.as_str()),
                &[]
            )
            .await
            .is_err()
    );
    let missing = event_id();
    Mock::given(method("GET"))
        .and(path(format!(
            "/_matrix/client/v3/rooms/{id}/event/{missing}"
        )))
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_json(json!({"errcode":"M_NOT_FOUND","error":"missing"})),
        )
        .mount(server)
        .await;
    assert!(
        manager
            .send_thread_message(
                &pane.subscription.view,
                submission(pane.subscription.generation),
                "rejected",
                None,
                Some(missing.as_str()),
                &[]
            )
            .await
            .is_err()
    );
    manager
        .close_scoped_timeline(&pane.subscription.view, Some(pane.subscription.generation))
        .await;
    assert!(
        manager
            .send_thread_message(
                &pane.subscription.view,
                submission(pane.subscription.generation),
                "stale",
                None,
                None,
                &[]
            )
            .await
            .is_err()
    );
    assert_eq!(
        room.send_queue()
            .subscribe()
            .await
            .expect("read SDK send queue")
            .0
            .len(),
        before
    );
    assert_eq!(
        server
            .received_requests()
            .await
            .expect("fixture value is present and valid")
            .iter()
            .filter(|r| r.url.path().contains("/send/"))
            .count(),
        sends_before
    );
}

fn assert_wire_relations(
    plain: &Value,
    intent: &str,
    root: &EventId,
    expected: &mut Vec<OwnedEventId>,
    sent: &EventId,
    peer_id: &matrix_sdk::ruma::UserId,
) {
    let rel = &plain["content"]["m.relates_to"];
    if intent == "ordinary" {
        assert!(rel.get("rel_type").is_none());
        assert_eq!(rel["m.in_reply_to"]["event_id"], root.as_str());
    } else {
        assert_eq!(rel["rel_type"], "m.thread");
        assert_eq!(rel["event_id"], root.as_str());
        let target = if intent == "explicit" {
            &expected[1]
        } else {
            expected.last().expect("thread contains its root")
        };
        assert_eq!(rel["m.in_reply_to"]["event_id"], target.as_str());
        assert_eq!(
            rel["is_falling_back"].as_bool().unwrap_or(false),
            intent != "explicit"
        );
        let html = plain["content"]["formatted_body"]
            .as_str()
            .expect("formatted body");
        assert!(html.contains("<strong>fixture</strong>") && !html.contains("<script>"));
        assert!(
            plain["content"]["m.mentions"]["user_ids"]
                .as_array()
                .expect("fixture value is present and valid")
                .contains(&json!(peer_id))
        );
        expected.push(sent.to_owned());
    }
}

async fn assert_submission_marker(
    plain: &Value,
    intent: &str,
    submission_id: Uuid,
    manager: &TimelineManager,
    room: &matrix_sdk::Room,
    pane: &Mirror,
) {
    if intent == "ordinary" {
        assert!(plain["content"].get("chat.tungstn.submission_id").is_none());
    } else {
        assert_eq!(
            plain["content"]["chat.tungstn.submission_id"],
            submission_id.to_string()
        );
        manager
            .send_thread_message(
                &pane.subscription.view,
                ThreadSubmission {
                    id: submission_id,
                    generation: pane.subscription.generation,
                },
                intent,
                None,
                None,
                &[],
            )
            .await
            .expect("replayed IPC admission is idempotent");
        assert_eq!(
            manager
                .check_thread_submission(
                    &RoomHandle::from_matrix_room("sender", room.clone()),
                    &pane.subscription.view,
                    submission_id
                )
                .await
                .expect("check accepted admission"),
            ThreadSubmissionState::Accepted
        );
    }
}
