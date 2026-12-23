//! T2 recovery through the projected subscription used by the desktop.
use super::*;

#[tokio::test]
async fn production_recovered_paged_redaction_and_room_control_after_reconnect() {
    Box::pin(recovery_run(ThreadingSupport::Disabled)).await;
}

#[tokio::test]
async fn b0_threading_mode_recovered_paged_redaction_and_room_control_after_reconnect() {
    Box::pin(recovery_run(ThreadingSupport::Enabled {
        with_subscriptions: false,
    }))
    .await;
}

async fn recovery_run(threading: ThreadingSupport) {
    let server = MatrixMockServer::new().await;
    let id = room_id();
    let [a, old, paged, prior, entry, control, after] = std::array::from_fn(|_| event_id());
    let (reader, room, sender) =
        prepare_room_with_threading(&server, true, &id, &old, threading).await;
    let sender = sender.expect("fixture has a sending device");
    let alice = user_id!("@alice:localhost");
    let factory = EventFactory::new().room(&id).sender(alice);
    let message = || json!({"msgtype":"m.text","body":"fixture"});
    let reply = |previous: &EventId| {
        json!({"msgtype":"m.text","body":"fixture reply","m.relates_to":{
        "rel_type":"m.thread","event_id":a,"m.in_reply_to":{"event_id":previous},"is_falling_back":true}})
    };
    let (capture, historical_key) = server.mock_capture_put_to_device(alice).await;
    let root = encrypted::capture_encrypted(&server, &sender, &a, message()).await;
    let older = encrypted::capture_encrypted(&server, &sender, &old, reply(&a)).await;
    let victim = encrypted::capture_encrypted(&server, &sender, &paged, reply(&old)).await;
    let prior_target = encrypted::capture_encrypted(&server, &sender, &prior, reply(&a)).await;
    let historical_key = tokio::time::timeout(WAIT, historical_key)
        .await
        .expect("old session");
    drop(capture);
    sender
        .discard_room_key()
        .await
        .expect("rotate sender session");
    let (_capture, live_key) = server.mock_capture_put_to_device(alice).await;
    let visible = encrypted::capture_encrypted(&server, &sender, &entry, reply(&paged)).await;
    let live_control = encrypted::capture_encrypted(&server, &sender, &control, message()).await;
    let live_key = tokio::time::timeout(WAIT, live_key)
        .await
        .expect("current session");
    server
        .mock_sync()
        .ok_and_run(&reader, |sync| {
            sync.add_to_device_event(live_key.deserialize_as().expect("current key"));
        })
        .await;

    let dir = tempfile::tempdir().expect("fixture directory");
    let bus = Arc::new(EventBus::new());
    let search =
        Arc::new(SearchIndexService::open(dir.path().join("index.sqlite")).expect("test index"));
    let manager = TimelineManager::new(bus.clone(), search.clone());
    let user = room.own_user_id().to_string();
    let updates = bus.subscribe();
    let mut main = Mirror::new(
        manager
            .open_timeline("reader", room.clone(), user.clone())
            .await
            .expect("open main"),
        updates,
    );
    let service = active_room_sync(&reader).await;
    let list = service.room_list_service();
    list.set_room_subscriptions(&[&id]).await;
    let mut sync = Box::pin(list.sync());
    let redact = |target: &EventId| {
        factory
            .redaction(target)
            .event_id(event_id())
            .server_ts(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now())
            .into_raw_sync()
    };
    sync_batch(
        &server,
        &mut sync,
        &id,
        1,
        json!([live_control, visible, redact(&prior)]),
    )
    .await;
    main.expect_ids(&[&control]).await;
    let updates = bus.subscribe();
    let scope = TimelineScope::Thread {
        root_event_id: a.to_string(),
    };
    let mut pane = Mirror::new(
        manager
            .open_scoped_timeline(
                "reader",
                room.clone(),
                user,
                scope,
                main.subscription.generation,
            )
            .await
            .expect("open A from the visible reply"),
        updates,
    );
    Mock::given(method("GET"))
        .and(path(format!("/_matrix/client/v3/rooms/{id}/event/{a}")))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(encrypted::history_event(&root, &id)),
        )
        .mount(&server)
        .await;
    let view = pane.subscription.view.clone();
    let generation = pane.subscription.generation;
    let get_root = || manager.resolve_thread_root(&view, generation);
    let _edits = Mock::given(method("GET"))
        .and(path(format!(
            "/_matrix/client/v1/rooms/{id}/relations/{a}/m.replace"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"chunk":[]})))
        .mount_as_scoped(&server)
        .await;
    let detached = get_root()
        .await
        .expect("lookup before paginating")
        .expect("original");
    assert_eq!(detached.remote_event_id.as_deref(), Some(a.as_str()));
    assert!(matches!(detached.content, EventContent::Encrypted { .. }));
    assert!(detached.raw_json.is_none());
    let mut root_changes = bus.subscribe();
    page_recovery_history(&manager, &pane.subscription, &server,
        &format!("/_matrix/client/v1/rooms/{id}/relations/{a}"), [
        (
            None,
            json!({"chunk":[encrypted::history_event(&victim, &id)],"next_batch":"older"}),
            false,
        ),
        (
            Some("older"),
            json!({"chunk":[],"next_batch":"last"}),
            false,
        ),
        (
            Some("last"),
            json!({"chunk":[encrypted::history_event(&older, &id), encrypted::history_event(&prior_target, &id)]}),
            true,
        ),
]).await;

    pane.expect_state("withheld-key history has three placeholders", |items| {
        [&a, &old, &paged].into_iter().all(|id| {
            find_row(items, id).is_some_and(|e| matches!(e.content, EventContent::Encrypted { .. }))
        })
    })
    .await;
    let identities: Vec<_> = pane
        .items
        .iter()
        .filter_map(TimelineItemData::as_event)
        .map(|e| e.timeline_item_id.clone())
        .collect();
    server
        .mock_sync()
        .ok_and_run(&reader, |sync| {
            sync.add_to_device_event(
                historical_key
                    .deserialize_as()
                    .expect("withheld historical key"),
            );
        })
        .await;
    expect_root_change(
        &mut root_changes,
        &view,
        generation,
        tungstn_core::event_bus::ThreadRootChange::KeysReceived,
    )
    .await;
    let recovered = get_root()
        .await
        .expect("re-resolve after key delivery")
        .expect("original");
    assert_eq!(recovered.timeline_item_id, detached.timeline_item_id);
    assert!(matches!(recovered.content, EventContent::Text { .. }));
    pane.expect_state("the same rows become readable in place", |items| {
        let rows = items.iter().filter_map(TimelineItemData::as_event);
        rows.clone().map(|e| &e.timeline_item_id).eq(&identities)
            && rows.into_iter().all(|e| {
                e.remote_event_id.as_deref() == Some(prior.as_str())
                    || matches!(e.content, EventContent::Text { .. })
            })
    })
    .await;
    let edit = encrypted::capture_encrypted(&server, &sender, &event_id(),
        json!({"msgtype":"m.text","body":"* edited fixture","m.new_content":{"msgtype":"m.text","body":"edited fixture"},
            "m.relates_to":{"rel_type":"m.replace","event_id":old}})).await;
    let marker = encrypted::capture_encrypted(&server, &sender, &after, reply(&old)).await;
    drop(sync);
    let mut resumed = Box::pin(list.sync());
    sync_batch(
        &server,
        &mut resumed,
        &id,
        2,
        json!([
            live_control,
            edit,
            factory
                .reaction(&old, "+")
                .event_id(event_id())
                .into_raw_sync(),
            redact(&paged),
            redact(&control),
            marker
        ]),
    )
    .await;
    main.expect_state("live room redaction control", |items| {
        items
            .iter()
            .filter_map(TimelineItemData::as_event)
            .any(|e| e.remote_event_id.as_deref() == Some(control.as_str()) && e.is_redacted)
    })
    .await;
    verify_reconnected_history(&mut pane, [&a, &prior, &old, &paged, &entry, &after]).await;
    manager.close_scoped_timeline(&view, Some(generation)).await;
    verify_reopened_tombstones(
        &manager,
        &search,
        &room,
        main.subscription.generation,
        &a,
        &entry,
    )
    .await;
    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
}

