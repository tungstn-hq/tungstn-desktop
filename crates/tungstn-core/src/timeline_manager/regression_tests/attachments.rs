use std::{sync::Arc, time::Duration};

use matrix_sdk::{
    Room as MatrixRoom,
    ruma::room_id,
    send_queue::{LocalEchoContent, RoomSendQueueUpdate},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::JoinedRoomBuilder;
use matrix_sdk_ui::timeline::{Timeline, TimelineBuilder};
use tokio::time::timeout;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use crate::{event_bus::EventBus, room::RoomUploadedAttachment, search::SearchIndexService};

use super::super::{
    TimelineManager, generation_registry::TimelineKey, sdk_adapter::timeline_item_id_scope,
    session::TimelineSession,
};

const CLIENT_ID: &str = "attachment-client";

fn test_timeline_manager() -> TimelineManager {
    let path = std::env::temp_dir().join(format!(
        "tungstn-timeline-attachment-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(path).expect("open attachment test search index")),
    )
}

fn install_timeline(manager: &TimelineManager, room: MatrixRoom, timeline: Arc<Timeline>) {
    let room_id = room.room_id().to_string();
    let reservation = manager
        .sessions
        .reserve(TimelineKey::new(CLIENT_ID, &room_id));
    let generation = reservation.generation();
    let scope = timeline_item_id_scope(CLIENT_ID, &room_id, generation.value());
    let session = TimelineSession::prepared(timeline, room, generation, scope);
    let installed = reservation
        .claim()
        .expect("attachment session claims")
        .install(session);
    assert!(installed.is_ok(), "attachment session installs");
}

fn uploaded_attachment() -> RoomUploadedAttachment {
    RoomUploadedAttachment {
        thread_file: None,
        filename: "photo.png".to_owned(),
        mime_type: "image/png".to_owned(),
        size: 5,
        url: Some("mxc://example.org/photo".to_owned()),
        source_json: None,
        metadata_removal: None,
    }
}

#[tokio::test]
async fn open_timeline_attachment_send_enqueues_send_queue_local_echo() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room = server
        .sync_joined_room(&client, room_id!("!attachment:example.org"))
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"/state/m\.room\.encryption/?$"))
        .respond_with(ResponseTemplate::new(404).set_body_json(
            serde_json::json!({"errcode":"M_NOT_FOUND","error":"No encryption state"}),
        ))
        .mount(&server)
        .await;
    let queue = room.send_queue();
    queue.set_enabled(false);

    let timeline = Arc::new(
        TimelineBuilder::new(&room)
            .build()
            .await
            .expect("attachment timeline builds"),
    );
    let manager = test_timeline_manager();
    install_timeline(&manager, room.clone(), timeline);

    let (local_echoes, mut updates) = queue.subscribe().await.expect("subscribe send queue");
    assert!(local_echoes.is_empty());

    manager
        .send_uploaded_attachment(
            CLIENT_ID,
            room.room_id().as_str(),
            uploaded_attachment(),
            None,
            None,
            None,
            &[],
        )
        .await
        .expect("open timeline accepts attachment into the send queue");

    let transaction_id = match timeout(Duration::from_secs(1), updates.recv())
        .await
        .expect("new attachment local echo")
    {
        Ok(RoomSendQueueUpdate::NewLocalEvent(local_echo)) => {
            assert!(matches!(
                local_echo.content,
                LocalEchoContent::Event {
                    send_error: None,
                    ..
                }
            ));
            local_echo.transaction_id
        }
        Ok(other) => panic!("expected attachment local echo, got {other:?}"),
        Err(error) => panic!("send queue update receiver failed: {error}"),
    };

    let (local_echoes, _) = queue.subscribe().await.expect("resubscribe send queue");
    assert!(local_echoes.iter().any(|local_echo| {
        local_echo.transaction_id == transaction_id
            && matches!(
                local_echo.content,
                LocalEchoContent::Event {
                    send_error: None,
                    ..
                }
            )
    }));
}

#[tokio::test]
async fn standard_upload_requires_confirmed_encryption_before_uploading_bytes() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id!("!upload:example.org")),
        )
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"/state/m\.room\.encryption/?$"))
        .respond_with(
            ResponseTemplate::new(403)
                .set_body_json(serde_json::json!({"errcode":"M_FORBIDDEN","error":"Unavailable"})),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"/upload"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&server)
        .await;
    let timeline = crate::room::Timeline::from_matrix_room(CLIENT_ID.to_owned(), room);
    assert!(
        timeline
            .upload_attachment(crate::room::RoomAttachmentUpload {
                filename: "notes.txt".into(),
                mime_type: "text/plain".into(),
                data: b"notes".to_vec(),
            })
            .await
            .is_err()
    );
    server.verify().await;
}

#[tokio::test]
async fn attachment_send_paths_require_media_encryption_to_match_the_room() {
    for encrypted in [true, false] {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!send:example.org")),
            )
            .await;
        let response = if encrypted {
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"algorithm":"m.megolm.v1.aes-sha2"}))
        } else {
            ResponseTemplate::new(404).set_body_json(
                serde_json::json!({"errcode":"M_NOT_FOUND","error":"No encryption state"}),
            )
        };
        Mock::given(method("GET"))
            .and(path_regex(r"/state/m\.room\.encryption/?$"))
            .respond_with(response)
            .mount(&server)
            .await;
        let manager = test_timeline_manager();
        let sdk_timeline = Arc::new(TimelineBuilder::new(&room).build().await.expect("timeline"));
        install_timeline(&manager, room.clone(), sdk_timeline);
        let timeline = crate::room::Timeline::from_matrix_room(CLIENT_ID.to_owned(), room.clone());
        let mut attachment = uploaded_attachment();
        if !encrypted {
            attachment.url = None;
            attachment.source_json = Some("{}".into());
        }
        let direct = timeline
            .send_uploaded_attachment(attachment.clone(), None, None, None, &[])
            .await
            .expect_err("direct send checks room encryption");
        let queued = manager
            .send_uploaded_attachment(
                CLIENT_ID,
                room.room_id().as_str(),
                attachment,
                None,
                None,
                None,
                &[],
            )
            .await
            .expect_err("queued send checks room encryption");
        for error in [direct, queued] {
            assert!(
                error
                    .to_string()
                    .contains("Invalid media source for room encryption"),
                "{error}"
            );
        }
        let (echoes, _) = room.send_queue().subscribe().await.expect("subscribe");
        assert!(echoes.is_empty());
    }
}
