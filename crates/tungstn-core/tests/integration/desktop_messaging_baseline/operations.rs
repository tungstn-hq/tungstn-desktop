use super::*;
use matrix_sdk::{
    ruma::{
        api::client::receipt::create_receipt::v3::ReceiptType,
        events::{
            AnySyncTimelineEvent,
            receipt::ReceiptThread,
            relation::Reply,
            room::message::{Relation, RoomMessageEventContent},
        },
        serde::Raw,
    },
    test_utils::mocks::RoomContextResponseTemplate,
};
use matrix_sdk_test::JoinedRoomBuilder;
use matrix_sdk_ui::timeline::{
    TimelineEventFocusThreadMode, thread_list_service::ThreadListService,
};
use wiremock::matchers::path_regex;

fn transaction_id(request: &Request) -> &str {
    request
        .url
        .path_segments()
        .and_then(|mut path| path.next_back())
        .expect("send URL contains a transaction ID")
}

#[tokio::test]
async fn first_followup_explicit_and_prebuilt_reply_have_distinct_wire_relations() {
    let server = MatrixMockServer::new().await;
    let client = threaded_client(&server).await;
    let room_id = room_id();
    let room = server.sync_joined_room(&client, &room_id).await;
    let a = event_id();
    let f = EventFactory::new().room(&room_id).sender(User::Bob);
    let msg = || f.text_msg("fixture").event_id(&a);
    server
        .mock_room_event()
        .match_event_id()
        .ok(msg().into())
        .mount()
        .await;
    server.mock_room_state_encryption().plain().mount().await;
    let view = thread(&room, &a).await;
    let (mut items, mut changes) = view.subscribe().await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&room_id).add_timeline_event(msg()),
        )
        .await;
    expect_stream(&mut items, &mut changes, &[&a]).await;
    let mut history = vec![a.clone()];
    for intent in ["first", "followup", "explicit", "prebuilt"] {
        let sent = event_id();
        let (capture, mock) = server
            .mock_room_send()
            .ok_with_capture(sent.clone(), room.own_user_id());
        let _reply = mock.mount_as_scoped().await;
        let mut content = RoomMessageEventContent::text_plain("fixture");
        let previous = history.last().expect("thread starts with its root");
        let _handle = match intent {
            "explicit" => view
                .send_reply(content.into(), history[1].clone())
                .await
                .expect("send intentional reply"),
            "prebuilt" => {
                // The existing Tungstn ordinary reply builder sets this relation before send.
                content.relates_to = Some(Relation::Reply(Reply::with_event_id(a.clone())));
                view.send(content.into())
                    .await
                    .expect("send prebuilt ordinary reply")
            }
            _ => view
                .send(content.into())
                .await
                .expect("send thread message"),
        };
        let raw = tokio::time::timeout(WAIT, capture)
            .await
            .expect("send capture timed out")
            .expect("capture sent event");
        let mut raw: Value = raw.deserialize_as().expect("decode captured send");
        let requests = server
            .received_requests()
            .await
            .expect("mock recorded requests");
        let request = requests
            .iter()
            .rev()
            .find(|r| r.url.path().contains("/send/m.room.message/"))
            .expect("find message PUT");
        let transaction = transaction_id(request);
        assert!(!transaction.is_empty());
        let rel = &raw["content"]["m.relates_to"];
        if intent == "prebuilt" {
            assert!(rel.get("rel_type").is_none());
            assert_eq!(rel["m.in_reply_to"]["event_id"], a.as_str());
        } else {
            assert_eq!(rel["rel_type"], "m.thread");
            assert_eq!(rel["event_id"], a.as_str());
            if intent == "explicit" {
                assert_eq!(rel["m.in_reply_to"]["event_id"], history[1].as_str());
                assert!(!rel["is_falling_back"].as_bool().unwrap_or(false));
            } else {
                assert_eq!(rel["m.in_reply_to"]["event_id"], previous.as_str());
                assert_eq!(rel["is_falling_back"], true);
            }
            tokio::time::timeout(WAIT, async {
                loop {
                    let snapshot = view.items().await;
                    if snapshot.iter().filter_map(|i| i.as_event()).any(|e| {
                        e.transaction_id()
                            .is_some_and(|id| id.as_str() == transaction)
                            && e.event_id() == Some(&sent)
                    }) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("acknowledged local echo absent");
            history.push(sent.clone());
        }
        raw["unsigned"] = json!({"transaction_id":transaction});
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(&room_id).add_timeline_event(
                    serde_json::from_value::<Raw<AnySyncTimelineEvent>>(raw)
                        .expect("encode authoritative sync echo"),
                ),
            )
            .await;
        tokio::time::timeout(WAIT, async {
            loop {
                let snapshot = view.items().await;
                if ids(&snapshot) == history
                    && snapshot
                        .iter()
                        .filter_map(|i| i.as_event())
                        .all(|e| !e.is_local_echo())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("remote echo did not converge to one entry per thread send");
    }
}

#[tokio::test]
async fn event_focus_preserves_requested_target_in_both_client_modes() {
    for enabled in [false, true] {
        let server = MatrixMockServer::new().await;
        let client = if enabled {
            threaded_client(&server).await
        } else {
            server.client_builder().build().await
        };
        let id = room_id();
        let room = server.sync_joined_room(&client, &id).await;
        let (root, ordinary, reply, missing) = (event_id(), event_id(), event_id(), event_id());
        let f = EventFactory::new().room(&id).sender(User::Bob);
        for (target, kind) in [(&root, "main"), (&ordinary, "ordinary"), (&reply, "thread")] {
            let m = || {
                let m = f.text_msg("fixture").event_id(target);
                match kind {
                    "thread" => m.in_thread(&root, &root),
                    "ordinary" => m.reply_to(&root),
                    _ => m,
                }
            };
            let other_main = event_id();
            let other_a = event_id();
            let context = RoomContextResponseTemplate::new(m().into_event()).events_after(vec![
                f.text_msg("fixture").event_id(&other_main).into_event(),
                f.text_msg("fixture")
                    .event_id(&other_a)
                    .in_thread(&root, &root)
                    .into_event(),
            ]);
            let _ctx = server
                .mock_room_event_context()
                .match_event_id()
                .ok(context)
                .mount_as_scoped()
                .await;
            let _target = server
                .mock_room_event()
                .match_event_id()
                .ok(m().into())
                .mount_as_scoped()
                .await;
            for mode in [
                TimelineEventFocusThreadMode::Automatic {
                    hide_threaded_events: true,
                },
                TimelineEventFocusThreadMode::ForceThread,
            ] {
                let focus = room
                    .timeline_builder()
                    .with_focus(TimelineFocus::Event {
                        target: target.clone(),
                        num_context_events: 3,
                        thread_mode: mode,
                    })
                    .build()
                    .await
                    .expect("open focused timeline");
                let result = ids(&focus.items().await);
                assert!(result.contains(target));
                let main_context = kind != "thread"
                    && matches!(mode, TimelineEventFocusThreadMode::Automatic { .. });
                assert_eq!(result.contains(&other_main), main_context);
                assert_eq!(
                    result.contains(&other_a),
                    kind == "thread"
                        || (kind == "main" && mode == TimelineEventFocusThreadMode::ForceThread)
                );
            }
        }
        for status in [403u16, 404] {
            let code = if status == 403 {
                "M_FORBIDDEN"
            } else {
                "M_NOT_FOUND"
            };
            let response = ResponseTemplate::new(status)
                .set_body_json(json!({"errcode":code,"error":"unavailable"}));
            let guard = server
                .mock_room_event_context()
                .respond_with(response)
                .mount_as_scoped()
                .await;
            let failed = room
                .timeline_builder()
                .with_focus(TimelineFocus::Event {
                    target: missing.clone(),
                    num_context_events: 0,
                    thread_mode: TimelineEventFocusThreadMode::ForceThread,
                })
                .build()
                .await;
            assert!(failed.is_err());
            drop(guard);
        }
    }
}

#[tokio::test]
async fn receipts_encode_all_six_public_private_and_thread_combinations() {
    let server = MatrixMockServer::new().await;
    let client = threaded_client(&server).await;
    let id = room_id();
    let room = server.sync_joined_room(&client, &id).await;
    let a = event_id();
    Mock::given(method("POST"))
        .and(path_regex(r"/receipt/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(r"/account_data/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    for kind in [ReceiptType::Read, ReceiptType::ReadPrivate] {
        for scope in [
            ReceiptThread::Main,
            ReceiptThread::Thread(a.clone()),
            ReceiptThread::Unthreaded,
        ] {
            let target = event_id();
            room.send_single_receipt(kind.clone(), scope.clone(), target.clone())
                .await
                .expect("send scoped receipt");
            let requests = server
                .received_requests()
                .await
                .expect("mock recorded requests");
            let receipts: Vec<_> = requests
                .iter()
                .filter(|r| {
                    r.url.path().contains("/receipt/") && r.url.path().ends_with(target.as_str())
                })
                .collect();
            assert_eq!(receipts.len(), 1);
            assert!(
                receipts[0]
                    .url
                    .path()
                    .contains(&format!("/receipt/{kind}/"))
            );
            let body: Value = receipts[0].body_json().expect("decode receipt body");
            assert_eq!(
                body.get("thread_id").and_then(Value::as_str),
                scope.as_str()
            );
        }
    }
}

#[tokio::test]
async fn root_listing_recovers_after_an_unavailable_page_and_bounds_a_local_fallback() {
    use std::collections::BTreeSet;
    let server = MatrixMockServer::new().await;
    let client = threaded_client(&server).await;
    let id = room_id();
    let (a, b) = (event_id(), event_id());
    let f = EventFactory::new().room(&id).sender(User::Bob);
    let mut seed = JoinedRoomBuilder::new(&id)
        .add_timeline_event(f.text_msg("fixture").event_id(&a))
        .add_timeline_event(f.text_msg("fixture").in_thread(&a, &a).event_id(event_id()));
    for _ in 0..20 {
        seed = seed.add_timeline_event(f.text_msg("fixture").event_id(event_id()));
    }
    let recent = event_id();
    let room = server.sync_joined_room(&client, &id).await;
    let live = live_view(&room).await;
    let (mut window, mut updates) = live.subscribe().await;
    server
        .sync_room(
            &client,
            seed.add_timeline_event(f.text_msg("fixture").event_id(&b))
                .add_timeline_event(f.text_msg("fixture").in_thread(&b, &b).event_id(&recent)),
        )
        .await;
    tokio::time::timeout(WAIT, async {
        while !ids(&window).contains(&b) {
            for diff in updates.next().await.expect("room subscription is open") {
                diff.apply(&mut window);
            }
        }
    })
    .await
    .expect("room window did not reach its newest thread root");
    assert!(
        !ids(&window).contains(&recent),
        "main room timeline hides threaded replies"
    );
    let list = ThreadListService::new(room.clone());
    let fail = server
        .mock_room_threads()
        .error_unrecognized()
        .mount_as_scoped()
        .await;
    assert!(list.paginate().await.is_err());
    drop(fail);
    let count = server
        .received_requests()
        .await
        .expect("mock recorded requests")
        .len();
    let (cache, _handles) = room
        .client()
        .event_cache()
        .expect("event cache available")
        .room(room.room_id())
        .await
        .expect("room event cache");
    let mut bounded = Vec::with_capacity(20);
    cache
        .rfind_map_event_in_memory_by(|event| {
            bounded.push(event.clone());
            (bounded.len() == 20).then_some(())
        })
        .await
        .expect("scan recent room cache events");
    assert_eq!(bounded.len(), 20);
    let roots: BTreeSet<_> = bounded
        .into_iter()
        .filter_map(|e| matrix_sdk_base::serde_helpers::extract_thread_root(e.raw()))
        .collect();
    assert_eq!(roots, [b.clone()].into());
    assert_eq!(
        server
            .received_requests()
            .await
            .expect("mock recorded requests")
            .len(),
        count
    );
    let first = server
        .mock_room_threads()
        .ok(
            vec![f.text_msg("fixture").event_id(&b).into_raw_timeline()],
            Some("old".into()),
        )
        .mount_as_scoped()
        .await;
    list.paginate().await.expect("read first list page");
    drop(first);
    server
        .mock_room_threads()
        .match_from("old")
        .ok(
            vec![f.text_msg("fixture").event_id(&a).into_raw_timeline()],
            None,
        )
        .mount()
        .await;
    list.paginate().await.expect("read remaining list page");
    list.paginate()
        .await
        .expect("terminal list is already complete");
    let (items, _) = list.subscribe_to_items_updates();
    assert_eq!(
        items
            .iter()
            .map(|row| row.root_event.event_id.clone())
            .collect::<Vec<_>>(),
        [b, a]
    );
    assert_eq!(
        server
            .received_requests()
            .await
            .expect("mock recorded requests")
            .iter()
            .filter(|r| r.url.path().ends_with("/threads"))
            .count(),
        3
    );
}

#[tokio::test]
async fn losing_the_first_ack_retries_one_transaction_and_reconciles_one_remote_echo() {
    use std::sync::Mutex;
    let server = MatrixMockServer::new().await;
    let client = server
        .client_builder()
        .on_builder(|b| {
            // The SDK send queue supplies its own total request timeout. Limit the
            // transport's read instead, so the first accepted PUT loses its response.
            #[expect(
                clippy::disallowed_methods,
                reason = "Integration test configures a short read timeout against the local MatrixMockServer"
            )]
            let http_client = matrix_sdk::reqwest::Client::builder()
                .read_timeout(Duration::from_millis(500))
                .build()
                .expect("build transport with a short read timeout");
            b.http_client(http_client)
        })
        .build()
        .await;
    let id = room_id();
    let room = server.sync_joined_room(&client, &id).await;
    server.mock_room_state_encryption().plain().mount().await;
    let view = room.timeline().await.expect("open room timeline");
    let accepted = Arc::new(Mutex::new(Vec::new()));
    let attempts = accepted.clone();
    let remote = event_id();
    let acknowledged = remote.clone();
    Mock::given(method("PUT"))
        .and(path_regex(r"/send/m\.room\.message/"))
        .respond_with(move |request: &Request| {
            let mut receipt = attempts.lock().expect("request recorder lock is healthy");
            receipt.push(transaction_id(request).to_owned());
            let ok = ResponseTemplate::new(200).set_body_json(json!({"event_id":acknowledged}));
            if receipt.len() == 1 {
                ok.set_delay(Duration::from_secs(2))
            } else {
                ok
            }
        })
        .mount(&server)
        .await;
    view.send(RoomMessageEventContent::text_plain("fixture").into())
        .await
        .expect("queue message before connection loss");
    tokio::time::timeout(WAIT, async {
        loop {
            if ids(&view.items().await).contains(&remote) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("SDK never received a send acknowledgement");
    let attempts = accepted
        .lock()
        .expect("request recorder lock is healthy")
        .clone();
    assert_eq!(
        attempts.len(),
        2,
        "a lost response must trigger exactly one retry in this fixture"
    );
    assert_eq!(attempts[0], attempts[1]);
    let f = EventFactory::new().room(&id).sender(room.own_user_id());
    let echo = || {
        f.text_msg("fixture")
            .event_id(&remote)
            .unsigned_transaction_id(attempts[0].as_str().into())
    };
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&id).add_timeline_event(echo()),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&id).add_timeline_event(echo()),
        )
        .await;
    tokio::time::timeout(WAIT, async {
        loop {
            let items = view.items().await;
            if ids(&items) == [remote.clone()]
                && items
                    .iter()
                    .filter_map(|i| i.as_event())
                    .all(|e| !e.is_local_echo())
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("duplicate sync delivery left a local echo or a duplicate remote event");
}

#[tokio::test]
async fn a_concealed_root_preserves_loaded_replies_and_the_same_view_recovers_on_retry() {
    let server = MatrixMockServer::new().await;
    let client = threaded_client(&server).await;
    let id = room_id();
    let room = server.sync_joined_room(&client, &id).await;
    let f = EventFactory::new().room(&id).sender(User::Bob);
    for (status, code) in [(403, "M_FORBIDDEN"), (404, "M_NOT_FOUND")] {
        let (root, visible, oldest) = (event_id(), event_id(), event_id());
        let reply = |target: &EventId| {
            f.text_msg("fixture")
                .event_id(target)
                .in_thread(&root, &root)
                .into_raw_timeline()
        };
        let event_path = format!("/_matrix/client/v3/rooms/{id}/event/{root}");
        let relation_path = format!("/_matrix/client/v1/rooms/{id}/relations/{root}");
        let view = thread(&room, &root).await;
        assert!(ids(&view.items().await).is_empty());
        let first = Mock::given(method("GET"))
            .and(path(&relation_path))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"chunk":[reply(&visible)], "next_batch":"last"})),
            )
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        assert!(
            !view
                .paginate_backwards(1)
                .await
                .expect("read permitted page")
        );
        drop(first);
        let _terminal = Mock::given(method("GET"))
            .and(path(&relation_path))
            .and(wiremock::matchers::query_param("from", "last"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"chunk":[reply(&oldest)]})),
            )
            .expect(2)
            .mount_as_scoped(&server)
            .await;
        let denied = Mock::given(method("GET"))
            .and(path(&event_path))
            .respond_with(
                ResponseTemplate::new(status)
                    .set_body_json(json!({"errcode":code, "error":"unavailable"})),
            )
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        assert!(view.paginate_backwards(1).await.is_err());
        assert_eq!(
            ids(&view.items().await).as_slice(),
            std::slice::from_ref(&visible)
        );
        drop(denied);

        // Retrying the same view can now finish the historical page and restore the root.
        let _restored = Mock::given(method("GET"))
            .and(path(&event_path))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(f.text_msg("fixture").event_id(&root).into_raw_timeline()),
            )
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        assert!(
            view.paginate_backwards(1)
                .await
                .expect("retry page after access returns")
        );
        assert_eq!(ids(&view.items().await), [root, oldest, visible]);
    }
}

