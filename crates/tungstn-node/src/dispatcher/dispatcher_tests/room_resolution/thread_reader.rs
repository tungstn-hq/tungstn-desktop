use std::time::Duration;

use matrix_sdk::{
    ruma::{EventId, event_id, mxc_uri},
    send_queue::RoomSendQueueUpdate,
    test_utils::mocks::RoomRelationsResponseTemplate,
};
use tokio::{sync::broadcast, time::timeout};

use super::*;

struct SingleClientThreadFixture {
    state: Arc<AppState>,
    data_dir: PathBuf,
    server: MatrixMockServer,
    client_id: String,
    client: matrix_sdk::Client,
}

impl SingleClientThreadFixture {
    async fn new(include_power_levels: bool) -> Self {
        let (state, data_dir) = test_state("thread-reader-happy-path");
        let server = MatrixMockServer::new().await;
        let client_id = login_client(
            &state,
            &server,
            "primary",
            LoginResponseTemplate200::new(
                "1234",
                device_id!("PRIMARY"),
                user_id!("@primary:localhost"),
            ),
        )
        .await;
        let client = state
            .app
            .clients()
            .get_client(&client_id)
            .expect("primary client registered")
            .client
            .clone();
        let room_id = owned_room_id(JOINED_ROOM_ID);
        let mut room_builder = JoinedRoomBuilder::new(&room_id);
        if include_power_levels {
            let factory = EventFactory::new()
                .room(&room_id)
                .sender(user_id!("@primary:localhost"));
            let power_levels = serde_json::from_value(json!({
                "type": "m.room.power_levels",
                "state_key": "",
                "event_id": "$action-levels",
                "sender": "@primary:localhost",
                "origin_server_ts": 1,
                "content": { "events_default": 0, "users_default": 0, "redact": 50 },
            }))
            .expect("valid power levels event");
            room_builder = room_builder
                .add_state_event(factory.create(user_id!("@primary:localhost"), RoomVersionId::V11))
                .add_state_bulk([power_levels]);
        }
        server.sync_room(&client, room_builder).await;
        server.mock_room_state_encryption().plain().mount().await;
        server.mock_get_members().ok(Vec::new()).mount().await;
        Self {
            state,
            data_dir,
            server,
            client_id,
            client,
        }
    }

    fn cleanup(self) {
        let data_dir = self.data_dir.clone();
        drop(self);
        let _ = std::fs::remove_dir_all(data_dir);
    }
}

async fn wait_for_sent_event(
    updates: &mut broadcast::Receiver<RoomSendQueueUpdate>,
    expected: &EventId,
) {
    timeout(Duration::from_secs(5), async {
        loop {
            match updates
                .recv()
                .await
                .expect("send queue update receiver should remain open")
            {
                RoomSendQueueUpdate::SentEvent { event_id, .. } if event_id == expected => break,
                RoomSendQueueUpdate::SendError { error, .. } => {
                    panic!("expected send of {expected}, got send error: {error}");
                }
                _ => {}
            }
        }
    })
    .await
    .expect("queued event should finish sending before timeout");
}

async fn thread_fixture() -> RoomResolutionFixture {
    let fixture = RoomResolutionFixture::new().await;
    let server = &fixture.primary_server;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(Vec::new()).mount().await;
    let root = event_id!("$known-root");
    let factory = EventFactory::new()
        .room(owned_room_id(JOINED_ROOM_ID))
        .sender(user_id!("@primary:localhost"));
    server
        .mock_room_event()
        .match_event_id()
        .ok(factory.text_msg("fixture").event_id(root).into())
        .mount()
        .await;
    server
        .mock_room_relations()
        .match_target_event(root.to_owned())
        .ok(Default::default())
        .mount()
        .await;

    fixture
}

