//! Encrypted history reached only through the thread projection shares one search identity.
use super::*;
use tungstn_core::search::SearchScope;

async fn expect_search(search: &SearchIndexService, room: &RoomId, expected: &[(&EventId, &str)]) {
    tokio::time::timeout(WAIT, async {
        loop {
            let hits = search
                .search(
                    "reader".into(),
                    "needle".into(),
                    SearchScope::Room {
                        room_id: room.to_string(),
                    },
                    20,
                )
                .await
                .expect("query local encrypted search");
            let actual = hits
                .results
                .iter()
                .map(|r| (r.event_id.as_str(), r.body_preview.as_str()))
                .collect::<Vec<_>>();
            let expected = expected
                .iter()
                .map(|(id, body)| (id.as_str(), *body))
                .collect::<Vec<_>>();
            if actual == expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("search converges to one canonical event identity");
}

#[tokio::test]
async fn encrypted_paged_reply_search_survives_stale_projections_and_edit_redaction() {
    Box::pin(run()).await;
}

async fn run() {
    let server = MatrixMockServer::new().await;
    let id = room_id();
    let root = event_id();
    let reply = event_id();
    let edit = event_id();
    let (client, room, sender) = prepare_room(&server, true, &id, &reply).await;
    let sender = sender.expect("encrypted sender");
    let (_capture, key) = server
        .mock_capture_put_to_device(user_id!("@alice:localhost"))
        .await;
    let root_raw = encrypted::capture_encrypted(
        &server,
        &sender,
        &root,
        json!({"msgtype":"m.text","body":"thread root"}),
    )
    .await;
    let raw=encrypted::capture_encrypted(&server,&sender,&reply,json!({"msgtype":"m.text","body":"original needle",
        "m.relates_to":{"rel_type":"m.thread","event_id":root,"is_falling_back":true,"m.in_reply_to":{"event_id":root}}})).await;
    let key = tokio::time::timeout(WAIT, key)
        .await
        .expect("capture shared key");
    server
        .mock_sync()
        .ok_and_run(&client, |sync| {
            sync.add_to_device_event(key.deserialize_as().expect("room key"));
        })
        .await;
    let dir = tempfile::tempdir().expect("search directory");
    let index =
        Arc::new(SearchIndexService::open(dir.path().join("search.sqlite")).expect("search index"));
    let bus = Arc::new(EventBus::new());
    let manager = TimelineManager::new(bus.clone(), index.clone());
    let updates = bus.subscribe();
    let mut main = Mirror::new(
        manager
            .open_timeline("reader", room.clone(), room.own_user_id().to_string())
            .await
            .expect("main"),
        updates,
    );
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&id).add_timeline_event(root_raw.clone()),
        )
        .await;
    main.expect_ids(&[&root]).await;
    let (cache, _guard) = room
        .client()
        .event_cache()
        .expect("event cache available")
        .room(room.room_id())
        .await
        .expect("room cache");
    assert!(
        cache
            .find_event(&reply)
            .await
            .expect("cache lookup")
            .is_none(),
        "old reply absent before relation pagination"
    );
    let updates = bus.subscribe();
    let mut pane = Mirror::new(
        manager
            .open_scoped_timeline(
                "reader",
                room.clone(),
                room.own_user_id().to_string(),
                TimelineScope::Thread {
                    root_event_id: root.to_string(),
                },
                main.subscription.generation,
            )
            .await
            .expect("thread"),
        updates,
    );
    let _root = Mock::given(method("GET"))
        .and(path(format!("/_matrix/client/v3/rooms/{id}/event/{root}")))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(encrypted::history_event(&root_raw, &id)),
        )
        .mount_as_scoped(&server)
        .await;
    let _history = Mock::given(method("GET"))
        .and(path(format!(
            "/_matrix/client/v1/rooms/{id}/relations/{root}"
        )))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"chunk":[encrypted::history_event(&raw,&id)]})),
        )
        .mount_as_scoped(&server)
        .await;
    manager
        .paginate_with_limit(
            pane.subscription.view.clone(),
            Some(pane.subscription.generation),
            TimelinePaginationDirection::Backward,
            10,
        )
        .await
        .expect("page old encrypted reply");
    pane.expect_ids(&[&root, &reply]).await;
    let stale = pane
        .items
        .iter()
        .filter_map(TimelineItemData::as_event)
        .find(|r| r.remote_event_id.as_deref() == Some(reply.as_str()))
        .expect("paged reply")
        .clone();
    expect_search(&index, &id, &[(&reply, "original needle")]).await;
    // Original also arrives via room sync after the historical thread window has indexed it,
    // staying hidden from the main room timeline while populating the room event cache.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&id).add_timeline_event(raw.clone()),
        )
        .await;
    assert!(
        cache
            .find_event(&reply)
            .await
            .expect("cache lookup")
            .is_some(),
        "synced reply populated the room event cache"
    );
    main.expect_ids(&[&root]).await;
    let replacement=encrypted::capture_encrypted(&server,&sender,&edit,json!({"msgtype":"m.text","body":"* edited needle",
        "m.new_content":{"msgtype":"m.text","body":"edited needle"},"m.relates_to":{"rel_type":"m.replace","event_id":reply}})).await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&id).add_timeline_event(replacement),
        )
        .await;
    pane.expect_state("thread sees edit", |items| {
        items
            .iter()
            .filter_map(TimelineItemData::as_event)
            .any(|r| r.remote_event_id.as_deref() == Some(reply.as_str()) && r.is_edited)
    })
    .await;
    expect_search(&index, &id, &[(&reply, "edited needle")]).await;
    let edited = pane
        .items
        .iter()
        .filter_map(TimelineItemData::as_event)
        .find(|r| r.remote_event_id.as_deref() == Some(reply.as_str()))
        .expect("edited reply")
        .clone();
    index
        .apply_timeline_events("reader", id.as_str(), std::slice::from_ref(&stale))
        .await
        .expect("stale projection replay");
    expect_search(&index, &id, &[(&reply, "edited needle")]).await;
    let f = EventFactory::new()
        .room(&id)
        .sender(user_id!("@alice:localhost"));
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&id)
                .add_timeline_event(f.redaction(&edit).event_id(event_id()).into_raw_sync()),
        )
        .await;
    expect_search(&index, &id, &[(&reply, "original needle")]).await;
    index
        .apply_timeline_events("reader", id.as_str(), &[edited])
        .await
        .expect("stale edited projection replay");
    expect_search(&index, &id, &[(&reply, "original needle")]).await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&id)
                .add_timeline_event(f.redaction(&reply).event_id(event_id()).into_raw_sync()),
        )
        .await;
    // Wait for the real projection redaction before replaying the stale original.
    pane.expect_state("thread sees deletion", |items| {
        items
            .iter()
            .filter_map(TimelineItemData::as_event)
            .any(|r| r.remote_event_id.as_deref() == Some(reply.as_str()) && r.is_redacted)
    })
    .await;
    expect_search(&index, &id, &[]).await;
    index
        .apply_timeline_events("reader", id.as_str(), &[stale])
        .await
        .expect("stale deleted projection replay");
    expect_search(&index, &id, &[]).await;
    manager.close_all_timelines().await;
    manager.shutdown_indexing().await.expect("drain index");
}

