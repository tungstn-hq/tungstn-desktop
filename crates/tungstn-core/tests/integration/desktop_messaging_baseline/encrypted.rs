use super::*;
use matrix_sdk::{
    encryption::EncryptionSettings,
    ruma::{
        device_id,
        events::{AnySyncTimelineEvent, AnyTimelineEvent},
        serde::Raw,
        user_id,
    },
};

pub(super) async fn capture_encrypted(
    server: &MatrixMockServer,
    room: &matrix_sdk::Room,
    event: &EventId,
    content: Value,
) -> Raw<AnySyncTimelineEvent> {
    let (capture, mock) = server
        .mock_room_send()
        .ok_with_capture(event, room.own_user_id());
    let _guard = mock.mount_as_scoped().await;
    room.send_raw("m.room.message", content)
        .await
        .expect("send encrypted fixture event");
    let raw = tokio::time::timeout(WAIT, capture)
        .await
        .expect("encrypted send timed out")
        .expect("capture encrypted send");
    assert_eq!(
        raw.get_field::<String>("type")
            .expect("read encrypted event type")
            .as_deref(),
        Some("m.room.encrypted")
    );
    raw
}

// /relations and /event return full room events, whereas /sync omits the room ID.
pub(super) fn history_event(
    raw: &Raw<AnySyncTimelineEvent>,
    room: &RoomId,
) -> Raw<AnyTimelineEvent> {
    let mut event: Value = raw.deserialize_as().expect("decode sync event");
    event["room_id"] = json!(room);
    serde_json::from_value(event).expect("encode full room event")
}