#[tokio::test]
async fn thread_reader_dispatch_keeps_legacy_room_and_exact_thread_leases_independent() {
    let fixture = thread_fixture().await;
    let root = event_id!("$known-root");
    let room = json!({"clientId":fixture.primary_client_id,"roomId":JOINED_ROOM_ID});
    let main = dispatch(&fixture.state, "open_room_timeline", room.clone())
        .await
        .expect("open room with legacy arguments");
    assert!(main["initialEvents"].is_array());
    assert!(main.get("threadReaderEnabled").is_none());
    assert_eq!(main["view"]["scope"], json!({"kind":"room"}));
    let scope = json!({"kind":"thread","root_event_id":root});
    let mut thread = room.clone();
    thread["scope"] = scope.clone();
    thread["itemsOnly"] = json!(true);
    let missing_parent = dispatch(&fixture.state, "open_room_timeline", thread.clone())
        .await
        .expect_err("thread open requires parentGeneration");
    assert!(matches!(
        missing_parent.kind,
        crate::error::ErrorKind::InvalidArguments
    ));
    thread["parentGeneration"] = main["generation"].clone();
    let mut anchored_thread = thread.clone();
    anchored_thread["anchorEventId"] = json!(root);
    let anchored = dispatch(&fixture.state, "open_room_timeline", anchored_thread)
        .await
        .expect_err("thread open rejects live anchorEventId");
    assert!(matches!(
        anchored.kind,
        crate::error::ErrorKind::InvalidArguments
    ));
    let opened = dispatch(&fixture.state, "open_room_timeline", thread.clone())
        .await
        .expect("open thread with matching parent");
    assert!(opened.get("initialEvents").is_none());
    assert!(opened["initialItems"].is_array());
    assert_eq!(opened["view"]["scope"], scope);
    assert_ne!(opened["generation"], main["generation"]);
    let lookup = |view: &serde_json::Value, generation: &serde_json::Value| json!({"view":view,"generation":generation});
    assert!(
        dispatch(
            &fixture.state,
            "resolve_thread_root",
            lookup(&main["view"], &main["generation"])
        )
        .await
        .is_err()
    );
    assert!(
        dispatch(
            &fixture.state,
            "resolve_thread_root",
            lookup(&opened["view"], &main["generation"])
        )
        .await
        .is_err()
    );
    let args = lookup(&opened["view"], &opened["generation"]);
    let original = dispatch(&fixture.state, "resolve_thread_root", args.clone())
        .await
        .expect("known root before paging");
    assert_eq!(original["remote_event_id"], "$known-root");
    assert_eq!(original["content"]["body"], "fixture");
    assert!(original.get("raw_json").is_none());
    let mut page = room.clone();
    page["options"] = json!({"scope":scope,"generation":main["generation"],"requestId":"fixture","limit":1,"reason":"Wheel"});
    assert!(
        dispatch(&fixture.state, "paginate_backward", page.clone())
            .await
            .is_err()
    );
    page["options"]["generation"] = opened["generation"].clone();
    let result = dispatch(&fixture.state, "paginate_backward", page.clone())
        .await
        .expect("page thread");
    assert_eq!(result["view"], opened["view"]);
    assert_eq!(result["generation"], opened["generation"]);
    assert_eq!(result["hitBoundary"], true);
    thread["generation"] = opened["generation"].clone();
    dispatch(&fixture.state, "close_room_timeline", thread.clone())
        .await
        .expect("close first thread generation");
    assert!(
        dispatch(&fixture.state, "resolve_thread_root", args)
            .await
            .is_err()
    );
    assert!(
        dispatch(&fixture.state, "paginate_backward", page)
            .await
            .is_err()
    );
    let replacement = dispatch(&fixture.state, "open_room_timeline", thread.clone())
        .await
        .expect("reopen thread independently");
    dispatch(&fixture.state, "close_room_timeline", thread.clone())
        .await
        .expect("ignore retired generation");
    assert!(
        fixture
            .state
            .unsubscribe(
                replacement["subscriptionId"]
                    .as_str()
                    .expect("read new subscription ID")
                    .parse()
                    .expect("parse new lease UUID")
            )
            .await,
        "a delayed close of the previous generation preserves the reopened thread"
    );
    assert!(
        fixture
            .state
            .app
            .timelines()
            .is_open(&fixture.primary_client_id, JOINED_ROOM_ID)
    );
    dispatch(&fixture.state, "close_room_timeline", room)
        .await
        .expect("close parent room");
    assert!(
        dispatch(&fixture.state, "open_room_timeline", thread)
            .await
            .is_err()
    );
    fixture.cleanup();
}

