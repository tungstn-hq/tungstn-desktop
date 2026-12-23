//! Acceptance receipt evidence and late IPC fencing use the real SDK store.
use super::*;

// Emulate process termination after the durable Started write, before the final
// acceptance write. The product's own receipt supplies its destination digest.
pub(super) async fn overwrite_receipt_as_started(client: &matrix_sdk::Client, id: Uuid) {
    let key = format!("tungstn.thread-submission.v1.{id}");
    let bytes = client
        .state_store()
        .get_custom_value(key.as_bytes())
        .await
        .expect("read durable receipt")
        .expect("receipt exists before crash cut");
    let mut receipt: Value = serde_json::from_slice(&bytes).expect("receipt format");
    receipt["state"] = json!(ThreadSubmissionState::Unknown);
    client
        .state_store()
        .set_custom_value_no_read(
            key.as_bytes(),
            serde_json::to_vec(&receipt).expect("encode crash boundary"),
        )
        .await
        .expect("persist crash boundary");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_reopen_preserves_unadmitted_fence_and_unknown_without_evidence() {
    let server = Arc::new(MatrixMockServer::new().await);
    server.mock_room_state_encryption().plain().mount().await;
    let dir = tempfile::tempdir().expect("persistent fence fixture");
    let room_id = room_id();
    let root = event_id();
    let id = Uuid::new_v4();
    let ambiguous_id = Uuid::new_v4();
    for phase in 0..2 {
        let (server, store, room_id, root) = (
            server.clone(),
            dir.path().to_owned(),
            room_id.clone(),
            root.clone(),
        );
        tokio::task::spawn_blocking(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("isolated SDK runtime");
            runtime.block_on(async move {
                let client = server
                    .client_builder()
                    .on_builder(|b| b.sqlite_store(store.join("sdk"), None))
                    .build()
                    .await;
                client.send_queue().set_enabled(false).await;
                let room = if phase == 0 {
                    server.sync_joined_room(&client, &room_id).await
                } else {
                    client
                        .get_room(&room_id)
                        .expect("room restored from SQLite")
                };
                let bus = Arc::new(EventBus::new());
                let manager = manager(&bus, &store);
                let (_main, mut pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
                server
                    .sync_room(
                        &client,
                        JoinedRoomBuilder::new(&room_id).add_timeline_event(
                            EventFactory::new()
                                .room(&room_id)
                                .sender(room.own_user_id())
                                .text_msg("root")
                                .event_id(&root),
                        ),
                    )
                    .await;
                pane.expect_ids(&[&root]).await;
                let handle = RoomHandle::from_matrix_room("sender", room.clone());
                assert_eq!(
                    manager
                        .check_thread_submission(&handle, &pane.subscription.view, id)
                        .await
                        .expect("fence or restore unadmitted request"),
                    ThreadSubmissionState::Unsent
                );
                // Model an IPC request that was already in transit when the
                // renderer checked its lost response and fenced this identity.
                assert!(
                    manager
                        .send_thread_message(
                            &pane.subscription.view,
                            ThreadSubmission {
                                id,
                                generation: pane.subscription.generation
                            },
                            "late old IPC",
                            None,
                            None,
                            &[]
                        )
                        .await
                        .is_err()
                );
                assert_eq!(
                    manager
                        .check_thread_submission(&handle, &pane.subscription.view, id)
                        .await
                        .expect("late request cannot change fence"),
                    ThreadSubmissionState::Unsent
                );
                assert!(
                    room.send_queue()
                        .subscribe()
                        .await
                        .expect("queue state")
                        .0
                        .is_empty()
                );
                if phase == 0 {
                    started_receipt(
                        &manager,
                        &handle,
                        &pane.subscription.view,
                        &client,
                        ambiguous_id,
                    )
                    .await;
                }
                assert_eq!(
                    manager
                        .check_thread_submission(&handle, &pane.subscription.view, ambiguous_id)
                        .await
                        .expect("unknown without queue or own echo"),
                    ThreadSubmissionState::Unknown
                );
                assert!(
                    manager
                        .send_thread_message(
                            &pane.subscription.view,
                            ThreadSubmission {
                                id: ambiguous_id,
                                generation: pane.subscription.generation
                            },
                            "unknown cannot replay",
                            None,
                            None,
                            &[]
                        )
                        .await
                        .is_err()
                );
                manager.close_all_timelines().await;
                manager
                    .shutdown_indexing()
                    .await
                    .expect("join index worker");
            })
        })
        .await
        .expect("fence client runtime");
    }
    assert!(
        !server
            .received_requests()
            .await
            .expect("recorded requests")
            .iter()
            .any(|r| r.url.path().contains("/send/"))
    );
}

async fn started_receipt(
    manager: &TimelineManager,
    handle: &RoomHandle,
    view: &TimelineView,
    client: &matrix_sdk::Client,
    id: Uuid,
) {
    assert_eq!(
        manager
            .check_thread_submission(handle, view, id)
            .await
            .expect("create receipt destination"),
        ThreadSubmissionState::Unsent
    );
    overwrite_receipt_as_started(client, id).await;
}

fn evidence_content(root: &EventId, id: Uuid) -> Value {
    json!({
        "msgtype": "m.text", "body": "fixture",
        "chat.tungstn.submission_id": id.to_string(),
        "m.relates_to": {
            "rel_type": "m.thread", "event_id": root, "is_falling_back": true,
            "m.in_reply_to": { "event_id": root },
        },
    })
}

#[tokio::test]
async fn unknown_receipt_requires_matching_queue_or_own_remote_evidence() {
    Box::pin(evidence_matrix()).await;
}

async fn evidence_matrix() {
    let server = MatrixMockServer::new().await;
    let dir = tempfile::tempdir().expect("SQLite evidence fixture");
    let client = server
        .client_builder()
        .on_builder(|b| b.sqlite_store(dir.path().join("sdk"), None))
        .build()
        .await;
    client.send_queue().set_enabled(false).await;
    let room_id = room_id();
    let room = server.sync_joined_room(&client, &room_id).await;
    let root = event_id();
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    let (_main, mut pane) = Box::pin(open_pane(&manager, &bus, &room, &root)).await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(&room_id).add_timeline_event(
                EventFactory::new()
                    .room(&room_id)
                    .sender(room.own_user_id())
                    .text_msg("root")
                    .event_id(&root),
            ),
        )
        .await;
    pane.expect_ids(&[&root]).await;
    let handle = RoomHandle::from_matrix_room("sender", room.clone());
    let view = &pane.subscription.view;
    let unknown = Uuid::new_v4();
    started_receipt(&manager, &handle, view, &client, unknown).await;
    assert_eq!(
        manager
            .check_thread_submission(&handle, view, unknown)
            .await
            .expect("no evidence"),
        ThreadSubmissionState::Unknown
    );
    assert!(
        manager
            .send_thread_message(
                view,
                ThreadSubmission {
                    id: unknown,
                    generation: pane.subscription.generation
                },
                "ambiguous cannot replay",
                None,
                None,
                &[]
            )
            .await
            .is_err()
    );
    assert!(
        room.send_queue()
            .subscribe()
            .await
            .expect("queue state")
            .0
            .is_empty()
    );
    let wrong_account = RoomHandle::from_matrix_room("other-account", room.clone());
    assert!(
        manager
            .check_thread_submission(&wrong_account, view, unknown)
            .await
            .is_err()
    );
    let mut wrong_view = view.clone();
    wrong_view.client_id = "other-account".into();
    assert!(
        manager
            .check_thread_submission(&wrong_account, &wrong_view, unknown)
            .await
            .is_err()
    );
    wrong_view = view.clone();
    wrong_view.scope = TimelineScope::Thread {
        root_event_id: event_id().to_string(),
    };
    assert!(
        manager
            .check_thread_submission(&handle, &wrong_view, unknown)
            .await
            .is_err()
    );
    verify_queue_evidence(&manager, &handle, view, &client, &room, &root).await;
    verify_remote_evidence(&server, &manager, &handle, view, &client, &room, &root).await;
    assert!(
        !server
            .received_requests()
            .await
            .expect("recorded requests")
            .iter()
            .any(|r| r.url.path().contains("/send/"))
    );
    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("join index worker");
}

