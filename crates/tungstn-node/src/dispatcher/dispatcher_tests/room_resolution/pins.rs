use super::*;
use matrix_sdk::ruma::event_id;
use wiremock::{
    Mock, Request, ResponseTemplate,
    matchers::{method, path_regex, query_param},
};

const PIN_PATH: &str = r"^/_matrix/client/(?:v3|r0)/rooms/[^/]*/state/m\.room\.pinned_events/?$";

async fn pin_writer_fixture() -> RoomResolutionFixture {
    let fixture = RoomResolutionFixture::new().await;
    let client = fixture
        .state
        .app
        .clients()
        .get_client(&fixture.primary_client_id)
        .expect("signed-in pin writer");
    let room_id = owned_room_id(JOINED_ROOM_ID);
    let power_levels = json!({
        "type": "m.room.power_levels", "state_key": "", "event_id": "$levels",
        "sender": "@primary:localhost", "origin_server_ts": 1,
        "content": {"state_default": 100, "events": {"m.room.pinned_events": 0}}
    });
    fixture
        .primary_server
        .sync_room(
            &client.client,
            JoinedRoomBuilder::new(&room_id)
                .add_state_event(
                    EventFactory::new()
                        .room(&room_id)
                        .sender(user_id!("@primary:localhost"))
                        .create(user_id!("@primary:localhost"), RoomVersionId::V10),
                )
                .add_state_bulk([
                    serde_json::from_value(power_levels).expect("pin permission state")
                ])
                .add_state_event(
                    EventFactory::new()
                        .room(&room_id)
                        .sender(user_id!("@primary:localhost"))
                        .room_pinned_events(vec![event_id!("$stale").to_owned()]),
                ),
        )
        .await;
    fixture
}

#[tokio::test]
async fn pin_edits_merge_fresh_state_serialize_local_writes_and_skip_duplicates() {
    let fixture = pin_writer_fixture().await;
    let current = Arc::new(std::sync::Mutex::new(json!({
        "pinned": ["$missing", "unrecognized", "$missing"], "com.example.label": "keep"
    })));
    let reads = current.clone();
    Mock::given(method("GET"))
        .and(path_regex(PIN_PATH))
        .and(query_param("format", "event"))
        .respond_with(move |_: &Request| {
            let state = json!({
                "type": "m.room.pinned_events", "state_key": "",
                "content": reads.lock().expect("read fixture state").clone()
            });
            ResponseTemplate::new(200)
                .set_body_json(state)
                .set_delay(std::time::Duration::from_millis(20))
        })
        .expect(5)
        .mount(fixture.primary_server.server())
        .await;
    let writes = current.clone();
    Mock::given(method("PUT"))
        .and(path_regex(PIN_PATH))
        .respond_with(move |request: &Request| {
            *writes.lock().expect("replace fixture state") =
                request.body_json::<Value>().expect("state event content");
            ResponseTemplate::new(200).set_body_json(json!({"event_id":"$state"}))
        })
        .expect(3)
        .mount(fixture.primary_server.server())
        .await;
    let edit = |id: &'static str, pinned: bool| {
        dispatch(
            &fixture.state,
            "set_room_pin",
            json!({
                "clientId": fixture.primary_client_id, "roomId": JOINED_ROOM_ID,
                "eventId": id, "pinned": pinned
            }),
        )
    };
    let (a, b) = tokio::join!(edit("$a", true), edit("$b", true));
    a.expect("first local edit");
    b.expect("second local edit");
    let both = edit("$a", true).await.expect("duplicate pin");
    let ids = both.as_array().expect("ordered pin list");
    assert_eq!(&ids[..3], &["$missing", "unrecognized", "$missing"]);
    assert_eq!(ids.len(), 5);
    assert!(ids[3..].contains(&json!("$a")) && ids[3..].contains(&json!("$b")));
    for _ in 0..2 {
        assert_eq!(
            edit("$a", false).await.expect("idempotent unpin"),
            json!(["$missing", "unrecognized", "$missing", "$b"])
        );
    }
    assert_eq!(
        current.lock().expect("final fixture state")["com.example.label"],
        "keep"
    );
    assert!(edit("local-transaction", true).await.is_err());
    fixture.cleanup();
}

#[tokio::test]
async fn pin_edits_distinguish_absent_and_redacted_state_from_failed_reads() {
    let fixture = pin_writer_fixture().await;
    let server = fixture.primary_server.server();
    let args = json!({
        "clientId": fixture.primary_client_id, "roomId": JOINED_ROOM_ID,
        "eventId": "$new", "pinned": true
    });
    let envelope = json!({"type":"m.room.pinned_events","state_key":"","content":{}});
    let mut redacted = envelope.clone();
    redacted["unsigned"] = json!({"redacted_because":{"type":"m.room.redaction"}});
    for (code, body, expected) in [
        (
            404,
            json!({"errcode":"M_NOT_FOUND", "error":"Missing"}),
            Some(json!(["$new"])),
        ),
        (200, redacted, Some(json!(["$new"]))),
        (
            200,
            json!({"pinned":["$legacy"]}),
            Some(json!(["$legacy", "$new"])),
        ),
        (
            403,
            json!({"errcode":"M_FORBIDDEN", "error":"Denied"}),
            None,
        ),
        (
            404,
            json!({"errcode":"M_UNRECOGNIZED","error":"Unsupported"}),
            None,
        ),
        (200, envelope, None),
    ] {
        let _read = Mock::given(method("GET"))
            .and(path_regex(PIN_PATH))
            .respond_with(ResponseTemplate::new(code).set_body_json(body))
            .expect(1)
            .mount_as_scoped(server)
            .await;
        let _write = Mock::given(method("PUT"))
            .and(path_regex(PIN_PATH))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id":"$state"})))
            .expect(u64::from(expected.is_some()))
            .mount_as_scoped(server)
            .await;
        let result = dispatch(&fixture.state, "set_room_pin", args.clone()).await;
        assert_eq!(result.ok(), expected);
    }
    fixture.cleanup();
}