#[tokio::test]
async fn exact_room_teardown_cascades_only_to_the_retired_parents_children() {
    let fixture = thread_fixture().await;
    let state = &fixture.state;
    let room = json!({"clientId": fixture.primary_client_id, "roomId": JOINED_ROOM_ID});
    let scope = json!({"kind":"thread", "root_event_id":"$known-root"});
    let thread_args = |parent: &serde_json::Value| {
        json!({"clientId": fixture.primary_client_id,
        "roomId": JOINED_ROOM_ID, "scope":scope, "parentGeneration": parent["generation"]})
    };
    let page_args = |thread: &serde_json::Value| {
        json!({"clientId": fixture.primary_client_id, "roomId": JOINED_ROOM_ID,
        "options":{"scope":scope,"generation":thread["generation"],"requestId":"test","reason":"Wheel","limit":1}})
    };
    let open_room = || dispatch(state, "open_room_timeline", room.clone());
    let old = open_room().await.expect("first parent");
    let a = dispatch(state, "open_room_timeline", thread_args(&old))
        .await
        .expect("first A");
    let next = open_room().await.expect("replace parent");
    assert!(
        dispatch(state, "paginate_backward", page_args(&a))
            .await
            .is_err()
    );
    assert!(
        dispatch(state, "open_room_timeline", thread_args(&old))
            .await
            .is_err()
    );
    let b = dispatch(state, "open_room_timeline", thread_args(&next))
        .await
        .expect("new parent's thread");
    let mut close = room.clone();
    close["scope"] = json!({"kind":"room"});
    close["generation"] = old["generation"].clone();
    dispatch(state, "close_room_timeline", close.clone())
        .await
        .expect("ignore stale close");
    dispatch(
        state,
        "unsubscribe",
        json!({"subscriptionId": old["subscriptionId"]}),
    )
    .await
    .expect("ignore stale UUID");
    dispatch(state, "paginate_backward", page_args(&b))
        .await
        .expect("new child still pages");
    close["generation"] = next["generation"].clone();
    dispatch(state, "close_room_timeline", close)
        .await
        .expect("exact parent close");
    assert!(
        dispatch(state, "paginate_backward", page_args(&b))
            .await
            .is_err()
    );

    let third = open_room().await.expect("reopen parent");
    let c = dispatch(state, "open_room_timeline", thread_args(&third))
        .await
        .expect("reopen child");
    dispatch(
        state,
        "unsubscribe",
        json!({"subscriptionId":third["subscriptionId"]}),
    )
    .await
    .expect("retire by parent UUID");
    assert!(
        dispatch(state, "paginate_backward", page_args(&c))
            .await
            .is_err()
    );
    fixture.cleanup();
}

