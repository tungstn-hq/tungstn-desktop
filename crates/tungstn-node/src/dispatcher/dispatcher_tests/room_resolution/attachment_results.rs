use std::time::Duration;

use matrix_sdk::{
    ruma::event_id,
    send_queue::{LocalEchoContent, RoomSendQueueUpdate},
};
use tokio::time::timeout;

use super::*;

fn uploaded_attachment_args(client_id: &str) -> Value {
    json!({
        "clientId": client_id,
        "roomId": JOINED_ROOM_ID,
        "attachment": {
            "filename": "photo.png",
            "mime_type": "image/png",
            "size": 5,
            "url": "mxc://example.org/photo",
            "source_json": null
        },
        "replyToEventId": null,
        "caption": null,
        "formattedCaption": null,
        "mentionedUserIds": []
    })
}

#[tokio::test]
async fn closed_timeline_preserves_remote_event_id_through_dispatch() {
    let fixture = RoomResolutionFixture::new().await;
    assert!(
        !fixture
            .state
            .app
            .timelines()
            .is_open(&fixture.primary_client_id, JOINED_ROOM_ID)
    );

    fixture
        .primary_server
        .mock_room_state_encryption()
        .plain()
        .mount()
        .await;
    fixture
        .primary_server
        .mock_room_send()
        .ok(event_id!("$attachment:example.org"))
        .expect(1)
        .mount()
        .await;

    let result = dispatch(
        &fixture.state,
        "send_uploaded_attachment",
        uploaded_attachment_args(&fixture.primary_client_id),
    )
    .await
    .expect("closed-timeline attachment send should succeed");

    assert_eq!(result, json!("$attachment:example.org"));
    fixture.cleanup();
}

#[tokio::test]
async fn open_timeline_queues_local_echo_and_returns_empty_string_through_dispatch() {
    let fixture = RoomResolutionFixture::new().await;
    fixture
        .primary_server
        .mock_room_state_encryption()
        .plain()
        .mount()
        .await;
    fixture
        .primary_server
        .mock_get_members()
        .ok(Vec::new())
        .mock_once()
        .mount()
        .await;

    let (room, own_user_id) = {
        let session = fixture
            .state
            .app
            .clients()
            .get_client(&fixture.primary_client_id)
            .expect("primary client should be registered");
        let room = session
            .client
            .get_room(&owned_room_id(JOINED_ROOM_ID))
            .expect("joined fixture room should be SDK-known");
        let own_user_id = session
            .client
            .user_id()
            .expect("primary client should have a user ID")
            .to_string();
        (room, own_user_id)
    };
    let queue = room.send_queue();
    queue.set_enabled(false);

    let opened = fixture
        .state
        .app
        .timelines()
        .open_timeline(&fixture.primary_client_id, room, own_user_id)
        .await
        .expect("fixture timeline should open");
    fixture
        .state
        .install_timeline_subscription(opened.view, opened.generation, None, opened.subscription)
        .await
        .expect("timeline subscription should install");
    assert!(
        fixture
            .state
            .app
            .timelines()
            .is_open(&fixture.primary_client_id, JOINED_ROOM_ID)
    );
    let (local_echoes, mut updates) = queue.subscribe().await.expect("subscribe send queue");
    assert!(local_echoes.is_empty());

    let result = dispatch(
        &fixture.state,
        "send_uploaded_attachment",
        uploaded_attachment_args(&fixture.primary_client_id),
    )
    .await
    .expect("open-timeline attachment send should enqueue");

    assert_eq!(result, json!(""));
    let update = timeout(Duration::from_secs(1), updates.recv())
        .await
        .expect("attachment local echo should arrive")
        .expect("send queue update receiver should remain open");
    match update {
        RoomSendQueueUpdate::NewLocalEvent(local_echo) => assert!(matches!(
            local_echo.content,
            LocalEchoContent::Event {
                send_error: None,
                ..
            }
        )),
        other => panic!("expected attachment local echo, got {other:?}"),
    }

    drop(updates);
    drop(queue);
    fixture.cleanup();
}