async fn page_recovery_history(
    manager: &TimelineManager,
    subscription: &TimelineOpen,
    server: &MatrixMockServer,
    route_path: &str,
    pages: [(Option<&str>, serde_json::Value, bool); 3],
) {
    for (cursor, response, terminal) in pages {
        let mut route = Mock::given(method("GET")).and(path(route_path));
        if let Some(from) = cursor {
            route = route.and(wiremock::matchers::query_param("from", from));
        }
        let _page = route
            .respond_with(ResponseTemplate::new(200).set_body_json(response))
            .expect(1)
            .mount_as_scoped(server)
            .await;
        let page = manager
            .paginate_with_limit(
                subscription.view.clone(),
                Some(subscription.generation),
                TimelinePaginationDirection::Backward,
                1,
            )
            .await
            .expect("page authorized encrypted A");
        assert_eq!(page.hit_boundary, terminal);
        if cursor == Some("older") {
            assert_eq!(page.item_count_after, page.item_count_before);
        }
    }
}

async fn verify_reopened_tombstones(
    manager: &TimelineManager,
    search: &SearchIndexService,
    room: &matrix_sdk::Room,
    parent_generation: u64,
    root: &EventId,
    entry: &EventId,
) {
    // The application's sync observer records these independently, even with the pane closed.
    // Keep the SDK history stale to exercise a reopen after those raw redactions aged out.
    search
        .redact_event("reader", room.room_id().as_str(), root.as_str())
        .await
        .expect("remember original redaction");
    search
        .redact_event("reader", room.room_id().as_str(), entry.as_str())
        .await
        .expect("remember reply redaction");
    let reopened = manager
        .open_scoped_timeline(
            "reader",
            room.clone(),
            room.own_user_id().to_string(),
            TimelineScope::Thread {
                root_event_id: root.to_string(),
            },
            parent_generation,
        )
        .await
        .expect("reopen old A from stale SDK history");
    let original = manager
        .resolve_thread_root(&reopened.view, reopened.generation)
        .await
        .expect("lookup redacted original")
        .expect("tombstone");
    assert!(original.is_redacted && original.raw_json.is_none());
    let reply = find_row(&reopened.initial_items, entry).expect("reopened authorized reply");
    assert!(
        reply.is_redacted
            && matches!(reply.content, EventContent::Redacted)
            && reply.raw_json.is_none()
    );
}

