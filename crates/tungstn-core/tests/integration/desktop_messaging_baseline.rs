//! Desktop messaging baseline qualification against disposable SDK mock servers. All event IDs are fixture-local.

use std::{sync::Arc, time::Duration};

use futures_util::{Stream, StreamExt, pin_mut};
use matrix_sdk::{
    ThreadingSupport,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, RoomId,
        events::{AnyTimelineEvent, StateEventType},
        serde::Raw,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};
use matrix_sdk_ui::{
    eyeball_im::{Vector, VectorDiff},
    room_list_service::ALL_ROOMS_LIST_NAME,
    sync_service::SyncService,
    timeline::{RoomExt, Timeline, TimelineFocus, TimelineItem},
};
use serde_json::{Value, json};
use uuid::Uuid;
use wiremock::{
    Mock, Request, ResponseTemplate,
    matchers::{method, path},
};

mod account_switch;
mod encrypted;
mod operations;
#[path = "desktop_messaging_baseline/thread_reader.rs"]
mod thread_reader;

const WAIT: Duration = Duration::from_secs(10);
const SYNC: &str = "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync";

fn event_id() -> OwnedEventId {
    format!("${}", Uuid::new_v4().simple())
        .try_into()
        .expect("generated event ID")
}

fn room_id() -> OwnedRoomId {
    format!("!{}:baseline.invalid", Uuid::new_v4().simple())
        .try_into()
        .expect("generated room ID")
}

fn joined_fixture(
    room: &RoomId,
    owner: &matrix_sdk::ruma::UserId,
    reader: &matrix_sdk::ruma::UserId,
    pin: &EventId,
) -> JoinedRoomBuilder {
    use matrix_sdk::ruma::{
        RoomVersionId,
        events::room::{
            history_visibility::HistoryVisibility, power_levels::RoomPowerLevelsEventContent,
        },
        room_version_rules::AuthorizationRules,
    };
    let f = EventFactory::new().room(room).sender(owner);
    let mut power_levels = RoomPowerLevelsEventContent::new(&AuthorizationRules::V1);
    power_levels.users = [(owner.to_owned(), 100.into())].into();
    JoinedRoomBuilder::new(room)
        .add_state_event(f.create(owner, RoomVersionId::V1))
        .add_state_event(f.member(owner))
        .add_state_event(f.member(reader))
        .add_state_event(f.room_history_visibility(HistoryVisibility::Joined))
        .add_state_event(f.event(power_levels).state_key(""))
        .add_state_event(f.room_pinned_events(vec![pin.to_owned()]))
}

async fn threaded_client(server: &MatrixMockServer) -> matrix_sdk::Client {
    server
        .client_builder()
        .on_builder(|b| {
            b.with_threading_support(ThreadingSupport::Enabled {
                with_subscriptions: false,
            })
        })
        .build()
        .await
}

async fn live_view(room: &matrix_sdk::Room) -> Timeline {
    room.timeline_builder()
        .with_focus(TimelineFocus::Live {
            hide_threaded_events: true,
        })
        .build()
        .await
        .expect("build live timeline")
}

async fn active_room_sync(client: &matrix_sdk::Client) -> SyncService {
    // Match the active-room subscription and native service configured in core/src/sync.rs.
    SyncService::builder(client.clone())
        .with_offline_mode()
        .with_room_list_conn_id("tungstn-main-v3".into())
        .with_room_list_timeline_limit(20)
        .with_room_list_additional_required_state([(
            StateEventType::from("page.codeberg.everypizza.room.banner"),
            String::new(),
        )])
        .build()
        .await
        .expect("build native sync service")
}

async fn sync_batch(
    server: &MatrixMockServer,
    sync: &mut (impl Stream<Item = Result<(), matrix_sdk_ui::room_list_service::Error>> + Unpin),
    room: &RoomId,
    pos: u32,
    timeline: Value,
) {
    let num_live = timeline
        .as_array()
        .expect("fixture timeline is an array")
        .len();
    let rooms = json!({ room.as_str(): { "timeline": timeline, "num_live": num_live } });
    let _reply = Mock::given(method("POST"))
        .and(path(SYNC))
        .respond_with(move |r: &Request| {
            let request: Value = r.body_json().expect("decode room-list request");
            ResponseTemplate::new(200).set_body_json(json!({
                "pos": pos.to_string(), "txn_id":request["txn_id"],
                "lists":{ALL_ROOMS_LIST_NAME:{"count":1}}, "rooms":rooms,
            }))
        })
        .mount_as_scoped(server)
        .await;
    tokio::time::timeout(WAIT, sync.next())
        .await
        .expect("room-list sync timed out")
        .expect("room-list stream is open")
        .expect("room-list sync succeeded");
}