async fn assert_decryption(view: &Timeline, ids: &[&EventId], missing: bool) {
    tokio::time::timeout(WAIT, async {
        loop {
            let items = view.items().await;
            let matches = ids.iter().all(|id| {
                let mut rows = items
                    .iter()
                    .filter_map(|i| i.as_event())
                    .filter(|e| e.event_id() == Some(*id));
                let found = rows.next().is_some_and(|e| {
                    if missing {
                        e.content().is_unable_to_decrypt()
                    } else {
                        e.content().as_message().is_some()
                    }
                });
                found && rows.next().is_none()
            });
            if matches {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect(if missing {
        "withheld-key placeholders absent"
    } else {
        "late key did not recover paged rows"
    });
}

#[tokio::test]
async fn two_encrypted_relation_pages_recover_after_the_withheld_key() {
    Box::pin(encrypted_history(false)).await;
}

#[tokio::test]
#[ignore = "Known SDK bug: a paged encrypted reply can remain readable after redaction and resync"]
async fn paged_encrypted_reply_redaction_is_visible_after_reconnect() {
    Box::pin(encrypted_history(true)).await;
}

async fn encrypted_history(require_paged_redaction: bool) {
    let server = MatrixMockServer::new().await;
    server.mock_crypto_endpoints_preset().await;
    let alice = user_id!("@alice:localhost");
    let bob = user_id!("@bob:localhost");
    let configure = |b: matrix_sdk::ClientBuilder| {
        b.with_encryption_settings(EncryptionSettings {
            auto_enable_cross_signing: true,
            ..Default::default()
        })
        .with_threading_support(ThreadingSupport::Enabled {
            with_subscriptions: false,
        })
    };
    let sender = server
        .client_builder_for_crypto_end_to_end(alice, device_id!("ALICE"))
        .on_builder(configure)
        .build()
        .await;
    let reader = server
        .client_builder_for_crypto_end_to_end(bob, device_id!("BOB"))
        .on_builder(configure)
        .build()
        .await;
    server.exchange_e2ee_identities(&sender, &reader).await;
    let id = room_id();
    let f = EventFactory::new().room(&id).sender(alice);
    let (a, old, recent, anchor) = (event_id(), event_id(), event_id(), event_id());
    let joined = joined_fixture(&id, alice, bob, &old).add_state_event(f.room_encryption());
    let sender_room = server.sync_room(&sender, joined.clone()).await;
    let reader_room = server.sync_room(&reader, joined).await;
    server
        .mock_get_members()
        .ok(vec![f.member(alice).into_raw(), f.member(bob).into_raw()])
        .mount()
        .await;
    assert_eq!(reader_room.pinned_event_ids(), Some(vec![old.clone()]));
    let base = || json!({"body":"fixture","msgtype":"m.text"});
    let make_reply = |root: &EventId, previous: &EventId| {
        let mut c = base();
        c["m.relates_to"] = json!({"rel_type":"m.thread","event_id":root,"is_falling_back":true,"m.in_reply_to":{"event_id":previous}});
        c
    };
    let (historical_capture, key) = server.mock_capture_put_to_device(alice).await;
    let root = capture_encrypted(&server, &sender_room, &a, base()).await;
    let key = tokio::time::timeout(WAIT, key)
        .await
        .expect("room key was not sent");
    let first = capture_encrypted(&server, &sender_room, &old, make_reply(&a, &a)).await;
    let last = capture_encrypted(&server, &sender_room, &recent, make_reply(&a, &old)).await;
    drop(historical_capture);
    sender_room
        .discard_room_key()
        .await
        .expect("rotate encryption session");
    let (_current_capture, current_key) = server.mock_capture_put_to_device(alice).await;
    let parked = capture_encrypted(&server, &sender_room, &anchor, base()).await;

    let current_key = tokio::time::timeout(WAIT, current_key)
        .await
        .expect("new session key was not sent");
    server
        .mock_sync()
        .ok_and_run(&reader, |s| {
            s.add_to_device_event(
                current_key
                    .deserialize_as()
                    .expect("decode current room key"),
            );
        })
        .await;
    let b = event_id();
    let b1 = event_id();
    let root_b = capture_encrypted(&server, &sender_room, &b, base()).await;
    let unread_b = capture_encrypted(&server, &sender_room, &b1, make_reply(&b, &b)).await;

    let service = active_room_sync(&reader).await;
    let list = service.room_list_service();
    list.set_room_subscriptions(&[&id]).await;
    let mut sync = Box::pin(list.sync());
    let live = live_view(&reader_room).await;
    let (mut main_items, mut main_updates) = live.subscribe().await;
    sync_batch(
        &server,
        &mut sync,
        &id,
        1,
        json!([parked, root_b, unread_b]),
    )
    .await;
    expect_stream(&mut main_items, &mut main_updates, &[&anchor, &b]).await;

    let view = thread(&reader_room, &a).await;
    let (mut thread_items, mut thread_updates) = view.subscribe().await;
    page_history(
        &server,
        &view,
        &id,
        &a,
        [
            history_event(&root, &id),
            history_event(&first, &id),
            history_event(&last, &id),
        ],
    )
    .await;
    expect_stream(&mut thread_items, &mut thread_updates, &[&a, &old, &recent]).await;
    assert_decryption(&view, &[&a, &old, &recent], true).await;
    assert_decryption(&live, &[&anchor, &b], false).await;
    server
        .mock_sync()
        .ok_and_run(&reader, |s| {
            s.add_to_device_event(key.deserialize_as().expect("decode historical room key"));
        })
        .await;
    assert_decryption(&live, &[&anchor], false).await;
    assert_decryption(&view, &[&a, &old, &recent], false).await;
    tokio::time::timeout(WAIT, async {
        while thread_items
            .iter()
            .filter_map(|row| row.as_event())
            .any(|row| row.content().is_unable_to_decrypt())
        {
            for change in thread_updates
                .next()
                .await
                .expect("thread subscription is open")
            {
                change.apply(&mut thread_items);
            }
        }
    })
    .await
    .expect("late key did not update the subscribed snapshot");
    assert_eq!(ids(&thread_items), [a.clone(), old.clone(), recent.clone()]);

    // Resume the same room-list connection after a break. Include a replay of B's
    // reply plus changes to A's paged-out items. The controller owns both projections.
    let edit = capture_encrypted(
        &server,
        &sender_room,
        &event_id(),
        json!({
            "msgtype":"m.text","body":"* updated fixture",
            "m.new_content":{"msgtype":"m.text","body":"updated fixture"},
            "m.relates_to":{"rel_type":"m.replace","event_id":old},
        }),
    )
    .await;
    let redact = |target: &EventId| {
        f.redaction(target)
            .event_id(event_id())
            .server_ts(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now())
            .into_raw_sync()
    };
    let redaction = redact(&recent);
    let live_control = redact(&b1);
    let reaction = f.reaction(&old, "+").event_id(event_id()).into_raw_sync();
    let latest_a = event_id();
    let new_a = capture_encrypted(&server, &sender_room, &latest_a, make_reply(&a, &old)).await;
    let marker = event_id();
    let marker_event = capture_encrypted(&server, &sender_room, &marker, base()).await;
    drop(sync);
    let mut resumed = Box::pin(list.sync());
    sync_batch(
        &server,
        &mut resumed,
        &id,
        2,
        json!([
            unread_b,
            edit,
            reaction,
            redaction,
            live_control,
            new_a,
            marker_event
        ]),
    )
    .await;
    expect_stream(&mut main_items, &mut main_updates, &[&anchor, &b, &marker]).await;
    let (cache, _handles) = reader_room
        .client()
        .event_cache()
        .expect("event cache available")
        .room(reader_room.room_id())
        .await
        .expect("room event cache");
    let cached_b1 = cache
        .find_event(&b1)
        .await
        .expect("find b1 in room cache")
        .expect("b1 retained in room cache");
    assert!(
        cached_b1
            .raw()
            .get_field::<Value>("unsigned")
            .ok()
            .flatten()
            .and_then(|unsigned| unsigned.get("redacted_because").cloned())
            .is_some(),
        "same-sender redaction control applied to b1 while hidden from main timeline"
    );
    assert_paged_actions(
        thread_items,
        &mut thread_updates,
        [a, old, recent, latest_a],
        require_paged_redaction,
    )
    .await;
}

async fn assert_paged_actions(
    mut thread_items: Vector<Arc<TimelineItem>>,
    thread_updates: &mut (impl Stream<Item = Vec<VectorDiff<Arc<TimelineItem>>>> + Unpin),
    [a, old, recent, latest_a]: [OwnedEventId; 4],
    require_paged_redaction: bool,
) {
    let observations = |items: &Vector<Arc<TimelineItem>>| {
        let old_item = items
            .iter()
            .filter_map(|r| r.as_event())
            .find(|e| e.event_id() == Some(&old));
        let recent_item = items
            .iter()
            .filter_map(|r| r.as_event())
            .find(|e| e.event_id() == Some(&recent));
        let edited =
            old_item.is_some_and(|e| e.content().as_message().is_some_and(|m| m.is_edited()));
        let reacted = old_item.is_some_and(|e| !e.reactions().is_empty());
        let outcome = match recent_item {
            None => "removed",
            Some(e) if e.content().is_redacted() => "redacted",
            Some(e) if e.content().as_message().is_some() => "readable",
            Some(_) => "other",
        };
        (edited, reacted, outcome)
    };
    let _ = tokio::time::timeout(WAIT, async {
        loop {
            let (edited, reacted, outcome) = observations(&thread_items);
            let barrier = ids(&thread_items).contains(&latest_a);
            if barrier
                && edited
                && reacted
                && (!require_paged_redaction || matches!(outcome, "removed" | "redacted"))
            {
                break;
            }
            for change in thread_updates
                .next()
                .await
                .expect("thread subscription is open")
            {
                change.apply(&mut thread_items);
            }
        }
    })
    .await;
    let (edited, reacted, outcome) = observations(&thread_items);
    assert!(
        edited && reacted,
        "paged edit and reaction must appear in the thread stream"
    );
    let mut expected = vec![a, old];
    if outcome != "removed" {
        expected.push(recent);
    }
    expected.push(latest_a);
    assert_eq!(ids(&thread_items), expected);
    if require_paged_redaction {
        eprintln!("Paged redaction state after a later thread event: {outcome}");
        assert!(
            matches!(outcome, "removed" | "redacted"),
            "paged reply state after resync: {outcome}"
        );
    }
}