#[tokio::test]
async fn thread_directory_pages_with_the_server_cursor_and_limits_local_history() {
    let fixture = thread_fixture().await;
    let args = json!({"clientId":fixture.primary_client_id, "roomId":JOINED_ROOM_ID, "from":null});
    let server = &fixture.primary_server;
    let room = owned_room_id(JOINED_ROOM_ID);
    let factory = EventFactory::new()
        .room(&room)
        .sender(user_id!("@peer:localhost"));
    let bundled_reply = factory
        .text_msg("Latest reply in the overview")
        .sender(user_id!("@other:localhost"))
        .event_id(event_id!("$overviewreply"))
        .in_thread(event_id!("$first"), event_id!("$first"))
        .into_raw();
    let first = server
        .mock_room_threads()
        .ok(
            vec![
                factory
                    .text_msg("First thread")
                    .event_id(event_id!("$first"))
                    .with_bundled_thread_summary(bundled_reply, 1, false)
                    .into_raw_timeline(),
            ],
            Some("opaque:next/2".into()),
        )
        .mount_as_scoped()
        .await;
    let page = dispatch(&fixture.state, "list_room_threads", args.clone())
        .await
        .expect("first server page");
    assert_eq!(page["source"], "server");
    assert_eq!(page["rows"][0]["rootId"], "$first");
    assert_eq!(page["rows"][0]["content"]["body"], "First thread");
    assert_eq!(page["rows"][0]["rootSender"]["userId"], "@peer:localhost");
    let latest = &page["rows"][0]["latestReply"];
    assert_eq!(latest["eventId"], "$overviewreply");
    assert_eq!(latest["sender"]["userId"], "@other:localhost");
    assert_eq!(latest["content"]["body"], "Latest reply in the overview");
    assert_eq!(latest["timestamp"], page["rows"][0]["latestActivity"]);
    assert_eq!(page["next"], "opaque:next/2");
    drop(first);
    let last = server
        .mock_room_threads()
        .match_from("opaque:next/2")
        .ok(vec![], None)
        .mount_as_scoped()
        .await;
    let mut next = args.clone();
    next["from"] = page["next"].clone();
    let end = dispatch(&fixture.state, "list_room_threads", next)
        .await
        .expect("terminal server page");
    assert_eq!(end["rows"], json!([]));
    assert!(end["next"].is_null());
    drop(last);
    let unsupported = server
        .mock_room_threads()
        .error_unrecognized()
        .mount_as_scoped()
        .await;
    let partial = dispatch(&fixture.state, "list_room_threads", args)
        .await
        .expect("bounded fallback");
    assert_eq!(partial["source"], "loaded");
    assert!(
        partial["scannedEvents"]
            .as_u64()
            .expect("numeric scan count")
            <= 200
    );
    drop(unsupported);
    fixture.cleanup();
}

#[tokio::test]
async fn thread_reader_happy_path_dispatches_card_actions_and_file_uploads() {
    assert_thread_card_dispatch().await;
    assert_thread_reply_actions_dispatch().await;
    assert_thread_file_uploads_and_send_dispatch().await;
}

async fn assert_thread_card_dispatch() {
    let fixture = SingleClientThreadFixture::new(false).await;
    let server = &fixture.server;

    let room = owned_room_id(JOINED_ROOM_ID);
    let factory = EventFactory::new()
        .room(&room)
        .sender(user_id!("@primary:localhost"));
    let root_id = event_id!("$card-root");
    let plain_root_id = event_id!("$plain-root");
    let latest_id = event_id!("$card-latest");
    let make_latest = || {
        factory
            .text_msg("Latest thread reply")
            .sender(user_id!("@peer:localhost"))
            .event_id(latest_id)
            .in_thread(root_id, root_id)
    };

    server
        .mock_room_event()
        .match_event_id()
        .ok(factory
            .text_msg("Card root")
            .event_id(root_id)
            .with_bundled_thread_summary(make_latest().into_raw(), 2, false)
            .into())
        .mount()
        .await;
    server
        .mock_room_event()
        .match_event_id()
        .ok(make_latest().into())
        .mount()
        .await;
    server
        .mock_room_relations()
        .match_target_event(latest_id.to_owned())
        .ok(Default::default())
        .mount()
        .await;
    server
        .mock_room_event()
        .match_event_id()
        .ok(factory.text_msg("No thread").event_id(plain_root_id).into())
        .mount()
        .await;

    let card = dispatch(
        &fixture.state,
        "get_room_thread_card",
        json!({
            "clientId": fixture.client_id,
            "roomId": JOINED_ROOM_ID,
            "eventId": root_id,
        }),
    )
    .await
    .expect("thread card with bundled summary");
    assert_eq!(card["count"], 2);
    assert_eq!(card["latest"]["sender_id"], "@peer:localhost");
    assert_eq!(card["latest"]["content"]["body"], "Latest thread reply");
    assert_eq!(card["latest"]["is_edited"], false);
    assert_eq!(card["latest"]["is_redacted"], false);

    let empty = dispatch(
        &fixture.state,
        "get_room_thread_card",
        json!({
            "clientId": fixture.client_id,
            "roomId": JOINED_ROOM_ID,
            "eventId": plain_root_id,
        }),
    )
    .await
    .expect("plain event returns null thread card");
    assert!(empty.is_null());

    fixture.cleanup();
}