async fn thread(room: &matrix_sdk::Room, root: &EventId) -> Timeline {
    room.timeline_builder()
        .with_focus(TimelineFocus::Thread {
            thread_id: root.to_owned(),
        })
        .build()
        .await
        .expect("build thread timeline")
}

// Return one reply, an empty nonterminal page and the oldest reply. The terminal
// page also resolves the root from /event. Both room types use the same cursor contract.
async fn page_history(
    server: &MatrixMockServer,
    view: &Timeline,
    id: &RoomId,
    a: &EventId,
    [root, oldest, recent]: [Raw<AnyTimelineEvent>; 3],
) {
    Mock::given(method("GET"))
        .and(path(format!("/_matrix/client/v3/rooms/{id}/event/{a}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(root))
        .mount(server)
        .await;
    let relations = format!("/_matrix/client/v1/rooms/{id}/relations/{a}");
    let page = Mock::given(method("GET"))
        .and(path(relations.clone()))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"chunk":[recent],"next_batch":"older"})),
        )
        .mount_as_scoped(server)
        .await;
    assert!(
        !view
            .paginate_backwards(1)
            .await
            .expect("page newest historical reply")
    );
    drop(page);
    let empty = Mock::given(method("GET"))
        .and(path(relations.clone()))
        .and(wiremock::matchers::query_param("from", "older"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"chunk":[],"next_batch":"last"})),
        )
        .mount_as_scoped(server)
        .await;
    let before_empty = ids(&view.items().await);
    assert!(
        !view
            .paginate_backwards(1)
            .await
            .expect("page empty continuation")
    );
    assert_eq!(ids(&view.items().await), before_empty);
    drop(empty);
    Mock::given(method("GET"))
        .and(path(relations))
        .and(wiremock::matchers::query_param("from", "last"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"chunk":[oldest]})))
        .mount(server)
        .await;
    assert!(
        view.paginate_backwards(1)
            .await
            .expect("page oldest reply and root")
    );
}

fn ids(items: &Vector<Arc<TimelineItem>>) -> Vec<OwnedEventId> {
    items
        .iter()
        .filter_map(|i| i.as_event()?.event_id().map(ToOwned::to_owned))
        .collect()
}

async fn expect_stream(
    snapshot: &mut Vector<Arc<TimelineItem>>,
    stream: &mut (impl Stream<Item = Vec<VectorDiff<Arc<TimelineItem>>>> + Unpin),
    expected: &[&EventId],
) {
    let observed = tokio::time::timeout(WAIT, async {
        while !ids(snapshot)
            .iter()
            .map(|id| &**id)
            .eq(expected.iter().copied())
        {
            for diff in stream.next().await.expect("subscription closed") {
                diff.apply(snapshot);
            }
        }
    })
    .await;
    if observed.is_err() {
        let positions = ids(snapshot)
            .into_iter()
            .map(|id| expected.iter().position(|want| **want == *id))
            .collect::<Vec<_>>();
        panic!(
            "event positions in the subscribed vector: {positions:?}, expected 0..{}",
            expected.len()
        );
    }
}

