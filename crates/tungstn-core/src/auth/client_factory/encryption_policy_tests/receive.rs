use std::iter;

use crate::timeline::{DecryptionFailureCause, EventContent, convert_timeline_event};
use matrix_sdk::{
    deserialized_responses::TimelineEvent,
    ruma::{room_id, user_id},
};
use matrix_sdk_base::crypto::{EncryptionSettings, OlmMachine, TrustRequirement};

use super::fixture::{
    KeyDirectory, MESSAGE, assert_decrypts, assert_receive_failure, decryption_settings, deliver,
    encrypted_event,
};

#[tokio::test]
async fn receive_policy_requires_owner_signing_and_retries_the_same_encrypted_event() {
    let alice = OlmMachine::new(user_id!("@alice:example.org"), "UNSIGNED".into()).await;
    let bob = OlmMachine::new(user_id!("@bob:example.org"), "BOB".into()).await;
    let mut directory = KeyDirectory::new();
    directory.publish(&alice, false).await;
    directory.publish(&bob, true).await;
    directory.query(&alice).await;
    directory.query(&bob).await;
    directory.establish_sessions(&alice).await;
    let room = room_id!("!receive-policy:example.org");
    let requests = alice
        .share_room_key(
            room,
            iter::once(bob.user_id()),
            EncryptionSettings::default(),
        )
        .await
        .expect("share session");
    deliver(&alice, &[&bob], &requests).await;
    let event = encrypted_event(&alice, room).await;
    assert_decrypts(&bob, room, &event, TrustRequirement::Untrusted).await;
    for requirement in [
        TrustRequirement::CrossSignedOrLegacy,
        TrustRequirement::CrossSigned,
    ] {
        let error = bob
            .decrypt_room_event(&event, room, &decryption_settings(requirement))
            .await
            .expect_err("unsigned sender is not displayable under candidate policy");
        assert!(
            matches!(
                error,
                matrix_sdk_base::crypto::MegolmError::SenderIdentityNotTrusted(_)
            ),
            "unexpected failure: {error:?}"
        );
        let projected = assert_receive_failure(
            &bob,
            room,
            &event,
            requirement,
            DecryptionFailureCause::SenderDeviceUnsigned,
        )
        .await;
        assert_eq!(
            projected.remote_event_id.as_deref(),
            Some("$policy-evaluation:example.org")
        );
    }
    directory.publish(&alice, true).await;
    directory.query(&bob).await;
    assert!(
        !bob.get_identity(alice.user_id(), None)
            .await
            .expect("identity lookup")
            .expect("Alice identity")
            .is_verified()
    );
    for requirement in [
        TrustRequirement::CrossSignedOrLegacy,
        TrustRequirement::CrossSigned,
    ] {
        assert_decrypts(&bob, room, &event, requirement).await;
        let decrypted = bob
            .decrypt_room_event(&event, room, &decryption_settings(requirement))
            .await
            .expect("retry the same ciphertext after owner signing");
        let projected = convert_timeline_event(&TimelineEvent::from_decrypted(decrypted, None))
            .expect("decrypted event projection");
        assert_eq!(projected.timeline_item_id, "$policy-evaluation:example.org");
        assert_eq!(
            projected.remote_event_id.as_deref(),
            Some("$policy-evaluation:example.org")
        );
        assert!(matches!(projected.content, EventContent::Text { body, .. } if body == MESSAGE));
    }
}

#[tokio::test]
async fn imported_history_distinguishes_legacy_compatible_and_strict_receive_policies() {
    let alice = OlmMachine::new(user_id!("@alice:example.org"), "ALICE".into()).await;
    let bob = OlmMachine::new(user_id!("@bob:example.org"), "BOB".into()).await;
    let mut directory = KeyDirectory::new();
    directory.publish(&alice, false).await;
    directory.publish(&bob, false).await;
    directory.query(&alice).await;
    directory.query(&bob).await;
    directory.establish_sessions(&alice).await;
    let room = room_id!("!imported-history:example.org");
    let requests = alice
        .share_room_key(
            room,
            iter::once(bob.user_id()),
            EncryptionSettings::default(),
        )
        .await
        .expect("share session");
    deliver(&alice, &[&bob], &requests).await;
    let event = encrypted_event(&alice, room).await;
    let keys = bob
        .store()
        .export_room_keys(|session| session.room_id() == room)
        .await
        .expect("export synthetic history key");
    assert_eq!(keys.len(), 1);
    let restored = OlmMachine::new(bob.user_id(), "RESTORED".into()).await;
    restored
        .store()
        .import_exported_room_keys(keys, |_, _| {})
        .await
        .expect("import historical session");
    assert_decrypts(&restored, room, &event, TrustRequirement::Untrusted).await;
    assert_decrypts(
        &restored,
        room,
        &event,
        TrustRequirement::CrossSignedOrLegacy,
    )
    .await;
    let error = restored
        .decrypt_room_event(
            &event,
            room,
            &decryption_settings(TrustRequirement::CrossSigned),
        )
        .await
        .expect_err("strict policy requires known owner-signed sender");
    assert!(
        matches!(
            error,
            matrix_sdk_base::crypto::MegolmError::SenderIdentityNotTrusted(_)
        ),
        "unexpected failure: {error:?}"
    );
    assert_receive_failure(
        &restored,
        room,
        &event,
        TrustRequirement::CrossSigned,
        DecryptionFailureCause::SenderDeviceUnknown,
    )
    .await;
}

#[tokio::test]
async fn changed_sender_identity_projects_a_receive_trust_failure_without_missing_key_guidance() {
    let alice = OlmMachine::new(user_id!("@alice:example.org"), "ALICE".into()).await;
    let bob = OlmMachine::new(user_id!("@bob:example.org"), "BOB".into()).await;
    let mut directory = KeyDirectory::new();
    directory.publish(&alice, true).await;
    directory.publish(&bob, true).await;
    directory.query(&bob).await;
    let signature = bob
        .get_identity(alice.user_id(), None)
        .await
        .expect("identity lookup")
        .expect("Alice identity")
        .other()
        .expect("other identity")
        .verify()
        .await
        .expect("verify synthetic contact");
    directory.apply_signatures(&signature.signed_keys);
    directory.query(&bob).await;
    assert!(
        bob.get_identity(alice.user_id(), None)
            .await
            .expect("identity lookup")
            .expect("verified identity")
            .is_verified()
    );

    directory.bootstrap(&alice, true).await;
    directory.query(&alice).await;
    directory.query(&bob).await;
    directory.establish_sessions(&alice).await;
    let room = room_id!("!changed-receive-identity:example.org");
    let requests = alice
        .share_room_key(
            room,
            iter::once(bob.user_id()),
            EncryptionSettings::default(),
        )
        .await
        .expect("share actual room key");
    deliver(&alice, &[&bob], &requests).await;
    let event = encrypted_event(&alice, room).await;
    assert_decrypts(&bob, room, &event, TrustRequirement::Untrusted).await;
    for requirement in [
        TrustRequirement::CrossSignedOrLegacy,
        TrustRequirement::CrossSigned,
    ] {
        assert_receive_failure(
            &bob,
            room,
            &event,
            requirement,
            DecryptionFailureCause::SenderIdentityChanged,
        )
        .await;
    }
    // Projection itself must not withdraw previous verification or weaken trust.
    assert!(
        bob.get_identity(alice.user_id(), None)
            .await
            .expect("identity lookup")
            .expect("changed identity")
            .has_verification_violation()
    );
}