async fn verify_queue_evidence(
    manager: &TimelineManager,
    handle: &RoomHandle,
    view: &TimelineView,
    client: &matrix_sdk::Client,
    room: &matrix_sdk::Room,
    root: &EventId,
) {
    for mismatch in ["root", "submission", "none"] {
        let id = Uuid::new_v4();
        started_receipt(manager, handle, view, client, id).await;
        let mut content = evidence_content(root, id);
        match mismatch {
            "root" => content["m.relates_to"]["event_id"] = json!(event_id()),
            "submission" => {
                content["chat.tungstn.submission_id"] = json!(Uuid::new_v4().to_string())
            }
            _ => {}
        }
        let queued = room
            .send_queue()
            .send_raw(
                serde_json::from_value(content).expect("queue content"),
                "m.room.message".into(),
            )
            .await
            .expect("seed durable SDK event");
        let state = manager
            .check_thread_submission(handle, view, id)
            .await
            .expect("inspect queue evidence");
        assert_eq!(
            state,
            if mismatch == "none" {
                ThreadSubmissionState::Accepted
            } else {
                ThreadSubmissionState::Unknown
            },
            "queue mismatch: {mismatch}"
        );
        assert!(
            queued
                .abort()
                .await
                .expect("remove independent evidence fixture")
        );
    }
}