fn find_row<'a>(
    items: &'a [TimelineItemData],
    id: &EventId,
) -> Option<&'a tungstn_ipc_types::TimelineEventData> {
    items
        .iter()
        .filter_map(TimelineItemData::as_event)
        .find(|e| e.remote_event_id.as_deref() == Some(id.as_str()))
}

async fn verify_reconnected_history(pane: &mut Mirror, ids: [&EventId; 6]) {
    let [_, prior, old, paged, _, marker] = ids;
    pane.expect_state("edit, marker and paged redaction after reconnect", |items| {
        find_row(items, marker).is_some()
            && find_row(items, old).is_some_and(|e| e.is_edited && e.reactions.iter().any(|g| g.key == "+" && g.count == 1) && matches!(&e.content, EventContent::Text { body, .. } if body == "edited fixture"))
            && find_row(items, paged).is_none_or(|e| e.is_redacted)
    }).await;
    for target in [prior, paged] {
        if let Some(e) = find_row(&pane.items, target) {
            assert!(
                e.is_redacted && matches!(e.content, EventContent::Redacted),
                "redactions must survive paging, key delivery, and reconnect"
            );
            assert!(
                e.raw_json
                    .as_ref()
                    .is_none_or(|raw| raw.pointer("/content/body").is_none())
            );
        }
    }
    let expected: Vec<_> = ids
        .into_iter()
        .filter(|id| (*id != prior && *id != paged) || find_row(&pane.items, id).is_some())
        .collect();
    pane.expect_ids(&expected).await;
}