#[tokio::test]
async fn room_pins_preserve_the_state_order_and_unavailable_members_for_a_reader() {
    let fixture = RoomResolutionFixture::new().await;
    let client = fixture
        .state
        .app
        .clients()
        .get_client(&fixture.primary_client_id)
        .expect("signed-in reader");
    let room_id = owned_room_id(JOINED_ROOM_ID);
    let events = EventFactory::new()
        .room(&room_id)
        .sender(user_id!("@peer:localhost"));
    let first = event_id!("$outside-history").to_owned();
    let second = event_id!("$unavailable").to_owned();
    let args = json!({"clientId": fixture.primary_client_id, "roomId": JOINED_ROOM_ID});
    for ids in [
        vec![first.clone(), second.clone()],
        vec![second, first],
        vec![],
    ] {
        fixture
            .primary_server
            .sync_room(
                &client.client,
                JoinedRoomBuilder::new(&room_id)
                    .add_state_event(events.room_pinned_events(ids.clone())),
            )
            .await;
        let pins = dispatch(&fixture.state, "list_room_pins", args.clone())
            .await
            .expect("read pins");
        assert_eq!(pins, json!(ids));
    }
    let state_id = event_id!("$last-pin-state");
    fixture
        .primary_server
        .sync_room(
            &client.client,
            JoinedRoomBuilder::new(&room_id).add_state_event(
                events
                    .room_pinned_events(vec![event_id!("$old-target").to_owned()])
                    .event_id(state_id),
            ),
        )
        .await;
    fixture
        .primary_server
        .sync_room(
            &client.client,
            JoinedRoomBuilder::new(&room_id).add_timeline_event(events.redaction(state_id)),
        )
        .await;
    assert_eq!(
        dispatch(&fixture.state, "list_room_pins", args)
            .await
            .expect("read the redacted pin state"),
        json!([])
    );
    fixture.cleanup();
}

#[tokio::test]
async fn pin_preview_resolves_detached_events_without_opening_a_timeline() {
    let fixture = RoomResolutionFixture::new().await;
    let id = event_id!("$old-pin");
    let room = owned_room_id(JOINED_ROOM_ID);
    let user = user_id!("@peer:localhost");
    let events = EventFactory::new().room(&room).sender(user);
    let server = &fixture.primary_server;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;
    server
        .mock_room_event()
        .match_event_id()
        .ok(events.text_msg("old pinned message").event_id(id).into())
        .mount()
        .await;
    server
        .mock_room_relations()
        .match_target_event(id.to_owned())
        .ok(Default::default())
        .mount()
        .await;
    let client = fixture
        .state
        .app
        .clients()
        .get_client(&fixture.primary_client_id)
        .expect("signed-in reader");
    let args = json!({"clientId":fixture.primary_client_id,"roomId":JOINED_ROOM_ID,"eventId":id});
    let preview = dispatch(&fixture.state, "get_room_pin_preview", args.clone())
        .await
        .expect("read old pin");
    assert_eq!(preview["content"]["body"], "old pinned message");
    assert_eq!(preview["sender_name"], user.as_str());
    assert!(preview["sender_avatar_url"].is_null());
    server
        .sync_room(
            &client.client,
            JoinedRoomBuilder::new(&room).add_state_bulk([serde_json::from_value(json!({
                "type": "m.room.member", "sender": user, "state_key": user,
                "event_id": "$pin-author", "origin_server_ts": 1,
                "content": {
                    "membership": "join", "displayname": "Room nickname",
                    "avatar_url": "mxc://localhost/pin-author"
                }
            }))
            .expect("room member profile")]),
        )
        .await;
    let preview = dispatch(&fixture.state, "get_room_pin_preview", args.clone())
        .await
        .expect("read old pin with room profile");
    assert_eq!(preview["sender_id"], user.as_str());
    assert_eq!(preview["sender_name"], "Room nickname");
    assert_eq!(preview["sender_avatar_url"], "mxc://localhost/pin-author");
    assert!(preview.get("raw_json").is_none());
    assert!(
        !fixture
            .state
            .app
            .timelines()
            .is_open(&fixture.primary_client_id, JOINED_ROOM_ID)
    );
    for absent in [LEFT_ROOM_ID, INVITED_ROOM_ID, JOINED_SPACE_ID] {
        let mut args = args.clone();
        args["roomId"] = json!(absent);
        assert!(
            dispatch(&fixture.state, "get_room_pin_preview", args)
                .await
                .is_err()
        );
    }

    let raw_json = dispatch(&fixture.state, "get_timeline_event_raw_json", args.clone())
        .await
        .expect("fetch raw JSON for joined room event");
    assert_eq!(raw_json["event_id"], json!(id));
    assert_eq!(raw_json["type"], json!("m.room.message"));
    assert_eq!(raw_json["content"]["body"], json!("old pinned message"));
    for absent in [LEFT_ROOM_ID, INVITED_ROOM_ID, JOINED_SPACE_ID] {
        let mut args = args.clone();
        args["roomId"] = json!(absent);
        assert!(
            dispatch(&fixture.state, "get_timeline_event_raw_json", args)
                .await
                .is_err()
        );
    }
    fixture.cleanup();
}
