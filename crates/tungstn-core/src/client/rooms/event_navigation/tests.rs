use matrix_sdk::{
    ruma::{RoomVersionId, device_id, event_id, room_id, user_id},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::json;

use super::*;

#[tokio::test]
async fn retry_after_receiving_the_withheld_key_resolves_the_same_reply() {
    let server = MatrixMockServer::new().await;
    server.mock_crypto_endpoints_preset().await;
    let (alice, bob) = (user_id!("@alice:localhost"), user_id!("@bob:localhost"));
    let sender = server
        .client_builder_for_crypto_end_to_end(alice, device_id!("SENDER"))
        .build()
        .await;
    let reader = server
        .client_builder_for_crypto_end_to_end(bob, device_id!("READER"))
        .build()
        .await;
    server.exchange_e2ee_identities(&sender, &reader).await;
    let room_id = room_id!("!history:localhost");
    let events = EventFactory::new().room(room_id).sender(alice);
    let joined = JoinedRoomBuilder::new(room_id)
        .add_state_event(events.create(alice, RoomVersionId::V1))
        .add_state_event(events.member(alice))
        .add_state_event(events.member(bob))
        .add_state_event(events.room_encryption());
    let sending_room = server.sync_room(&sender, joined.clone()).await;
    let room = server.sync_room(&reader, joined).await;
    server
        .mock_get_members()
        .ok(vec![
            events.member(alice).into_raw(),
            events.member(bob).into_raw(),
        ])
        .mount()
        .await;
    let reply = event_id!("$historical-reply");
    let (key_guard, key) = server.mock_capture_put_to_device(alice).await;
    let (sent, send_mock) = server.mock_room_send().ok_with_capture(reply, alice);
    let _send = send_mock.mount_as_scoped().await;
    sending_room.send_raw("m.room.message",json!({
        "body":"old reply","msgtype":"m.text",
        "m.relates_to":{"rel_type":"m.thread","event_id":"$a","is_falling_back":true,"m.in_reply_to":{"event_id":"$a"}}
    })).await.expect("send an encrypted thread reply");
    let ciphertext = tokio::time::timeout(Duration::from_secs(10), sent)
        .await
        .expect("encryption capture finished in time")
        .expect("reply was encrypted by the SDK");
    assert_eq!(
        ciphertext
            .get_field::<String>("type")
            .expect("read event type")
            .as_deref(),
        Some("m.room.encrypted")
    );
    server
        .mock_room_event()
        .expect_any_access_token()
        .match_event_id()
        .ok(TimelineEvent::from_plaintext(ciphertext))
        .mount()
        .await;
    let withheld_key = tokio::time::timeout(Duration::from_secs(10), key)
        .await
        .expect("the sender shared its Megolm key");
    drop(key_guard);
    let initial = resolve_display_event(&room, reply).await;
    assert!(
        matches!(initial, Err(CoreError::Crypto(_))),
        "expected missing-key crypto error, got {initial:?}"
    );
    server
        .mock_sync()
        .ok_and_run(&reader, |sync| {
            sync.add_to_device_event(
                withheld_key
                    .deserialize_as()
                    .expect("decode the withheld key"),
            );
        })
        .await;
    let (scope, display) = resolve_display_event(&room, reply)
        .await
        .expect("retry the original event after key delivery");
    assert_eq!(
        scope,
        TimelineScope::Thread {
            root_event_id: "$a".into()
        }
    );
    assert_eq!(display, reply);
}
