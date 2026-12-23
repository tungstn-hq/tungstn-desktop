//! Each stage uses a fresh runtime: dropping it terminates every SDK background
//! task before reopening the same SQLite directory with the same Matrix device.
use super::*;
use std::{
    collections::BTreeMap,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tungstn_ipc_types::RoomUploadedAttachment;
use wiremock::matchers::path_regex;

#[path = "thread_file_recovery.rs"]
mod files;

#[derive(Clone, Copy, Debug)]
enum Boundary {
    BeforeAccept,
    LostAck,
    AfterAck,
}

#[derive(Default)]
struct Receipts {
    attempts: Vec<String>,
    events: BTreeMap<String, Value>,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plaintext_sqlite_reopen_before_accept_lost_ack_and_after_ack() {
    for boundary in [
        Boundary::BeforeAccept,
        Boundary::LostAck,
        Boundary::AfterAck,
    ] {
        Box::pin(restart_run(false, boundary, false)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_sqlite_reopen_before_accept_lost_ack_and_after_ack() {
    for boundary in [
        Boundary::BeforeAccept,
        Boundary::LostAck,
        Boundary::AfterAck,
    ] {
        Box::pin(restart_run(true, boundary, false)).await;
    }
}

async fn restart_run(e2ee: bool, boundary: Boundary, ambiguous: bool) {
    restart_payload(e2ee, boundary, ambiguous, false).await
}

async fn restart_payload(e2ee: bool, boundary: Boundary, ambiguous: bool, file: bool) {
    eprintln!("restart case e2ee={e2ee} boundary={boundary:?} ambiguous={ambiguous}");
    let server = Arc::new(MatrixMockServer::new().await);
    server.mock_crypto_endpoints_preset().await;
    server
        .mock_room_state_encryption()
        .expect_any_access_token()
        .plain()
        .mount()
        .await;
    let peer = server
        .client_builder_for_crypto_end_to_end(user_id!("@bob:localhost"), device_id!("BOB"))
        .build()
        .await;
    let dir = tempfile::tempdir().expect("disposable fixture directory");
    let id = room_id();
    let root = event_id();
    let submission_id = Uuid::new_v4();
    let f = EventFactory::new()
        .room(&id)
        .sender(user_id!("@alice:localhost"));
    let mut joined = joined_fixture(
        &id,
        user_id!("@alice:localhost"),
        user_id!("@bob:localhost"),
        &root,
    );
    if e2ee {
        joined = joined.add_state_event(f.room_encryption());
    }
    let peer_room = server.sync_room(&peer, joined.clone()).await;
    server
        .mock_get_members()
        .expect_any_access_token()
        .ok(vec![
            f.member(user_id!("@alice:localhost")).into_raw(),
            f.member(user_id!("@bob:localhost")).into_raw(),
        ])
        .mount()
        .await;
    let receipts = Arc::new(Mutex::new(Receipts::default()));
    let resumed = Arc::new(AtomicBool::new(false));
    let files = if file {
        Some(files::FileServer::mount(&server).await)
    } else {
        None
    };
    let context = RestartContext {
        files: files.clone(),
        server: server.clone(),
        peer: peer.clone(),
        store: dir.path().to_owned(),
        room_id: id.clone(),
        root: root.clone(),
        submission_id,
        e2ee,
        boundary,
        ambiguous,
        receipts: receipts.clone(),
        resumed: resumed.clone(),
        joined,
    };
    let initial_context = context.clone();
    let saved = tokio::task::spawn_blocking(move || {
        sdk_runtime().block_on(Box::pin(first_stage(initial_context)))
    })
    .await
    .expect("first client runtime");
    let SavedSubmission {
        root_event,
        transaction_id: txn,
        cancelled_transaction_id: cancelled,
        ..
    } = saved.clone();
    let before = receipts
        .lock()
        .expect("receipt recorder lock")
        .attempts
        .clone();
    assert_eq!(
        before.len(),
        usize::from(!matches!(boundary, Boundary::BeforeAccept))
    );
    if let Some(first) = before.first() {
        assert_eq!(first, &txn);
    }
    resumed.store(true, Ordering::SeqCst);
    let wire = tokio::task::spawn_blocking(move || {
        sdk_runtime().block_on(Box::pin(second_stage(context, saved)))
    })
    .await
    .expect("reopened client runtime");
    let remote: OwnedEventId = wire["event_id"]
        .as_str()
        .expect("string event ID")
        .try_into()
        .expect("valid generated event ID");
    let raw: Raw<AnySyncTimelineEvent> =
        serde_json::from_value(wire.clone()).expect("fixture value is present and valid");
    let plain: Value = if e2ee {
        assert_eq!(wire["type"], "m.room.encrypted");
        peer_room
            .decrypt_event(raw.cast_ref_unchecked(), None)
            .await
            .expect("fixture value is present and valid")
            .raw()
            .deserialize_as()
            .expect("fixture value is present and valid")
    } else {
        wire
    };
    assert_eq!(plain["content"]["body"], "survivor");
    if let Some(media) = files {
        media.assert_download(&plain["content"], &peer, e2ee).await;
    }
    assert_eq!(
        plain["content"]["chat.tungstn.submission_id"],
        submission_id.to_string()
    );
    assert_eq!(plain["content"]["m.relates_to"]["event_id"], root.as_str());
    let peer_dir = tempfile::tempdir().expect("disposable fixture directory");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, peer_dir.path());
    let (_main, mut pane) = Box::pin(open_pane(&manager, &bus, &peer_room, &root)).await;
    for _ in 0..2 {
        server
            .sync_room(
                &peer,
                JoinedRoomBuilder::new(&id)
                    .add_timeline_event(root_event.clone())
                    .add_timeline_event(raw.clone()),
            )
            .await;
    }
    pane.expect_ids(&[&root, &remote]).await;
    pane.expect_state("peer has readable, unique authoritative event", |items| {
        items
            .iter()
            .filter_map(TimelineItemData::as_event)
            .any(|e| {
                e.remote_event_id.as_deref() == Some(remote.as_str())
                    && fixture_content(&e.content, "survivor", file)
            })
    })
    .await;
    {
        let receipts = receipts.lock().expect("receipt recorder lock");
        assert_eq!(receipts.events.len(), 1, "one server-committed peer event");
        assert!(!receipts.events.contains_key(&cancelled));
        assert!(receipts.attempts.iter().all(|attempt| attempt == &txn));
        assert_eq!(
            receipts.attempts.len(),
            if matches!(boundary, Boundary::LostAck) {
                2
            } else {
                1
            }
        );
    }
    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
}

async fn mount_receiver(
    server: &MatrixMockServer,
    receipts: &Arc<Mutex<Receipts>>,
    resumed: &Arc<AtomicBool>,
    boundary: Boundary,
) {
    let (receipts, resumed) = (receipts.clone(), resumed.clone());
    let respond = move |request: &Request| {
        let transaction = request
            .url
            .path_segments()
            .expect("send endpoint path")
            .next_back()
            .expect("send transaction ID")
            .to_owned();
        let event_type = if request.url.path().contains("/m.room.encrypted/") {
            "m.room.encrypted"
        } else {
            "m.room.message"
        };
        let mut receipts = receipts.lock().expect("receipt recorder lock");
        receipts.attempts.push(transaction.clone());
        // Commit one event per transaction even when its HTTP reply is lost.
        let event = receipts.events.entry(transaction).or_insert_with(|| {
            json!({
                "event_id": event_id(),
                "type": event_type,
                "sender": "@alice:localhost",
                "origin_server_ts": 1_720_000_000_100u64,
                "content": request.body_json::<Value>().expect("JSON request content"),
            })
        });
        let response =
            ResponseTemplate::new(200).set_body_json(json!({"event_id": event["event_id"]}));
        if matches!(boundary, Boundary::LostAck) && !resumed.load(Ordering::SeqCst) {
            response.set_delay(Duration::from_secs(60))
        } else {
            response
        }
    };
    Mock::given(method("PUT"))
        .and(path_regex(r"/send/m\.room\.(message|encrypted)/"))
        .respond_with(respond)
        .mount(server)
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plaintext_started_receipt_recovers_from_queue_or_own_echo_after_sqlite_reopen() {
    for boundary in [
        Boundary::BeforeAccept,
        Boundary::LostAck,
        Boundary::AfterAck,
    ] {
        Box::pin(restart_run(false, boundary, true)).await;
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_started_receipt_recovers_from_queue_or_own_echo_after_sqlite_reopen() {
    for boundary in [
        Boundary::BeforeAccept,
        Boundary::LostAck,
        Boundary::AfterAck,
    ] {
        Box::pin(restart_run(true, boundary, true)).await;
    }
}

#[derive(Clone)]
struct RestartContext {
    files: Option<files::FileServer>,
    server: Arc<MatrixMockServer>,
    peer: matrix_sdk::Client,
    store: std::path::PathBuf,
    room_id: OwnedRoomId,
    root: OwnedEventId,
    submission_id: Uuid,
    e2ee: bool,
    boundary: Boundary,
    ambiguous: bool,
    receipts: Arc<Mutex<Receipts>>,
    resumed: Arc<AtomicBool>,
    joined: JoinedRoomBuilder,
}

#[derive(Clone)]
struct SavedSubmission {
    media: Option<RoomUploadedAttachment>,
    root_event: Raw<AnySyncTimelineEvent>,
    transaction_id: String,
    cancelled_transaction_id: String,
    view: TimelineView,
}

fn sdk_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("isolated SDK runtime")
}

async fn first_stage(context: RestartContext) -> SavedSubmission {
    let RestartContext {
        server,
        peer,
        store,
        room_id,
        root,
        submission_id,
        e2ee,
        boundary,
        ambiguous,
        receipts,
        resumed,
        joined,
        files,
    } = context;

    let sender = server
        .client_builder_for_crypto_end_to_end(user_id!("@alice:localhost"), device_id!("ALICE"))
        .on_builder(|b| b.sqlite_store(store.join("sdk"), None))
        .build()
        .await;
    sender.send_queue().set_enabled(false).await;
    if e2ee {
        server.exchange_e2ee_identities(&sender, &peer).await;
    }
    let room = server.sync_room(&sender, joined).await;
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
            .expect("fixture value is present and valid");
        server
            .mock_sync()
            .ok_and_run(&peer, |sync| {
                sync.add_to_device_event(key.deserialize_as().expect("valid captured event"));
            })
            .await;
        raw
    } else {
        EventFactory::new()
            .room(&room_id)
            .sender(sender.user_id().expect("authenticated fixture user"))
            .text_msg("root")
            .event_id(&root)
            .into_raw_sync()
    };
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, &store);
    let (mut _main, mut pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
    server
        .sync_room(
            &sender,
            JoinedRoomBuilder::new(&room_id).add_timeline_event(root_event.clone()),
        )
        .await;
    pane.expect_ids(&[&root]).await;
    let handle = RoomHandle::from_matrix_room("sender", room.clone());
    let view = pane.subscription.view.clone();
    let media = if let Some(files) = &files {
        Box::pin(files::seed_redacted_tail(
            &server, &room, &mut pane, &root, e2ee,
        ))
        .await;
        Some(Box::pin(files.upload_while_leaving(&handle, &manager, &pane, &root, e2ee)).await)
    } else {
        None
    };
    mount_receiver(&server, &receipts, &resumed, boundary).await;
    let file = media.is_some();
    if !matches!(boundary, Boundary::BeforeAccept) {
        sender.send_queue().set_enabled(true).await;
    }
    Box::pin(send_fixture(
        &manager,
        &handle,
        &pane,
        submission_id,
        "survivor",
        media.as_ref(),
    ))
    .await
    .expect("fixture value is present and valid");
    if file {
        // Reopen A after the closed-destination admission and inspect its local echo.
        (_main, pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
    }
    pane.expect_state(
        "accepted submission has a durable local identity",
        |items| {
            items
                .iter()
                .filter_map(TimelineItemData::as_event)
                .any(|e| {
                    fixture_content(&e.content, "survivor", file) && e.transaction_id.is_some()
                })
        },
    )
    .await;
    let txn = pane
        .items
        .iter()
        .filter_map(TimelineItemData::as_event)
        .find(|e| fixture_content(&e.content, "survivor", file))
        .expect("fixture value is present and valid")
        .transaction_id
        .clone()
        .expect("queued transaction identity");
    if !matches!(boundary, Boundary::BeforeAccept) {
        tokio::time::timeout(WAIT, async {
            loop {
                let accepted = receipts
                    .lock()
                    .expect("receipt recorder lock")
                    .events
                    .contains_key(&txn);
                if accepted
                    && (!matches!(boundary, Boundary::AfterAck)
                        || room
                            .send_queue()
                            .subscribe()
                            .await
                            .expect("read SDK send queue")
                            .0
                            .is_empty())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("reach requested acknowledgement boundary");
    }
    sender.send_queue().set_enabled(false).await;
    let cancel_media = if file {
        Some(files::upload(&manager, &handle, &root, "discard separately").await)
    } else {
        None
    };
    Box::pin(send_fixture(
        &manager,
        &handle,
        &pane,
        Uuid::new_v4(),
        "discard separately",
        cancel_media.as_ref(),
    ))
    .await
    .expect("fixture value is present and valid");
    pane.expect_state("second unsent entry", |items| {
        items
            .iter()
            .filter_map(TimelineItemData::as_event)
            .any(|e| {
                fixture_content(&e.content, "discard separately", file)
                    && e.transaction_id.is_some()
            })
    })
    .await;
    let cancelled = pane
        .items
        .iter()
        .filter_map(TimelineItemData::as_event)
        .find(|e| fixture_content(&e.content, "discard separately", file))
        .expect("fixture value is present and valid")
        .transaction_id
        .clone()
        .expect("queued transaction identity");
    if let Some(files) = &files {
        Box::pin(files.reject_after_redaction(&server, &sender, &room, &manager, &handle)).await;
    }
    assert_eq!(
        manager
            .check_thread_submission(
                &RoomHandle::from_matrix_room("sender", room.clone()),
                &view,
                submission_id
            )
            .await
            .expect("native acceptance survives discarded IPC response"),
        ThreadSubmissionState::Accepted
    );
    if ambiguous {
        acceptance::overwrite_receipt_as_started(&sender, submission_id).await;
    }

    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
    SavedSubmission {
        media,
        root_event,
        transaction_id: txn,
        cancelled_transaction_id: cancelled,
        view,
    }
}

async fn second_stage(context: RestartContext, saved: SavedSubmission) -> Value {
    let RestartContext {
        server,
        store,
        room_id,
        root,
        submission_id,
        boundary,
        ambiguous,
        receipts,
        ..
    } = context;
    let SavedSubmission {
        media,
        root_event: raw_root,
        transaction_id,
        cancelled_transaction_id,
        view,
    } = saved;

    let sender = server
        .client_builder_for_crypto_end_to_end(user_id!("@alice:localhost"), device_id!("ALICE"))
        .on_builder(|b| b.sqlite_store(store.join("sdk"), None))
        .build()
        .await;
    sender.send_queue().set_enabled(false).await;
    let room = sender
        .get_room(&room_id)
        .expect("room restored from SQLite");
    let entries = room
        .send_queue()
        .subscribe()
        .await
        .expect("read SDK send queue")
        .0;
    assert!(
        entries
            .iter()
            .any(|e| e.transaction_id.as_str() == cancelled_transaction_id)
    );
    assert_eq!(
        entries
            .iter()
            .any(|e| e.transaction_id.as_str() == transaction_id),
        !matches!(boundary, Boundary::AfterAck)
    );
    drop(entries);
    let handle = RoomHandle::from_matrix_room("sender", room.clone());
    let mut wrong = view.clone();
    wrong.scope = TimelineScope::Thread {
        root_event_id: event_id().to_string(),
    };
    for action in [
        LocalSendFailureAction::Retry,
        LocalSendFailureAction::Discard,
    ] {
        assert!(
            handle
                .recover_thread_message(&wrong, &cancelled_transaction_id, action)
                .await
                .is_err()
        );
    }
    handle
        .recover_thread_message(
            &view,
            &cancelled_transaction_id,
            LocalSendFailureAction::Discard,
        )
        .await
        .expect("cancel persisted unsent item after leaving its root");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, &store);
    let (_main, mut pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
    server
        .sync_room(
            &sender,
            JoinedRoomBuilder::new(&room_id).add_timeline_event(raw_root),
        )
        .await;
    if ambiguous && matches!(boundary, Boundary::AfterAck) {
        assert_started_receipt(&sender, submission_id).await;
        let remote =
            receipts.lock().expect("receipt recorder lock").events[&transaction_id]["event_id"]
                .as_str()
                .expect("server event ID")
                .to_owned();
        assert!(
            original_own_echo_is_cached(&room, &root, submission_id, &remote).await,
            "acknowledged SDK event must be the original server event, own sender, exact room/root and submission"
        );
    }
    let expected = ThreadSubmissionState::Accepted;
    let status = manager
        .check_thread_submission(&handle, &view, submission_id)
        .await
        .expect("check receipt after full runtime restart");
    assert_eq!(status, expected);
    let replay = Box::pin(send_fixture(
        &manager,
        &handle,
        &pane,
        submission_id,
        "survivor",
        media.as_ref(),
    ))
    .await;
    assert_eq!(
        replay.is_ok(),
        expected == ThreadSubmissionState::Accepted,
        "ambiguous submission must not enqueue again"
    );
    if matches!(boundary, Boundary::AfterAck) {
        assert!(
            handle
                .recover_thread_message(&view, &transaction_id, LocalSendFailureAction::Retry)
                .await
                .is_err()
        );
    } else {
        handle
            .recover_thread_message(&view, &transaction_id, LocalSendFailureAction::Retry)
            .await
            .expect("retry same persisted transaction");
    }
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
    .expect("reopened queue drains");
    let mut wire = receipts.lock().expect("receipt recorder lock").events[&transaction_id].clone();
    wire["unsigned"] = json!({"transaction_id":transaction_id});
    let remote: OwnedEventId = wire["event_id"]
        .as_str()
        .expect("string event ID")
        .try_into()
        .expect("valid generated event ID");
    for _ in 0..2 {
        server
            .sync_room(
                &sender,
                JoinedRoomBuilder::new(&room_id).add_timeline_event(
                    serde_json::from_value::<Raw<AnySyncTimelineEvent>>(wire.clone())
                        .expect("fixture value is present and valid"),
                ),
            )
            .await;
    }
    pane.expect_ids(&[&root, &remote]).await;
    assert_eq!(
        manager
            .check_thread_submission(&handle, &view, submission_id)
            .await
            .expect("own authoritative echo settles acceptance"),
        ThreadSubmissionState::Accepted
    );
    Box::pin(send_fixture(
        &manager,
        &handle,
        &pane,
        submission_id,
        "survivor",
        media.as_ref(),
    ))
    .await
    .expect("replay after echo is idempotent");

    pane.expect_state(
        "reopened projection has one remote entry and no local duplicate",
        |items| {
            items
                .iter()
                .filter_map(TimelineItemData::as_event)
                .all(|e| e.is_remote && e.local_send_state.is_none())
        },
    )
    .await;
    assert!(
        !pane
            .items
            .iter()
            .filter_map(TimelineItemData::as_event)
            .any(|e| e.transaction_id.as_deref() == Some(cancelled_transaction_id.as_str()))
    );
    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
    wire
}

async fn assert_started_receipt(client: &matrix_sdk::Client, id: Uuid) {
    let key = format!("tungstn.thread-submission.v1.{id}");
    let bytes = client
        .state_store()
        .get_custom_value(key.as_bytes())
        .await
        .expect("read reopened receipt")
        .expect("receipt survives reopen");
    let receipt: Value = serde_json::from_slice(&bytes).expect("receipt format");
    assert_eq!(
        receipt["state"], "unknown",
        "crash cut remains unresolved before evidence check"
    );
}

async fn original_own_echo_is_cached(
    room: &matrix_sdk::Room,
    root: &EventId,
    id: Uuid,
    remote: &str,
) -> bool {
    let (cache, _guard) = room
        .client()
        .event_cache()
        .expect("event cache available")
        .room(room.room_id())
        .await
        .expect("room event cache");
    cache
        .events()
        .await
        .expect("cached events")
        .iter()
        .any(|event| {
            let raw: Value = event.raw().deserialize_as().expect("cached event JSON");
            raw["event_id"] == remote
                && raw["sender"] == room.own_user_id().as_str()
                && raw["type"] == "m.room.message"
                && raw["content"]["body"] == "survivor"
                && raw["content"]["m.relates_to"]["rel_type"] == "m.thread"
                && raw["content"]["m.relates_to"]["event_id"] == root.as_str()
                && raw["content"]["chat.tungstn.submission_id"] == id.to_string()
        })
}

fn fixture_content(content: &EventContent, name: &str, file: bool) -> bool {
    match content {
        EventContent::File { body, .. } => file && body == name,
        EventContent::Text { body, .. } => !file && body == name,
        _ => false,
    }
}

async fn send_fixture(
    manager: &TimelineManager,
    handle: &RoomHandle,
    pane: &Mirror,
    id: Uuid,
    name: &str,
    media: Option<&RoomUploadedAttachment>,
) -> tungstn_core::error::Result<()> {
    let view = &pane.subscription.view;
    match media {
        Some(media) => {
            manager
                .send_thread_file(handle, view, id, media.clone(), None)
                .await
        }
        None => {
            manager
                .send_thread_message(
                    view,
                    ThreadSubmission {
                        id,
                        generation: pane.subscription.generation,
                    },
                    name,
                    None,
                    None,
                    &[],
                )
                .await
        }
    }
}