#[tokio::test]
async fn production_concealed_root_keeps_permitted_replies_and_retries() {
    let server = MatrixMockServer::new().await;
    let id = room_id();
    let (reader, room, _) = prepare_room(&server, false, &id, &event_id()).await;
    let user = room.own_user_id().to_string();
    let factory = EventFactory::new().room(&id).sender(User::Bob);
    let dir = tempfile::tempdir().expect("fixture directory");
    let bus = Arc::new(EventBus::new());
    let manager = TimelineManager::new(
        bus.clone(),
        Arc::new(SearchIndexService::open(dir.path().join("index.sqlite")).expect("test index")),
    );
    let main = manager
        .open_timeline("reader", room.clone(), user.clone())
        .await
        .expect("open main");
    for (status, code) in [(403, "M_FORBIDDEN"), (404, "M_NOT_FOUND")] {
        let [root, visible, recent, old] = std::array::from_fn(|_| event_id());
        let reply = |event: &EventId| {
            factory
                .text_msg("fixture")
                .event_id(event)
                .in_thread(&root, &root)
        };
        server
            .sync_room(
                &reader,
                JoinedRoomBuilder::new(&id).add_timeline_event(reply(&visible)),
            )
            .await;
        let updates = bus.subscribe();
        let mut pane = Mirror::new(
            manager
                .open_scoped_timeline(
                    "reader",
                    room.clone(),
                    user.clone(),
                    TimelineScope::Thread {
                        root_event_id: root.to_string(),
                    },
                    main.generation,
                )
                .await
                .expect("open concealed A"),
            updates,
        );
        let relations = format!("/_matrix/client/v1/rooms/{id}/relations/{root}");
        let root_route = format!("/_matrix/client/v3/rooms/{id}/event/{root}");
        let first = Mock::given(method("GET"))
            .and(path(&relations))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({"chunk":[reply(&recent).into_raw_timeline()],"next_batch":"last"}),
            ))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let view = pane.subscription.view.clone();
        let generation = pane.subscription.generation;
        let page = || {
            manager.paginate_with_limit(
                view.clone(),
                Some(generation),
                TimelinePaginationDirection::Backward,
                1,
            )
        };
        assert!(!page().await.expect("permitted history").hit_boundary);
        pane.expect_ids(&[&recent, &visible]).await;
        drop(first);
        let _final = Mock::given(method("GET"))
            .and(path(&relations))
            .and(wiremock::matchers::query_param("from", "last"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"chunk":[reply(&old).into_raw_timeline()]})),
            )
            .expect(2)
            .mount_as_scoped(&server)
            .await;
        let denied = Mock::given(method("GET"))
            .and(path(&root_route))
            .respond_with(
                ResponseTemplate::new(status)
                    .set_body_json(json!({"errcode":code,"error":"unavailable"})),
            )
            .expect(2)
            .mount_as_scoped(&server)
            .await;
        let lookup = manager
            .resolve_thread_root(&view, generation)
            .await
            .expect_err("concealed original");
        assert!(
            matches!(lookup, tungstn_core::error::CoreError::MatrixApi {code:Some(ref http), ..} if http == &status.to_string())
        );
        let error = page().await.expect_err("concealed root");
        assert!(
            matches!(error, tungstn_core::error::CoreError::MatrixApi {code:Some(ref http), ..} if http == &status.to_string())
        );
        pane.expect_ids(&[&recent, &visible]).await;
        drop(denied);
        let _restored = Mock::given(method("GET"))
            .and(path(&root_route))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(
                    factory
                        .text_msg("fixture")
                        .event_id(&root)
                        .into_raw_timeline(),
                ),
            )
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        assert!(
            page()
                .await
                .expect("retry the same generation")
                .hit_boundary
        );
        pane.expect_ids(&[&root, &old, &recent, &visible]).await;
        manager.close_scoped_timeline(&view, Some(generation)).await;
    }
    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
}

async fn expect_root_change(
    updates: &mut Receiver<AppEvent>,
    view: &TimelineView,
    generation: u64,
    expected: tungstn_core::event_bus::ThreadRootChange,
) {
    tokio::time::timeout(WAIT, async {
        loop {
            if let AppEvent::ThreadRootChanged {
                view: event_view,
                generation: event_generation,
                change,
            } = updates.recv().await.expect("active bus")
                && event_view == *view
                && event_generation == generation
                && change == expected
            {
                break;
            }
        }
    })
    .await
    .expect("detached root change reaches the active reader");
}