#[tokio::test]
async fn detached_encrypted_context_edit_is_indexed_without_changing_public_raw_json() {
    Box::pin(detached_context()).await;
}

async fn detached_context() {
    let server = MatrixMockServer::new().await;
    let id = room_id();
    let original = event_id();
    let edit = event_id();
    let (client, room, sender) = prepare_room(&server, true, &id, &original).await;
    let sender = sender.expect("encrypted sender");
    let (_capture, key) = server
        .mock_capture_put_to_device(user_id!("@alice:localhost"))
        .await;
    let raw = encrypted::capture_encrypted(
        &server,
        &sender,
        &original,
        json!({"msgtype":"m.text","body":"original needle"}),
    )
    .await;
    let replacement=encrypted::capture_encrypted(&server,&sender,&edit,json!({"msgtype":"m.text","body":"* edited needle",
        "m.new_content":{"msgtype":"m.text","body":"edited needle"},"m.relates_to":{"rel_type":"m.replace","event_id":original}})).await;
    let key = tokio::time::timeout(WAIT, key)
        .await
        .expect("capture shared key");
    server
        .mock_sync()
        .ok_and_run(&client, |sync| {
            sync.add_to_device_event(key.deserialize_as().expect("room key"));
        })
        .await;
    let _context=Mock::given(method("GET")).and(path(format!("/_matrix/client/v3/rooms/{id}/context/{original}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event":encrypted::history_event(&raw,&id),"events_before":[],"events_after":[encrypted::history_event(&replacement,&id)],"state":[]})))
        .mount_as_scoped(&server).await;
    let dir = tempfile::tempdir().expect("search directory");
    let index =
        Arc::new(SearchIndexService::open(dir.path().join("search.sqlite")).expect("index"));
    let manager = TimelineManager::new(Arc::new(EventBus::new()), index.clone());
    let opened = manager
        .open_timeline_around_event(
            "reader",
            room.clone(),
            room.own_user_id().to_string(),
            original.as_str(),
            20,
        )
        .await
        .expect("focus old encrypted event");
    let row = opened
        .initial_events
        .iter()
        .find(|row| row.remote_event_id.as_deref() == Some(original.as_str()))
        .expect("exact event");
    assert!(row.is_edited);
    let public_raw = row.raw_json.as_ref().expect("public raw JSON");
    assert_eq!(public_raw["content"]["body"], json!("original needle"));
    assert!(
        public_raw
            .get("unsigned")
            .and_then(|u| u.get("m.relations"))
            .and_then(|r| r.get("m.replace"))
            .is_none(),
        "inspector retains original JSON without synthetic edits"
    );
    let (cache, _guard) = room
        .client()
        .event_cache()
        .expect("event cache available")
        .room(room.room_id())
        .await
        .expect("room cache");
    assert!(
        cache
            .find_event(&original)
            .await
            .expect("original lookup")
            .is_none(),
        "focused original remains detached"
    );
    assert!(
        cache
            .find_event_relations(&original, None)
            .await
            .expect("edit lookup")
            .is_empty(),
        "focused edit exists only in SDK timeline"
    );
    expect_search(&index, &id, &[(&original, "edited needle")]).await;
    let clear = room
        .decrypt_event(raw.cast_ref_unchecked(), None)
        .await
        .expect("decrypt original");
    let stale = tungstn_core::timeline::convert_timeline_event(&clear).expect("stale original row");
    index
        .apply_timeline_events("reader", id.as_str(), &[stale])
        .await
        .expect("replay original");
    expect_search(&index, &id, &[(&original, "edited needle")]).await;
    manager.close_all_timelines().await;
    manager.shutdown_indexing().await.expect("drain index");
}
