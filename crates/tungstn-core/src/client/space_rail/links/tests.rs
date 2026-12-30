use matrix_sdk::{
    ruma::{
        RoomId, RoomVersionId,
        events::{
            AnyRoomAccountDataEvent, AnySyncStateEvent, space::parent::SpaceParentEventContent,
        },
        owned_server_name, room_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, LeftRoomBuilder, event_factory::EventFactory};
use serde_json::{Value, json};

use super::*;
use crate::{
    client::space_rail::{apply_sync, update_rooms},
    event_bus::EventBus,
};

const CLIENT_ID: &str = "rail";

fn child(id: &RoomId, content: Value, time: u64) -> Raw<AnySyncStateEvent> {
    Raw::new(&json!({
        "type": "m.space.child", "state_key": id, "content": content,
        "sender": "@alice:localhost", "origin_server_ts": time, "event_id": format!("$child{time}{id}")
    })).expect("test event").cast_unchecked()
}

fn children(state: &RwLock<RailState>, parent: &RoomId) -> Vec<String> {
    state
        .read()
        .snapshot
        .groups
        .iter()
        .find(|g| g.parent.space_id == parent.as_str())
        .expect("visible root")
        .children
        .iter()
        .map(|s| s.space_id.clone())
        .collect()
}

#[tokio::test]
async fn local_traffic_and_timeline_reorder_refresh_only_the_advertising_parent() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let space = |id: &RoomId| {
        JoinedRoomBuilder::new(id)
            .add_state_event(events.create(user, RoomVersionId::V11).with_space_type())
    };
    let a = room_id!("!a:localhost");
    let b = room_id!("!b:localhost");
    let p = room_id!("!p:localhost");
    let q = room_id!("!q:localhost");
    let reverse = room_id!("!reverse:localhost");
    let ordinary = room_id!("!ordinary:localhost");
    let ordered = |o: &str| json!({"via":["localhost"], "order":o});
    for id in [a, b] {
        server.sync_room(&client, space(id)).await;
    }
    server
        .sync_room(
            &client,
            space(p)
                .add_state_event(child(a, ordered("b"), 4))
                .add_state_event(child(b, ordered("a"), 2)),
        )
        .await;
    server
        .sync_room(
            &client,
            space(q)
                .add_state_event(child(a, ordered("a"), 3))
                .add_state_event(child(b, ordered("b"), 5)),
        )
        .await;
    server
        .sync_room(
            &client,
            space(reverse)
                .add_state_event(
                    events
                        .event(SpaceParentEventContent::new(vec![owned_server_name!(
                            "localhost"
                        )]))
                        .state_key(p.as_str()),
                )
                .add_state_event(child(ordinary, ordered("x"), 1)),
        )
        .await;
    server
        .sync_room(&client, JoinedRoomBuilder::new(ordinary))
        .await;

    let hidden = crate::client::HiddenVaultRooms::new();
    let notification_settings = client.notification_settings().await;
    let mut batches = client.subscribe_to_all_room_updates();
    let state = RwLock::new(
        RailState::read(&client, CLIENT_ID, 1, &hidden, &notification_settings)
            .await
            .expect("local state"),
    );
    let bus = EventBus::new();
    assert_eq!(children(&state, p), [b.as_str(), a.as_str()]);
    assert_eq!(children(&state, q), [a.as_str(), b.as_str()]);
    assert!(children(&state, reverse).is_empty());
    // The SDK navigation scope recognizes the child-declared parent as well.
    {
        let state = state.read();
        let rows: Vec<_> = state.filters.rows().map(|r| r.space_id.as_str()).collect();
        assert_eq!(
            rows,
            [
                p.as_str(),
                b.as_str(),
                a.as_str(),
                reverse.as_str(),
                q.as_str(),
                a.as_str(),
                b.as_str()
            ]
        );
        let scope = state
            .filters
            .rows()
            .find(|r| r.space_id == reverse.as_str())
            .expect("filter");
        assert!(scope.room_ids.contains(&ordinary.to_string()));
    }

    let scopes_before = state.read().scope_builds;
    for traffic in [
        JoinedRoomBuilder::new(ordinary)
            .add_timeline_event(events.text_msg("message"))
            .set_unread_notifications_count(json!({"notification_count": 1, "highlight_count": 1})),
        JoinedRoomBuilder::new(q)
            .add_timeline_event(events.text_msg("message in space"))
            .add_account_data(Raw::<AnyRoomAccountDataEvent>::from_json(
                serde_json::value::to_raw_value(
                    &json!({"type":"m.fully_read","content":{"event_id":"$read"}}),
                )
                .expect("read marker"),
            )),
    ] {
        server.sync_room(&client, traffic).await;
        let batch = batches.recv().await.expect("traffic batch");
        let changes = LinkUpdates::from_batch(&client, &state, &batch).await;
        assert!(changes.parents.is_empty());
        assert!(!changes.refresh_filters);
        update_rooms(
            &client,
            CLIENT_ID,
            &hidden,
            &notification_settings,
            &state,
            &bus,
            batch.iter_all_room_ids().cloned().collect(),
            changes,
        )
        .await;
    }
    assert_eq!(state.read().scope_builds, scopes_before);

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(p).add_timeline_event(child(a, ordered("0"), 6).cast()),
        )
        .await;
    let batch = batches.recv().await.expect("timeline-only reorder");
    let changes = LinkUpdates::from_batch(&client, &state, &batch).await;
    assert_eq!(changes.parents.keys().collect::<Vec<_>>(), [p]);
    assert!(!changes.refresh_filters);
    update_rooms(
        &client,
        CLIENT_ID,
        &hidden,
        &notification_settings,
        &state,
        &bus,
        vec![p.to_owned()],
        changes,
    )
    .await;
    assert_eq!(children(&state, p), [a.as_str(), b.as_str()]);
    assert_eq!(children(&state, q), [a.as_str(), b.as_str()]);
    assert_eq!(
        state
            .read()
            .filters
            .rows()
            .nth(1)
            .expect("first subspace")
            .space_id,
        a.as_str()
    );

    // Equal order falls back to timestamp, then room ID. An invalid order is
    // treated by Ruma as missing.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(p)
                .add_state_event(child(b, json!({"via":["localhost"]}), 20))
                .add_state_event(child(a, json!({"via":["localhost"],"order":42}), 20)),
        )
        .await;
    assert!(
        apply_sync(
            &client,
            CLIENT_ID,
            &hidden,
            &notification_settings,
            &state,
            &bus,
            batches.recv().await
        )
        .await
    );
    assert_eq!(children(&state, p), [a.as_str(), b.as_str()]);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(p).add_state_event(child(a, json!({"via":["localhost"]}), 21)),
        )
        .await;
    assert!(
        apply_sync(
            &client,
            CLIENT_ID,
            &hidden,
            &notification_settings,
            &state,
            &bus,
            batches.recv().await
        )
        .await
    );
    assert_eq!(children(&state, p), [b.as_str(), a.as_str()]);

    let mut redacted = serde_json::to_value(child(a, json!({}), 30)).expect("child event");
    redacted["unsigned"] = json!({"redacted_because": {
        "type":"m.room.redaction","sender":"@alice:localhost","event_id":"$redact",
        "content":{},"origin_server_ts":31
    }});
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(p)
                .add_state_event(
                    Raw::new(&redacted)
                        .expect("redacted event")
                        .cast_unchecked::<AnySyncStateEvent>(),
                )
                .add_state_event(child(b, json!({"via":[]}), 31)),
        )
        .await;
    assert!(
        apply_sync(
            &client,
            CLIENT_ID,
            &hidden,
            &notification_settings,
            &state,
            &bus,
            batches.recv().await
        )
        .await
    );
    assert!(children(&state, p).is_empty());
    server.sync_room(&client, LeftRoomBuilder::new(a)).await;
    assert!(
        apply_sync(
            &client,
            CLIENT_ID,
            &hidden,
            &notification_settings,
            &state,
            &bus,
            batches.recv().await
        )
        .await
    );
    assert_eq!(children(&state, q), [b.as_str()]);
    server.sync_room(&client, space(a)).await;
    assert!(
        apply_sync(
            &client,
            CLIENT_ID,
            &hidden,
            &notification_settings,
            &state,
            &bus,
            batches.recv().await
        )
        .await
    );
    assert_eq!(children(&state, q), [a.as_str(), b.as_str()]);
}