#[tokio::test]
async fn detached_root_applies_authorized_edits_and_redaction_without_paging() {
    use tungstn_core::event_bus::ThreadRootChange;
    let server = MatrixMockServer::new().await;
    let id = room_id();
    let [root, historical, late, invalid] = std::array::from_fn(|_| event_id());
    let (client, room, _) = prepare_room(&server, false, &id, &event_id()).await;
    let factory = EventFactory::new().room(&id).sender(User::Bob);
    let dir = tempfile::tempdir().expect("fixture directory");
    let bus = Arc::new(EventBus::new());
    let manager = TimelineManager::new(
        bus.clone(),
        Arc::new(SearchIndexService::open(dir.path().join("index.sqlite")).expect("test index")),
    );
    let main = manager
        .open_timeline("reader", room.clone(), room.own_user_id().to_string())
        .await
        .expect("open main");
    let scope = TimelineScope::Thread {
        root_event_id: root.to_string(),
    };
    let pane = manager
        .open_scoped_timeline(
            "reader",
            room.clone(),
            room.own_user_id().to_string(),
            scope,
            main.generation,
        )
        .await
        .expect("open pane");
    let edit = |id: &EventId, sender: &str, ts: u64, text: &str| {
        json!({
            "room_id":room.room_id(), "event_id":id, "sender":sender, "origin_server_ts":ts, "type":"m.room.message",
            "content":{"msgtype":"m.text", "body":"* fallback", "m.new_content":{"msgtype":"m.text","body":text},
                "m.relates_to":{"rel_type":"m.replace", "event_id":root}}
        })
    };
    let _original = Mock::given(method("GET"))
        .and(path(format!("/_matrix/client/v3/rooms/{id}/event/{root}")))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(
                factory
                    .text_msg("original")
                    .event_id(&root)
                    .into_raw_timeline(),
            ),
        )
        .mount_as_scoped(&server)
        .await;
    let _edits = Mock::given(method("GET"))
        .and(path(format!(
            "/_matrix/client/v1/rooms/{id}/relations/{root}/m.replace"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"chunk":[
            edit(&invalid, "@other:fixture", 300, "invalid"),
            edit(&historical, User::Bob.as_str(), 100, "first edit")
        ]})))
        .mount_as_scoped(&server)
        .await;
    let lookup = || manager.resolve_thread_root(&pane.view, pane.generation);
    let first = lookup()
        .await
        .expect("resolve historical root")
        .expect("authorized original");
    assert!(
        first.is_edited
            && matches!(&first.content, EventContent::Text {body, ..} if body == "first edit")
    );
    assert!(first.raw_json.is_none());
    let service = active_room_sync(&client).await;
    let list = service.room_list_service();
    list.set_room_subscriptions(&[&id]).await;
    let mut sync = Box::pin(list.sync());
    let mut changes = bus.subscribe();
    sync_batch(
        &server,
        &mut sync,
        &id,
        1,
        json!([edit(&late, User::Bob.as_str(), 200, "late edit")]),
    )
    .await;
    expect_root_change(
        &mut changes,
        &pane.view,
        pane.generation,
        ThreadRootChange::Edited,
    )
    .await;
    let later = lookup()
        .await
        .expect("refresh edited detached root")
        .expect("authorized");
    assert_eq!(later.timeline_item_id, first.timeline_item_id);
    assert!(
        later.is_edited
            && matches!(&later.content, EventContent::Text {body, ..} if body == "late edit")
    );
    sync_batch(
        &server,
        &mut sync,
        &id,
        2,
        json!([factory
            .redaction(&late)
            .event_id(event_id())
            .into_raw_sync()]),
    )
    .await;
    expect_root_change(
        &mut changes,
        &pane.view,
        pane.generation,
        ThreadRootChange::RelationRedacted,
    )
    .await;
    let reverted = lookup()
        .await
        .expect("refresh after edit redaction")
        .expect("original");
    assert!(!matches!(&reverted.content, EventContent::Text {body, ..} if body == "late edit"));
    sync_batch(
        &server,
        &mut sync,
        &id,
        3,
        json!([factory
            .redaction(&root)
            .event_id(event_id())
            .into_raw_sync()]),
    )
    .await;
    expect_root_change(
        &mut changes,
        &pane.view,
        pane.generation,
        ThreadRootChange::Redacted,
    )
    .await;
    let deleted = lookup()
        .await
        .expect("refresh redacted root")
        .expect("tombstone");
    assert!(
        deleted.is_redacted
            && matches!(deleted.content, EventContent::Redacted)
            && deleted.raw_json.is_none()
    );
    manager
        .close_scoped_timeline(&pane.view, Some(pane.generation))
        .await;
    assert!(lookup().await.is_err());
    assert!(
        manager
            .resolve_thread_root(&main.view, main.generation)
            .await
            .is_err()
    );
    manager.close_all_timelines().await;
    manager.shutdown_indexing().await.expect("join worker");
}