async fn assert_thread_reply_actions_dispatch() {
    let fixture = SingleClientThreadFixture::new(true).await;
    let server = &fixture.server;

    let room_id = owned_room_id(JOINED_ROOM_ID);
    let root_id = event_id!("$action-root");
    let reply_id = event_id!("$own-reply");
    let factory = EventFactory::new()
        .room(&room_id)
        .sender(user_id!("@primary:localhost"));
    let make_root = || factory.text_msg("Action root").event_id(root_id);
    let make_reply = || {
        factory
            .text_msg("Original reply")
            .event_id(reply_id)
            .in_thread(root_id, root_id)
    };

    server
        .mock_room_event()
        .match_event_id()
        .ok(make_root().into())
        .mount()
        .await;
    server
        .mock_room_relations()
        .match_target_event(root_id.to_owned())
        .ok(RoomRelationsResponseTemplate::default().events(vec![make_reply().into_raw_timeline()]))
        .mount()
        .await;
    server
        .mock_room_relations()
        .match_target_event(reply_id.to_owned())
        .ok(Default::default())
        .mount()
        .await;

    server
        .sync_room(
            &fixture.client,
            JoinedRoomBuilder::new(&room_id)
                .add_timeline_event(make_root())
                .add_timeline_event(make_reply()),
        )
        .await;
    let room = fixture
        .client
        .get_room(&room_id)
        .expect("joined room available");
    let queue = room.send_queue();
    let (_initial, mut updates) = queue.subscribe().await.expect("subscribe send queue");

    let main = dispatch(
        &fixture.state,
        "open_room_timeline",
        json!({
            "clientId": fixture.client_id,
            "roomId": JOINED_ROOM_ID,
        }),
    )
    .await
    .expect("open parent room timeline");
    let opened = dispatch(
        &fixture.state,
        "open_room_timeline",
        json!({
            "clientId": fixture.client_id,
            "roomId": JOINED_ROOM_ID,
            "scope": { "kind": "thread", "root_event_id": root_id },
            "parentGeneration": main["generation"],
            "itemsOnly": true,
        }),
    )
    .await
    .expect("open thread timeline");
    assert!(
        opened["initialItems"]
            .as_array()
            .expect("initialItems array")
            .iter()
            .any(|item| item["event"]["remote_event_id"] == "$own-reply")
    );

    let edit_mock = server
        .mock_room_send()
        .body_matches_partial_json(json!({
            "m.new_content": { "body": "Edited reply" },
            "m.relates_to": {
                "rel_type": "m.replace",
                "event_id": "$own-reply",
            },
        }))
        .ok(event_id!("$edit-event"))
        .expect(1)
        .mount_as_scoped()
        .await;
    let edit_result = dispatch(
        &fixture.state,
        "apply_thread_reply_action",
        json!({
            "view": opened["view"],
            "generation": opened["generation"],
            "eventId": reply_id,
            "action": {
                "kind": "edit",
                "body": "Edited reply",
                "formatted_body": null,
                "mentioned_user_ids": [],
            },
        }),
    )
    .await
    .expect("edit thread reply");
    assert!(edit_result.is_null());
    drop(edit_mock);

    let reaction_id = event_id!("$reaction-event");
    let reaction_mock = server
        .mock_room_send()
        .body_matches_partial_json(json!({
            "m.relates_to": {
                "rel_type": "m.annotation",
                "event_id": "$own-reply",
                "key": "👍",
            },
        }))
        .ok(reaction_id)
        .expect(1)
        .mount_as_scoped()
        .await;
    let reaction_result = dispatch(
        &fixture.state,
        "apply_thread_reply_action",
        json!({
            "view": opened["view"],
            "generation": opened["generation"],
            "eventId": reply_id,
            "action": {
                "kind": "toggle_reaction",
                "key": "👍",
            },
        }),
    )
    .await
    .expect("react to thread reply");
    assert!(reaction_result.is_null());
    wait_for_sent_event(&mut updates, reaction_id).await;
    drop(reaction_mock);

    let redact_mock = server
        .mock_room_redact()
        .ok(event_id!("$redact-event"))
        .expect(1)
        .mount_as_scoped()
        .await;
    let redact_result = dispatch(
        &fixture.state,
        "apply_thread_reply_action",
        json!({
            "view": opened["view"],
            "generation": opened["generation"],
            "eventId": reply_id,
            "action": {
                "kind": "redact",
            },
        }),
    )
    .await
    .expect("redact thread reply");
    assert!(redact_result.is_null());
    drop(redact_mock);

    drop(updates);
    drop(queue);
    fixture.cleanup();
}