#[tokio::test]
async fn unsupported_thread_directory_reads_at_most_200_loaded_events_without_fetching_history() {
    use tungstn_core::room::RoomHandle;
    use tungstn_ipc_types::RoomThreadPage;

    let server = MatrixMockServer::new().await;
    let client = threaded_client(&server).await;
    let id = room_id();
    let (old, recent, detached, newest) = (event_id(), event_id(), event_id(), event_id());
    let f = EventFactory::new().room(&id).sender(User::Bob);
    let room = server.sync_joined_room(&client, &id).await;
    let live = live_view(&room).await;
    let (mut window, mut updates) = live.subscribe().await;
    let mut seed = JoinedRoomBuilder::new(&id)
        .add_state_event(
            f.member(User::Bob)
                .display_name("Bob")
                .avatar_url(matrix_sdk::ruma::mxc_uri!("mxc://example.org/bob")),
        )
        .add_timeline_event(f.text_msg("outside the cap").event_id(&old))
        .add_timeline_event(
            f.text_msg("old reply")
                .in_thread(&old, &old)
                .event_id(event_id()),
        );
    for _ in 0..200 {
        seed = seed.add_timeline_event(f.text_msg("room message").event_id(event_id()));
    }
    server
        .sync_room(
            &client,
            seed.add_timeline_event(f.text_msg("root").event_id(&recent))
                .add_timeline_event(
                    f.text_msg("recent reply")
                        .in_thread(&recent, &recent)
                        .event_id(event_id()),
                )
                .add_timeline_event(
                    f.text_msg("root outside cache")
                        .in_thread(&detached, &detached)
                        .event_id(&newest),
                ),
        )
        .await;
    tokio::time::timeout(WAIT, async {
        while !ids(&window).contains(&recent) {
            for diff in updates.next().await.expect("current room subscription") {
                diff.apply(&mut window);
            }
        }
    })
    .await
    .expect("room window reached the newest thread root");
    assert!(
        !ids(&window).contains(&newest),
        "main room timeline hides threaded replies"
    );
    let (cache, _handles) = room
        .client()
        .event_cache()
        .expect("event cache available")
        .room(room.room_id())
        .await
        .expect("room event cache");
    assert!(
        cache
            .find_event(&newest)
            .await
            .expect("cache lookup")
            .is_some(),
        "room cache retained the newest threaded reply"
    );

    let timeline = RoomHandle::from_matrix_room("reader", room).timeline();
    let denied = server
        .mock_room_threads()
        .respond_with(
            ResponseTemplate::new(403)
                .set_body_json(json!({"errcode":"M_FORBIDDEN","error":"denied"})),
        )
        .mount_as_scoped()
        .await;
    assert!(matches!(timeline.list_room_threads(None, false).await,
        Err(tungstn_core::error::CoreError::MatrixApi { kind, .. }) if kind == "M_FORBIDDEN"));
    drop(denied);

    server
        .mock_room_threads()
        .error_unrecognized()
        .mount()
        .await;
    let partial = timeline
        .list_room_threads(None, false)
        .await
        .expect("unsupported server falls back to cache");
    let RoomThreadPage::Loaded {
        rows,
        scanned_events,
    } = &partial
    else {
        panic!("expected partial history")
    };
    assert_eq!(*scanned_events, 200);
    assert_eq!(rows.len(), 2);
    let mounted = rows
        .iter()
        .find(|row| row.root_id == recent.as_str())
        .expect("mounted root");
    assert!(mounted.content.is_some());
    let author = mounted.root_sender.as_ref().expect("room author");
    assert_eq!(author.name, "Bob");
    assert_eq!(author.avatar_url.as_deref(), Some("mxc://example.org/bob"));
    let outside = rows
        .iter()
        .find(|row| row.root_id == detached.as_str())
        .expect("off-window root");
    assert!(outside.content.is_none() && outside.root_sender.is_none());
    let latest = outside.latest_reply.as_ref().expect("known reply");
    assert_eq!(latest.event_id, newest.as_str());
    assert_eq!(&latest.sender, author);
    let requests = server
        .received_requests()
        .await
        .expect("recorded HTTP requests")
        .len();
    assert_eq!(
        timeline
            .list_room_threads(None, true)
            .await
            .expect("local cache refresh"),
        partial
    );
    assert_eq!(
        server
            .received_requests()
            .await
            .expect("recorded HTTP requests")
            .len(),
        requests
    );
}
