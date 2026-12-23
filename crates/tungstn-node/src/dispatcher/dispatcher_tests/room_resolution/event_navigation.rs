use matrix_sdk::{
    deserialized_responses::TimelineEvent, test_utils::mocks::RoomContextResponseTemplate,
};

use super::*;

fn event(id: &str, kind: &str, content: Value) -> TimelineEvent {
    TimelineEvent::from_plaintext(
        serde_json::from_value(json!({
            "event_id":id, "room_id":JOINED_ROOM_ID, "type":kind, "sender":"@primary:localhost",
            "origin_server_ts":1700000000000_u64, "content":content
        }))
        .expect("encode fixture event"),
    )
}

async fn resolve(f: &RoomResolutionFixture, address: &str, id: Option<&str>) -> Result<Value> {
    dispatch(
        &f.state,
        "resolve_event_navigation",
        json!({
            "clientId":f.primary_client_id,"address":address,"eventId":id
        }),
    )
    .await
}

#[tokio::test]
async fn event_navigation_preserves_link_identity_and_reserves_only_the_confirmed_thread() {
    let f = RoomResolutionFixture::new().await;
    let server = &f.primary_server;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;
    server
        .mock_room_directory_resolve_alias()
        .for_alias("#old:example.org")
        .ok(JOINED_ROOM_ID, vec![])
        .mount()
        .await;
    let reply = event(
        "$old",
        "m.room.message",
        json!({
            "msgtype":"m.text","body":"old reply","m.relates_to":{"rel_type":"m.thread","event_id":"$a"}
        }),
    );
    let reaction = event(
        "$reaction",
        "m.reaction",
        json!({"m.relates_to":{"rel_type":"m.annotation","event_id":"$old","key":"X"}}),
    );
    let edit = event(
        "$edit",
        "m.room.message",
        json!({
            "msgtype":"m.text","body":"* edited","m.new_content":{"msgtype":"m.text","body":"edited"},
            "m.relates_to":{"rel_type":"m.replace","event_id":"$old"}
        }),
    );
    let ordinary = event(
        "$ordinary",
        "m.room.message",
        json!({
            "msgtype":"m.text","body":"room reply","m.relates_to":{"m.in_reply_to":{"event_id":"$old"}}
        }),
    );
    for e in [reply.clone(), reaction, edit, ordinary] {
        server
            .mock_room_event()
            .match_event_id()
            .ok(e)
            .mount()
            .await;
    }
    let scope = json!({"kind":"thread","root_event_id":"$a"});
    let wanted_view = json!({"clientId":f.primary_client_id,"roomId":JOINED_ROOM_ID,"scope":scope});
    let uri = "https://matrix.to/#/%23old%3Aexample.org/%24old?via=one.test&via=two.test";
    let link = resolve(&f, uri, None)
        .await
        .expect("resolve routed event alias");
    let hit = resolve(&f, JOINED_ROOM_ID, Some("$old"))
        .await
        .expect("resolve search hit");
    assert_eq!(link["via"], json!(["one.test", "two.test"]));
    for target in [link, hit] {
        assert_eq!(target["view"], wanted_view);
        assert_eq!(target["eventId"], "$old");
        assert_eq!(target["displayEventId"], "$old");
    }
    for id in ["$edit", "$reaction"] {
        let target = resolve(&f, JOINED_ROOM_ID, Some(id))
            .await
            .expect("resolve aggregated event");
        assert_eq!(target["view"], wanted_view);
        assert_eq!(target["eventId"], id);
        assert_eq!(target["displayEventId"], "$old");
    }
    let main = resolve(&f, JOINED_ROOM_ID, Some("$ordinary"))
        .await
        .expect("resolve ordinary room reply");
    assert_eq!(main["view"]["scope"], json!({"kind":"room"}));
    assert_eq!(main["displayEventId"], "$ordinary");
    assert!(resolve(&f, uri, Some("$other")).await.is_err());
    assert!(resolve(&f, INVITED_ROOM_ID, Some("$old")).await.is_err());
    assert!(
        dispatch(
            &f.state,
            "resolve_event_navigation",
            json!({
                "clientId":f.secondary_client_id,"address":JOINED_ROOM_ID,"eventId":"$old"
            })
        )
        .await
        .is_err()
    );

    server
        .mock_room_event_context()
        .room(owned_room_id(JOINED_ROOM_ID))
        .match_event_id()
        .ok(RoomContextResponseTemplate::new(reply))
        .mount()
        .await;
    let room = json!({"clientId":f.primary_client_id,"roomId":JOINED_ROOM_ID});
    let parent = dispatch(&f.state, "open_room_timeline", room.clone())
        .await
        .expect("open parent room");
    let mut open = room;
    open["eventId"] = json!("$old");
    open["itemsOnly"] = json!(true);
    open["scope"] = scope;
    open["parentGeneration"] = parent["generation"].clone();
    let focused = dispatch(&f.state, "open_room_timeline_around_event", open.clone())
        .await
        .expect("open exact reply with a live parent generation");
    assert_eq!(focused["view"], wanted_view);
    assert!(focused.get("initialEvents").is_none());
    assert!(
        focused["initialItems"]
            .as_array()
            .expect("focused subscription has ordered items")
            .iter()
            .filter_map(|item| item.get("event"))
            .any(|e| e["remote_event_id"] == "$old" && e["thread_root_event_id"] == "$a")
    );
    open["scope"]["root_event_id"] = json!("$wrong");
    assert!(
        dispatch(&f.state, "open_room_timeline_around_event", open.clone())
            .await
            .is_err()
    );
    open["scope"] = wanted_view["scope"].clone();
    open["parentGeneration"] = json!(0);
    assert!(
        dispatch(&f.state, "open_room_timeline_around_event", open)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn event_navigation_bounds_relation_walks_and_keeps_unreadable_ciphertext_unavailable() {
    let f = RoomResolutionFixture::new().await;
    let server = &f.primary_server;
    for i in 0..20 {
        let id = format!("$depth{i}");
        let parent = format!("$depth{}", i + 1);
        server
            .mock_room_event()
            .match_event_id()
            .ok(event(
                &id,
                "m.reaction",
                json!({"m.relates_to":{"rel_type":"m.annotation","event_id":parent,"key":"x"}}),
            ))
            .mount()
            .await;
    }
    for (id, kind, content) in [
        (
            "$loop",
            "m.reaction",
            json!({"m.relates_to":{"rel_type":"m.annotation","event_id":"$loop","key":"x"}}),
        ),
        (
            "$bad",
            "m.room.message",
            json!({"msgtype":"m.text","body":"bad","m.relates_to":{"rel_type":"m.thread"}}),
        ),
        (
            "$cipher",
            "m.room.encrypted",
            json!({"algorithm":"m.megolm.v1.aes-sha2","ciphertext":"missing",
          "session_id":"absent","device_id":"OTHER","sender_key":"missing",
          "m.relates_to":{"rel_type":"m.thread","event_id":"$untrusted"}}),
        ),
    ] {
        server
            .mock_room_event()
            .match_event_id()
            .ok(event(id, kind, content))
            .mount()
            .await;
    }
    for id in ["$depth0", "$loop", "$bad", "$missing"] {
        assert!(resolve(&f, JOINED_ROOM_ID, Some(id)).await.is_err(), "{id}");
    }
    let cipher = resolve(&f, JOINED_ROOM_ID, Some("$cipher"))
        .await
        .expect_err("unreadable ciphertext must remain unavailable");
    assert!(matches!(cipher.kind, crate::error::ErrorKind::Crypto));
}