#[tokio::test]
async fn missed_link_is_recovered_after_the_sdk_room_update_receiver_lags() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let p = room_id!("!parent:localhost");
    let c = room_id!("!child:localhost");
    let ordinary = room_id!("!room:localhost");
    for id in [p, c] {
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(id)
                    .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
            )
            .await;
    }
    let hidden = crate::client::HiddenVaultRooms::new();
    let notification_settings = client.notification_settings().await;
    let mut batches = client.subscribe_to_all_room_updates();
    let state = RwLock::new(
        RailState::read(&client, CLIENT_ID, 2, &hidden, &notification_settings)
            .await
            .expect("initial state"),
    );
    assert!(children(&state, p).is_empty());
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(p).add_state_event(child(c, json!({"via":["localhost"]}), 1)),
        )
        .await;
    for _ in 0..40 {
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(ordinary).add_timeline_event(events.text_msg("ordinary")),
            )
            .await;
    }
    let lagged = batches.recv().await;
    assert!(matches!(
        lagged,
        Err(tokio::sync::broadcast::error::RecvError::Lagged(_))
    ));
    assert!(
        apply_sync(
            &client,
            CLIENT_ID,
            &hidden,
            &notification_settings,
            &state,
            &EventBus::new(),
            lagged
        )
        .await
    );
    assert_eq!(children(&state, p), [c.as_str()]);
    assert!(
        state
            .read()
            .filters
            .rows()
            .any(|r| r.space_id == c.as_str())
    );
}

