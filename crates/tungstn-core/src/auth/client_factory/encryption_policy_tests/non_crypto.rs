use std::sync::{Arc, Mutex};

use matrix_sdk::{
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    ruma::{
        device_id, event_id,
        events::room::{
            member::{MembershipState, RoomMemberEventContent},
            message::RoomMessageEventContent,
        },
        room_id, user_id,
    },
    test_utils::mocks::{MatrixMockServer, encryption::PendingToDeviceMessages},
};
use matrix_sdk_base::crypto::{CollectStrategy, TrustRequirement};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::json;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{method, path},
};

use super::fixture::{MESSAGE, assert_decrypts};

fn manual_encryption_settings() -> EncryptionSettings {
    EncryptionSettings {
        auto_enable_cross_signing: false,
        auto_enable_backups: false,
        backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
    }
}

#[tokio::test]
async fn account_session_without_crypto_keys_does_not_block_an_encrypted_room_send() {
    // Use the SDK's HTTP crypto fixture: /devices lists actual account sessions,
    // while /keys/query and /keys/claim serve only SDK-published crypto keys.
    let server = MatrixMockServer::from_server(MockServer::builder().start().await);
    server.mock_crypto_endpoints_preset().await;
    let alice_id = user_id!("@alice:example.org");
    let bob_id = user_id!("@bob:example.org");
    let alice = server
        .client_builder_for_crypto_end_to_end(alice_id, device_id!("ALICE"))
        .on_builder(|builder| {
            builder
                .with_room_key_recipient_strategy(CollectStrategy::IdentityBasedStrategy)
                .with_encryption_settings(manual_encryption_settings())
        })
        .build()
        .await;
    let bob = server
        .client_builder_for_crypto_end_to_end(bob_id, device_id!("BOB"))
        .on_builder(|builder| builder.with_encryption_settings(manual_encryption_settings()))
        .build()
        .await;
    alice
        .encryption()
        .bootstrap_cross_signing(None)
        .await
        .expect("Alice bootstrap");
    bob.encryption()
        .bootstrap_cross_signing(None)
        .await
        .expect("Bob bootstrap");
    server.exchange_e2ee_identities(&alice, &bob).await;

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/devices"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"devices": [
            {"device_id": "ALICE"},
            {"device_id": "ADMIN_UI", "display_name": "Account administration"}
        ]})))
        .expect(1)
        .mount(&server)
        .await;
    assert!(
        alice
            .devices()
            .await
            .expect("SDK session list")
            .devices
            .iter()
            .any(|device| device.device_id == device_id!("ADMIN_UI"))
    );
    let alice_machine = alice
        .olm_machine_for_testing()
        .await
        .as_ref()
        .expect("Alice machine")
        .clone();
    assert!(
        alice_machine
            .get_device(alice_id, device_id!("ADMIN_UI"), None)
            .await
            .expect("crypto device lookup")
            .is_none()
    );

    let room_id = room_id!("!non-crypto-session:example.org");
    let events = EventFactory::new().room(room_id);
    let members = [alice_id, bob_id].map(|user| {
        events
            .event(RoomMemberEventContent::new(MembershipState::Join))
            .sender(user)
            .state_key(user)
            .into_raw()
    });
    server.mock_get_members().ok(members.to_vec()).mount().await;
    let room = server
        .sync_room(
            &alice,
            JoinedRoomBuilder::new(room_id)
                .add_state_event(events.sender(alice_id).room_encryption()),
        )
        .await;
    let queue = Arc::new(Mutex::new(PendingToDeviceMessages::new()));
    let _capture = server.capture_put_to_device_traffic(queue.clone()).await;
    server
        .mock_room_send()
        .ok(event_id!("$policy:example.org"))
        .expect(1)
        .mount()
        .await;
    room.send(RoomMessageEventContent::text_plain(MESSAGE))
        .await
        .expect("non-crypto account session must not wedge encrypted send");
    {
        let captured = queue.lock().expect("capture queue");
        assert!(
            captured
                .get(bob_id)
                .expect("Bob key delivery")
                .contains_key(device_id!("BOB"))
        );
        assert!(
            captured
                .values()
                .all(|devices| !devices.contains_key(device_id!("ADMIN_UI")))
        );
    }
    server
        .sync_back_pending_to_device_messages(queue, &bob)
        .await;
    let requests = server
        .received_requests()
        .await
        .expect("recorded SDK requests");
    let claims = requests
        .iter()
        .filter(|request| request.url.path().ends_with("/keys/claim"))
        .collect::<Vec<_>>();
    assert!(
        !claims.is_empty(),
        "delivery must establish a real Olm session"
    );
    for claim in claims {
        let body: serde_json::Value = claim.body_json().expect("SDK key claim");
        assert!(
            body["one_time_keys"]
                .as_object()
                .expect("claimed keys")
                .values()
                .all(|devices| devices.get("ADMIN_UI").is_none())
        );
    }
    let sent = requests
        .iter()
        .find(|request| request.url.path().contains("/send/m.room.encrypted/"))
        .expect("SDK sends actual encrypted room event");
    let event = serde_json::from_value(json!({
        "event_id": "$policy:example.org",
        "origin_server_ts": 1,
        "sender": alice_id,
        "type": "m.room.encrypted",
        "content": sent.body_json::<serde_json::Value>().expect("encrypted room content"),
    }))
    .expect("encrypted event envelope");
    let bob_machine = bob
        .olm_machine_for_testing()
        .await
        .as_ref()
        .expect("Bob machine")
        .clone();
    assert_decrypts(
        &bob_machine,
        room_id,
        &event,
        TrustRequirement::CrossSignedOrLegacy,
    )
    .await;
    for client in [&alice, &bob] {
        client
            .encryption()
            .wait_for_e2ee_initialization_tasks()
            .await;
        client.pause().await.expect("close test client stores");
    }
}