#[tokio::test]
async fn sliding_sync_keeps_room_alive_across_two_thread_views() {
    let server = MatrixMockServer::new().await;
    let client = threaded_client(&server).await;
    let room_id = room_id();
    let pin = event_id();
    let reader = client.user_id().expect("reader is authenticated");
    let owner: &matrix_sdk::ruma::UserId = if reader == User::Bob {
        User::Alice.into()
    } else {
        User::Bob.into()
    };
    let room = server
        .sync_room(&client, joined_fixture(&room_id, owner, reader, &pin))
        .await;
    assert_eq!(room.pinned_event_ids(), Some(vec![pin.clone()]));
    assert!(
        !room
            .get_member_no_sync(reader)
            .await
            .expect("read initial membership")
            .expect("reader is joined")
            .can_send_state(StateEventType::RoomPinnedEvents)
    );
    let service = active_room_sync(&client).await;
    let room_list = service.room_list_service();
    room_list.set_room_subscriptions(&[&room_id]).await;
    let sync = room_list.sync();
    pin_mut!(sync);
    let f = EventFactory::new().room(&room_id).sender(owner);
    let (a, anchor, b, a1, b1, after) = (
        event_id(),
        event_id(),
        event_id(),
        event_id(),
        event_id(),
        event_id(),
    );
    let msg = |id: &EventId| f.text_msg("fixture").event_id(id);
    let live = live_view(&room).await;
    let (mut main_items, mut main_stream) = live.subscribe().await;
    {
        let view = thread(&room, &a).await;
        let (mut items, mut changes) = view.subscribe().await;
        let oldest = event_id();
        let recent = event_id();
        page_history(
            &server,
            &view,
            &room_id,
            &a,
            [
                msg(&a).into_raw_timeline(),
                msg(&oldest).in_thread(&a, &a).into_raw_timeline(),
                msg(&recent).in_thread(&a, &oldest).into_raw_timeline(),
            ],
        )
        .await;
        expect_stream(&mut items, &mut changes, &[&a, &oldest, &recent]).await;
        assert!(ids(&live.items().await).is_empty());
        sync_batch(
            &server,
            &mut sync,
            &room_id,
            1,
            json!([
                msg(&a1).in_thread(&a, &recent).into_raw_sync(),
                msg(&anchor).into_raw_sync(),
                msg(&b).into_raw_sync(),
                msg(&b1).in_thread(&b, &b).into_raw_sync()
            ]),
        )
        .await;
        expect_stream(&mut main_items, &mut main_stream, &[&anchor, &b]).await;
        expect_stream(&mut items, &mut changes, &[&a, &oldest, &recent, &a1]).await;
    }
    let view = thread(&room, &b).await;
    let (mut b_items, mut b_changes) = view.subscribe().await;
    sync_batch(
        &server,
        &mut sync,
        &room_id,
        2,
        json!([msg(&after).in_thread(&b, &b1).into_raw_sync()]),
    )
    .await;
    // Reopening a thread after its root passed through sync initially yields its replies.
    expect_stream(&mut b_items, &mut b_changes, &[&b1, &after]).await;
    assert_eq!(ids(&live.items().await), vec![anchor.clone(), b.clone()]);
    server
        .mock_room_event()
        .match_event_id()
        .ok(msg(&b).into())
        .mount()
        .await;
    server
        .mock_room_relations()
        .match_target_event(b.clone())
        .ok(Default::default())
        .mount()
        .await;
    assert!(
        view.paginate_backwards(1)
            .await
            .expect("page cold thread to its root")
    );
    expect_stream(&mut b_items, &mut b_changes, &[&b, &b1, &after]).await;
    // The pin exists in server history, outside the retained room window.
    assert!(!ids(&main_items).contains(&pin));
    server
        .mock_room_event_context()
        .match_event_id()
        .ok(matrix_sdk::test_utils::mocks::RoomContextResponseTemplate::new(msg(&pin).into_event()))
        .mount()
        .await;
    let jump = room
        .timeline_builder()
        .with_focus(TimelineFocus::Event {
            target: pin.clone(),
            num_context_events: 2,
            thread_mode: matrix_sdk_ui::timeline::TimelineEventFocusThreadMode::Automatic {
                hide_threaded_events: true,
            },
        })
        .build()
        .await
        .expect("open historical pin");
    assert!(ids(&jump.items().await).contains(&pin));
    drop(jump);
    assert!(!ids(&live.items().await).contains(&pin));
    let mut updated_powers =
        matrix_sdk::ruma::events::room::power_levels::RoomPowerLevelsEventContent::new(
            &matrix_sdk::ruma::room_version_rules::AuthorizationRules::V1,
        );
    updated_powers.users = [
        (owner.to_owned(), 100.into()),
        (reader.to_owned(), 50.into()),
    ]
    .into();
    let powers = EventFactory::new()
        .room(&room_id)
        .sender(owner)
        .event(updated_powers)
        .state_key("");
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&room_id).add_state_event(powers),
        )
        .await;
    assert!(
        room.get_member_no_sync(reader)
            .await
            .expect("read updated membership")
            .expect("reader is still joined")
            .can_send_state(StateEventType::RoomPinnedEvents)
    );
    assert_eq!(room.pinned_event_ids(), Some(vec![pin]));

    let requests = server
        .received_requests()
        .await
        .expect("mock recorded requests");
    let sync_requests: Vec<Value> = requests
        .iter()
        .filter(|r| r.url.path() == SYNC)
        .map(|r| r.body_json().expect("decode sync request"))
        .collect();
    assert_eq!(sync_requests.len(), 2);
    assert_eq!(sync_requests[0]["conn_id"], "tungstn-main-v3");
    assert!(
        sync_requests[0]["room_subscriptions"]
            .get(room_id.as_str())
            .is_some()
    );
    assert_eq!(
        sync_requests[0]["lists"][ALL_ROOMS_LIST_NAME]["timeline_limit"],
        20
    );
}