#[test]
fn partial_and_failed_child_reads_preserve_known_links_until_replaced() {
    let a = room_id!("!a:localhost");
    let b = room_id!("!b:localhost");
    let mut parent = ParentLinks::default();
    let entries = [a, b]
        .into_iter()
        .map(|id| {
            let event = child(id, json!({"via":["localhost"]}), 1)
                .cast_unchecked::<OriginalSyncSpaceChildEvent>()
                .deserialize()
                .expect("original child");
            (id.to_owned(), Some(event))
        })
        .collect();
    parent.apply(ChildRead {
        entries,
        filter_children: Some(BTreeSet::from([a.to_owned(), b.to_owned()])),
        fully_synced: true,
        complete: true,
    });
    assert_eq!(parent.fully_synced, Some(true));
    parent.apply(ChildRead::default());
    assert_eq!(parent.fully_synced, None);
    assert!(parent.provisional);
    assert_eq!(parent.ordered, [a, b]);
    parent.apply(ChildRead {
        entries: BTreeMap::from([(a.to_owned(), None)]),
        filter_children: Some(BTreeSet::new()),
        ..Default::default()
    });
    assert_eq!(parent.ordered, [b]);
    parent.apply(ChildRead {
        filter_children: Some(BTreeSet::new()),
        fully_synced: true,
        complete: true,
        ..Default::default()
    });
    assert!(!parent.provisional);
    assert!(parent.ordered.is_empty());
}

#[tokio::test]
async fn filter_snapshot_converges_when_an_unlink_is_replaced_during_initial_reads() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let p = room_id!("!parent:localhost");
    let ordinary = room_id!("!room:localhost");
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let via = json!({"via":["localhost"]});
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(p)
                .add_state_event(events.create(user, RoomVersionId::V11).with_space_type())
                .add_state_event(child(ordinary, via.clone(), 1)),
        )
        .await;

    // Reproduce the two store reads on opposite sides of an unlink. The room
    // update receiver sees both edits after the link has already been restored.
    let mut batches = client.subscribe_to_all_room_updates();
    let mut links = Links::new();
    LinkUpdates::all(&client).await.apply(&mut links);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(p).add_state_event(child(ordinary, json!({}), 2)),
        )
        .await;
    let filters = super::super::filters::Filters::read(&client, CLIENT_ID).await;
    assert!(filters.rows().all(|r| r.room_ids.is_empty()));
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(p).add_state_event(child(ordinary, via, 3)),
        )
        .await;
    let hidden = crate::client::HiddenVaultRooms::new();
    let notification_settings = client.notification_settings().await;
    let rooms =
        super::super::Rooms::read(&client, CLIENT_ID, &hidden, &notification_settings).await;
    let state = RwLock::new(RailState::new(
        CLIENT_ID.into(),
        1,
        rooms,
        links,
        filters,
        Vec::new(),
    ));
    let bus = EventBus::new();
    for _ in 0..2 {
        assert!(
            apply_sync(
                &client,
                CLIENT_ID,
                &hidden,
                &notification_settings,
                &state,
                &bus,
                batches.recv().await
            )
            .await
        );
    }
    assert!(
        state
            .read()
            .filters
            .rows()
            .any(|row| row.space_id == p.as_str() && row.room_ids.contains(&ordinary.to_string()))
    );
}