async fn assert_thread_file_uploads_and_send_dispatch() {
    let fixture = SingleClientThreadFixture::new(false).await;
    let server = &fixture.server;
    let root_id = event_id!("$known-root");
    let room_id = owned_room_id(JOINED_ROOM_ID);
    let factory = EventFactory::new()
        .room(&room_id)
        .sender(user_id!("@primary:localhost"));
    server
        .mock_room_event()
        .match_event_id()
        .ok(factory.text_msg("fixture").event_id(root_id).into())
        .mount()
        .await;
    server
        .mock_room_relations()
        .match_target_event(root_id.to_owned())
        .ok(Default::default())
        .mount()
        .await;
    let expected_view = json!({
        "clientId": fixture.client_id,
        "roomId": JOINED_ROOM_ID,
        "scope": { "kind": "thread", "root_event_id": root_id },
    });

    server
        .mock_authenticated_media_config()
        .ok_default()
        .mount()
        .await;

    let inline_upload = server
        .mock_upload()
        .expect_mime_type("text/plain")
        .ok(mxc_uri!("mxc://example.org/thread-inline"))
        .expect(1)
        .mount_as_scoped()
        .await;
    let inline = dispatch(
        &fixture.state,
        "upload_attachment",
        json!({
            "clientId": fixture.client_id,
            "roomId": JOINED_ROOM_ID,
            "filename": "notes.txt",
            "mimeType": "text/plain",
            "dataBase64": "aGVsbG8gdGhyZWFk",
            "threadRootId": root_id,
        }),
    )
    .await
    .expect("upload inline thread attachment");
    assert_eq!(inline["filename"], "notes.txt");
    assert_eq!(inline["mime_type"], "text/plain");
    assert_eq!(inline["size"], 12);
    assert!(inline["url"].is_null());
    assert!(inline["source_json"].is_null());
    assert_eq!(inline["thread_file"]["destination"], expected_view);
    assert_eq!(
        inline["thread_file"]["url"],
        "mxc://example.org/thread-inline"
    );
    assert!(inline["thread_file"]["source_json"].is_null());
    drop(inline_upload);

    let staged_dir = fixture
        .data_dir
        .join("desktop-uploads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&staged_dir).expect("create staged upload dir");
    let staged_path = staged_dir.join("source");
    std::fs::write(&staged_path, b"staged thread pdf").expect("write staged thread file");

    let staged_upload = server
        .mock_upload()
        .expect_mime_type("application/pdf")
        .ok(mxc_uri!("mxc://example.org/thread-staged"))
        .expect(1)
        .mount_as_scoped()
        .await;
    let staged = dispatch(
        &fixture.state,
        "upload_attachment_file",
        json!({
            "clientId": fixture.client_id,
            "roomId": JOINED_ROOM_ID,
            "path": staged_path.to_string_lossy().into_owned(),
            "filename": "report.pdf",
            "mimeType": "application/pdf",
            "threadRootId": root_id,
        }),
    )
    .await
    .expect("upload staged thread attachment file");
    assert_eq!(staged["filename"], "report.pdf");
    assert_eq!(staged["mime_type"], "application/pdf");
    assert_eq!(staged["size"], 17);
    assert!(staged["url"].is_null());
    assert!(staged["source_json"].is_null());
    assert_eq!(staged["thread_file"]["destination"], expected_view);
    assert_eq!(
        staged["thread_file"]["url"],
        "mxc://example.org/thread-staged"
    );
    assert!(staged["thread_file"]["source_json"].is_null());
    drop(staged_upload);

    let room = fixture
        .client
        .get_room(&room_id)
        .expect("joined room available");
    let queue = room.send_queue();
    let (_initial, mut updates) = queue.subscribe().await.expect("subscribe send queue");

    let sent_id = event_id!("$sent-thread-file");
    let send_mock = server
        .mock_room_send()
        .body_matches_partial_json(json!({
            "msgtype": "m.file",
            "body": "report.pdf",
            "url": "mxc://example.org/thread-staged",
            "m.relates_to": {
                "rel_type": "m.thread",
                "event_id": "$known-root",
            },
        }))
        .ok(sent_id)
        .expect(1)
        .mount_as_scoped()
        .await;
    let sent = dispatch(
        &fixture.state,
        "send_thread_file",
        json!({
            "view": expected_view,
            "submissionId": uuid::Uuid::new_v4().to_string(),
            "attachment": staged,
            "replyToEventId": null,
        }),
    )
    .await
    .expect("dispatch send_thread_file");
    assert!(sent.is_null());
    wait_for_sent_event(&mut updates, sent_id).await;
    drop(send_mock);

    drop(updates);
    drop(queue);
    fixture.cleanup();
}

#[tokio::test]
async fn thread_image_upload_and_send_emits_image_message_in_thread() {
    use base64::Engine as _;

    let fixture = SingleClientThreadFixture::new(false).await;
    let server = &fixture.server;
    let root_id = event_id!("$known-image-root");
    let room_id = owned_room_id(JOINED_ROOM_ID);
    let factory = EventFactory::new()
        .room(&room_id)
        .sender(user_id!("@primary:localhost"));
    server
        .mock_room_event()
        .match_event_id()
        .ok(factory
            .text_msg("Thread root for image")
            .event_id(root_id)
            .into())
        .mount()
        .await;
    server
        .mock_room_relations()
        .match_target_event(root_id.to_owned())
        .ok(Default::default())
        .mount()
        .await;
    let expected_view = json!({
        "clientId": fixture.client_id,
        "roomId": JOINED_ROOM_ID,
        "scope": { "kind": "thread", "root_event_id": root_id },
    });

    server
        .mock_authenticated_media_config()
        .ok_default()
        .mount()
        .await;

    let png_bytes = include_bytes!("../../../../../tungstn-image-upload/tests/fixtures/plain.png");
    let png_base64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);

    let image_upload = server
        .mock_upload()
        .expect_mime_type("image/png")
        .ok(mxc_uri!("mxc://example.org/thread-image"))
        .expect(1)
        .mount_as_scoped()
        .await;
    let uploaded = dispatch(
        &fixture.state,
        "upload_attachment",
        json!({
            "clientId": fixture.client_id,
            "roomId": JOINED_ROOM_ID,
            "filename": "photo.png",
            "mimeType": "image/png",
            "dataBase64": png_base64,
            "threadRootId": root_id,
        }),
    )
    .await
    .expect("upload thread image attachment");
    assert_eq!(uploaded["filename"], "photo.png");
    assert_eq!(uploaded["mime_type"], "image/png");
    assert_eq!(uploaded["thread_file"]["destination"], expected_view);
    assert_eq!(
        uploaded["thread_file"]["url"],
        "mxc://example.org/thread-image"
    );
    drop(image_upload);

    let room = fixture
        .client
        .get_room(&room_id)
        .expect("joined room available");
    let queue = room.send_queue();
    let (_initial, mut updates) = queue.subscribe().await.expect("subscribe send queue");

    let sent_id = event_id!("$sent-thread-image");
    let send_mock = server
        .mock_room_send()
        .body_matches_partial_json(json!({
            "msgtype": "m.image",
            "body": "photo.png",
            "url": "mxc://example.org/thread-image",
            "info": {
                "mimetype": "image/png",
            },
            "m.relates_to": {
                "rel_type": "m.thread",
                "event_id": root_id,
            },
        }))
        .ok(sent_id)
        .expect(1)
        .mount_as_scoped()
        .await;
    let sent = dispatch(
        &fixture.state,
        "send_thread_file",
        json!({
            "view": expected_view,
            "submissionId": uuid::Uuid::new_v4().to_string(),
            "attachment": uploaded,
            "replyToEventId": null,
        }),
    )
    .await
    .expect("dispatch send_thread_file for image");
    assert!(sent.is_null());
    wait_for_sent_event(&mut updates, sent_id).await;
    drop(send_mock);

    drop(updates);
    drop(queue);
    fixture.cleanup();
}