async fn verify_remote_evidence(
    server: &MatrixMockServer,
    manager: &TimelineManager,
    handle: &RoomHandle,
    view: &TimelineView,
    client: &matrix_sdk::Client,
    room: &matrix_sdk::Room,
    root: &EventId,
) {
    for mismatch in ["root", "submission", "sender", "room", "none"] {
        let id = Uuid::new_v4();
        started_receipt(manager, handle, view, client, id).await;
        let mut content = evidence_content(root, id);
        let sender = if mismatch == "sender" {
            user_id!("@unrelated:localhost")
        } else {
            room.own_user_id()
        };
        match mismatch {
            "root" => content["m.relates_to"]["event_id"] = json!(event_id()),
            "submission" => {
                content["chat.tungstn.submission_id"] = json!(Uuid::new_v4().to_string())
            }
            _ => {}
        }
        let remote = event_id();
        let event = json!({"type":"m.room.message","sender":sender,"event_id":remote,"origin_server_ts":1_720_000_000_100u64,"content":content});
        let evidence_room = if mismatch == "room" {
            server.sync_joined_room(client, &room_id()).await
        } else {
            room.clone()
        };
        server
            .sync_room(
                client,
                JoinedRoomBuilder::new(evidence_room.room_id()).add_timeline_event(
                    serde_json::from_value::<Raw<AnySyncTimelineEvent>>(event)
                        .expect("remote echo fixture"),
                ),
            )
            .await;
        let (cache, _cache_guard) = evidence_room
            .client()
            .event_cache()
            .expect("event cache available")
            .room(evidence_room.room_id())
            .await
            .expect("room event cache");
        tokio::time::timeout(WAIT, async {
            loop {
                if cache
                    .events()
                    .await
                    .expect("cached events")
                    .iter()
                    .any(|event| {
                        event
                            .raw()
                            .get_field::<String>("event_id")
                            .expect("event ID field")
                            .as_deref()
                            == Some(remote.as_str())
                    })
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("remote evidence entered SDK cache");
        let state = manager
            .check_thread_submission(handle, view, id)
            .await
            .expect("inspect remote evidence");
        assert_eq!(
            state,
            if mismatch == "none" {
                ThreadSubmissionState::Accepted
            } else {
                ThreadSubmissionState::Unknown
            },
            "remote mismatch: {mismatch}"
        );
    }
}
