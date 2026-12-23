//! Upload two real files, commit one Matrix event, withhold its HTTP response,
//! stop the sender runtime, then discard/retry the original SQLite queue entries.
use super::*;
use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters},
    ruma::events::room::{
        MediaSource,
        message::{MessageType, RoomMessageEventContent},
    },
};
use tungstn_ipc_types::RoomAttachmentUpload;

const FILE_BYTES: &[u8] = b"T4 fixture file\n\0exact bytes\n";
const CANCEL_BYTES: &[u8] = b"T4 discarded file\n";
const IMAGE_BYTES: &[u8] =
    include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png");

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plaintext_file_switch_close_retry_download_and_cancel() {
    Box::pin(restart_payload(false, Boundary::LostAck, false, true)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_file_switch_close_retry_download_and_cancel() {
    Box::pin(restart_payload(true, Boundary::LostAck, false, true)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plaintext_and_encrypted_thread_image_sends_and_downloads() {
    for encrypted in [false, true] {
        Box::pin(verify_thread_image_delivery(encrypted)).await;
    }
}

async fn verify_thread_image_delivery(encrypted: bool) {
    let (server, sender_room, peer_room, root, root_event) = peer_rooms(encrypted, false).await;
    server
        .sync_room(
            &sender_room.client(),
            JoinedRoomBuilder::new(sender_room.room_id()).add_timeline_event(root_event),
        )
        .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let bus = Arc::new(EventBus::new());
    let manager = manager(&bus, dir.path());
    let handle = RoomHandle::from_matrix_room("sender", sender_room.clone());

    Mock::given(method("GET"))
        .and(path_regex(r"/(media/[^/]+|client/v1/media)/config$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"m.upload.size": 65536})))
        .mount(&server)
        .await;
    server
        .mock_room_relations()
        .match_target_event(root.clone())
        .ok(Default::default())
        .mount()
        .await;
    let (_main, _pane) = Box::pin(open_pane(&manager, &bus, &sender_room, &root)).await;

    let uploaded_bytes: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
    let uploads_for_post = uploaded_bytes.clone();
    Mock::given(method("POST"))
        .and(path_regex(r"/media/(v3|r0)/upload$"))
        .respond_with(move |request: &Request| {
            let mut uploads = uploads_for_post.lock().expect("uploads");
            uploads.push(request.body.clone());
            ResponseTemplate::new(200).set_body_json(
                json!({"content_uri": format!("mxc://thread-img.invalid/{}", uploads.len())}),
            )
        })
        .expect(1)
        .mount(&server)
        .await;
    let uploads_for_get = uploaded_bytes.clone();
    Mock::given(method("GET"))
        .and(path_regex(r"/download/thread-img\.invalid/1$"))
        .respond_with(move |_: &Request| {
            ResponseTemplate::new(200)
                .set_body_bytes(uploads_for_get.lock().expect("uploads")[0].clone())
        })
        .expect(1)
        .mount(&server)
        .await;

    let sent_payload: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
    let payload_capture = sent_payload.clone();
    let sent_id = event_id();
    let sent_id_for_mock = sent_id.clone();
    let notified = Arc::new(tokio::sync::Notify::new());
    let notified_for_mock = notified.clone();
    Mock::given(method("PUT"))
        .and(path_regex(r"/_matrix/client/v3/rooms/[^/]+/send/"))
        .respond_with(move |request: &Request| {
            let body: Value = serde_json::from_slice(&request.body).expect("json body");
            *payload_capture.lock().expect("payload") = Some(body);
            notified_for_mock.notify_one();
            ResponseTemplate::new(200).set_body_json(json!({ "event_id": sent_id_for_mock }))
        })
        .expect(1)
        .mount(&server)
        .await;

    let media = manager
        .upload_thread_file(
            &handle,
            root.as_str(),
            RoomAttachmentUpload {
                filename: "diagram.png".into(),
                mime_type: "image/png".into(),
                data: IMAGE_BYTES.to_vec(),
            },
        )
        .await
        .expect("upload thread image");

    let view = TimelineView::scoped(
        "sender",
        handle.room_id(),
        TimelineScope::Thread {
            root_event_id: root.to_string(),
        },
    );
    manager
        .send_thread_file(&handle, &view, Uuid::new_v4(), media, None)
        .await
        .expect("send thread image");

    tokio::time::timeout(WAIT, notified.notified())
        .await
        .expect("send PUT observed");

    let wire = sent_payload
        .lock()
        .expect("payload")
        .clone()
        .expect("captured wire body");
    let content = if encrypted {
        let raw_event = Raw::<AnySyncTimelineEvent>::from_json(
            serde_json::value::to_raw_value(&json!({
                "type": "m.room.encrypted",
                "event_id": sent_id,
                "room_id": sender_room.room_id(),
                "sender": sender_room.own_user_id(),
                "origin_server_ts": 1_700_000_000_000_u64,
                "content": wire,
            }))
            .expect("raw encrypted event"),
        );
        let decrypted = peer_room
            .decrypt_event(raw_event.cast_ref_unchecked(), None)
            .await
            .expect("peer decrypts thread image event");
        decrypted
            .raw()
            .get_field::<Value>("content")
            .expect("decrypted content field")
            .expect("decrypted content present")
    } else {
        wire
    };

    assert_eq!(content["msgtype"], "m.image");
    assert_eq!(content["body"], "diagram.png");
    assert_eq!(content["info"]["mimetype"], "image/png");
    assert_eq!(content["m.relates_to"]["rel_type"], "m.thread");
    assert_eq!(content["m.relates_to"]["event_id"], root.as_str());
    assert_eq!(content["m.relates_to"]["is_falling_back"], true);

    let parsed: RoomMessageEventContent =
        serde_json::from_value(content.clone()).expect("parsed thread image content");
    let MessageType::Image(image) = parsed.msgtype else {
        panic!("expected m.image in thread, got {:?}", parsed.msgtype);
    };
    if encrypted {
        assert!(matches!(image.source, MediaSource::Encrypted(_)));
        assert!(content.get("url").is_none());
        assert_ne!(uploaded_bytes.lock().expect("uploads")[0], IMAGE_BYTES);
    } else {
        assert!(matches!(image.source, MediaSource::Plain(_)));
        assert!(content.get("file").is_none());
        assert_eq!(uploaded_bytes.lock().expect("uploads")[0], IMAGE_BYTES);
    }

    let downloaded = peer_room
        .client()
        .media()
        .get_media_content(
            &MediaRequestParameters {
                source: image.source,
                format: MediaFormat::File,
            },
            false,
        )
        .await
        .expect("peer downloads thread image");
    assert_eq!(downloaded, IMAGE_BYTES);
}

pub(super) async fn seed_redacted_tail(
    server: &MatrixMockServer,
    room: &matrix_sdk::Room,
    pane: &mut Mirror,
    root: &EventId,
    encrypted_room: bool,
) {
    let tail = event_id();
    let factory = EventFactory::new()
        .room(room.room_id())
        .sender(room.own_user_id());
    let raw = if encrypted_room {
        encrypted::capture_encrypted(server, room, &tail, json!({"msgtype":"m.text","body":"fixture",
            "m.relates_to":{"rel_type":"m.thread","event_id":root,"is_falling_back":true,"m.in_reply_to":{"event_id":root}}})).await
    } else {
        factory
            .text_msg("fixture")
            .event_id(&tail)
            .in_thread(root, root)
            .into_raw_sync()
    };
    server
        .sync_room(
            &room.client(),
            JoinedRoomBuilder::new(room.room_id()).add_timeline_event(raw),
        )
        .await;
    pane.expect_ids(&[root, &tail]).await;
    let removed = factory
        .redaction(&tail)
        .event_id(event_id())
        .into_raw_sync();
    server
        .sync_room(
            &room.client(),
            JoinedRoomBuilder::new(room.room_id()).add_timeline_event(removed),
        )
        .await;
    pane.expect_state("file destination has a redacted tail", |items| {
        items
            .iter()
            .filter_map(TimelineItemData::as_event)
            .filter(|e| e.remote_event_id.as_deref() == Some(tail.as_str()))
            .all(|e| e.is_redacted)
    })
    .await;
}

#[derive(Clone, Default)]
pub(super) struct FileServer {
    uploads: Arc<Mutex<Vec<Vec<u8>>>>,
    upload_started: Arc<tokio::sync::Notify>,
}

impl FileServer {
    pub(super) async fn mount(server: &MatrixMockServer) -> Self {
        let fixture = Self::default();
        Mock::given(method("GET"))
            .and(path_regex(r"/(media/[^/]+|client/v1/media)/config$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"m.upload.size": 65536})))
            .mount(server)
            .await;
        let media = fixture.clone();
        Mock::given(method("POST"))
            .and(path_regex(r"/media/(v3|r0)/upload$"))
            .respond_with(move |r: &Request| {
                let mut data = media.uploads.lock().expect("uploads");
                data.push(r.body.clone());
                media.upload_started.notify_one();
                ResponseTemplate::new(200)
                    .set_body_json(
                        json!({"content_uri": format!("mxc://t4.invalid/{}", data.len())}),
                    )
                    .set_delay(Duration::from_millis(200))
            })
            .expect(3)
            .mount(server)
            .await;
        let media = fixture.clone();
        Mock::given(method("GET"))
            .and(path_regex(r"/download/t4\.invalid/1$"))
            .respond_with(move |_: &Request| {
                ResponseTemplate::new(200)
                    .set_body_bytes(media.uploads.lock().expect("uploads")[0].clone())
            })
            .expect(1)
            .mount(server)
            .await;
        fixture
    }

    pub(super) async fn upload_while_leaving(
        &self,
        handle: &RoomHandle,
        manager: &TimelineManager,
        pane: &Mirror,
        root: &EventId,
        encrypted: bool,
    ) -> RoomUploadedAttachment {
        let leave = async {
            tokio::time::timeout(WAIT, self.upload_started.notified())
                .await
                .expect("actual media POST");
            if encrypted {
                manager.close_timeline("sender", &handle.room_id()).await;
            } else {
                manager
                    .close_scoped_timeline(
                        &pane.subscription.view,
                        Some(pane.subscription.generation),
                    )
                    .await;
            }
        };
        let (media, ()) = tokio::join!(upload(manager, handle, root, "survivor"), leave);
        assert!(media.url.is_none() && media.source_json.is_none());
        assert_eq!(
            media
                .thread_file
                .as_ref()
                .expect("bound source")
                .destination,
            pane.subscription.view
        );
        assert!(
            handle
                .timeline()
                .send_uploaded_attachment(media.clone(), None, None, None, &[])
                .await
                .is_err()
        );
        // A stale account and an unavailable root cannot turn the uploaded media into a room send.
        let mut wrong = pane.subscription.view.clone();
        wrong.client_id = "other account".into();
        assert!(
            manager
                .send_thread_file(handle, &wrong, Uuid::new_v4(), media.clone(), None)
                .await
                .is_err()
        );
        wrong = pane.subscription.view.clone();
        wrong.scope = TimelineScope::Thread {
            root_event_id: event_id().to_string(),
        };
        assert!(
            manager
                .send_thread_file(handle, &wrong, Uuid::new_v4(), media.clone(), None)
                .await
                .is_err()
        );
        if encrypted {
            let mut plaintext = media.clone();
            let source = plaintext.thread_file.as_mut().expect("scoped source");
            source.source_json = None;
            source.url = Some("mxc://t4.invalid/1".into());
            assert!(
                manager
                    .send_thread_file(
                        handle,
                        &pane.subscription.view,
                        Uuid::new_v4(),
                        plaintext,
                        None
                    )
                    .await
                    .is_err()
            );
        }
        media
    }

    pub(super) async fn reject_after_redaction(
        &self,
        server: &MatrixMockServer,
        client: &matrix_sdk::Client,
        room: &matrix_sdk::Room,
        manager: &TimelineManager,
        handle: &RoomHandle,
    ) {
        let root = event_id();
        let view = TimelineView::scoped(
            "sender",
            handle.room_id(),
            TimelineScope::Thread {
                root_event_id: root.to_string(),
            },
        );
        let factory = EventFactory::new()
            .room(room.room_id())
            .sender(room.own_user_id());
        let original = factory
            .text_msg("redacted destination")
            .event_id(&root)
            .into_raw_sync();
        server
            .sync_room(
                client,
                JoinedRoomBuilder::new(room.room_id()).add_timeline_event(original),
            )
            .await;
        let media = upload(manager, handle, &root, "rejected separately").await;
        server
            .sync_room(
                client,
                JoinedRoomBuilder::new(room.room_id()).add_timeline_event(
                    factory
                        .redaction(&root)
                        .event_id(event_id())
                        .into_raw_sync(),
                ),
            )
            .await;
        assert!(
            manager
                .send_thread_file(handle, &view, Uuid::new_v4(), media, None)
                .await
                .is_err()
        );
    }

    pub(super) async fn assert_download(
        &self,
        content: &Value,
        peer: &matrix_sdk::Client,
        encrypted: bool,
    ) {
        assert_eq!(content["msgtype"], "m.file");
        assert_eq!(content["info"]["size"], FILE_BYTES.len());
        assert_eq!(content["info"]["mimetype"], "text/plain");
        assert_eq!(content["m.relates_to"]["rel_type"], "m.thread");
        assert_eq!(content["m.relates_to"]["is_falling_back"], true);
        assert_eq!(
            content["m.relates_to"]["m.in_reply_to"]["event_id"],
            content["m.relates_to"]["event_id"]
        );
        let parsed: RoomMessageEventContent =
            serde_json::from_value(content.clone()).expect("peer message");
        let MessageType::File(file) = parsed.msgtype else {
            panic!("expected peer file")
        };
        if encrypted {
            assert!(matches!(file.source, MediaSource::Encrypted(_)));
            assert!(content.get("url").is_none());
            assert_eq!(content["file"]["v"], "v2");
            assert!(content["file"]["hashes"]["sha256"].is_string());
            assert!(content["file"]["key"]["k"].is_string());
            assert_ne!(self.uploads.lock().expect("uploads")[0], FILE_BYTES);
        } else {
            assert!(matches!(file.source, MediaSource::Plain(_)));
            assert!(content.get("file").is_none());
            assert_eq!(self.uploads.lock().expect("uploads")[0], FILE_BYTES);
        }
        let downloaded = peer
            .media()
            .get_media_content(
                &MediaRequestParameters {
                    source: file.source,
                    format: MediaFormat::File,
                },
                false,
            )
            .await
            .expect("independent peer download");
        assert_eq!(downloaded, FILE_BYTES);
        assert_eq!(
            self.uploads.lock().expect("uploads").len(),
            3,
            "survivor, cancelled and rejected files uploaded once, retry reused media"
        );
    }
}

pub(super) async fn upload(
    manager: &TimelineManager,
    handle: &RoomHandle,
    root: &EventId,
    name: &str,
) -> RoomUploadedAttachment {
    manager
        .upload_thread_file(
            handle,
            root.as_str(),
            RoomAttachmentUpload {
                filename: name.into(),
                mime_type: "text/plain".into(),
                data: if name == "survivor" {
                    FILE_BYTES
                } else {
                    CANCEL_BYTES
                }
                .to_vec(),
            },
        )
        .await
        .expect("scoped file upload")
}
