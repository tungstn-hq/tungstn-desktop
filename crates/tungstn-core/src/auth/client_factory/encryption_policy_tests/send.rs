use std::{collections::BTreeSet, iter, sync::Arc};

use matrix_sdk::{
    QueueWedgeError,
    ruma::{room_id, user_id},
};
use matrix_sdk_base::crypto::{
    CollectStrategy, EncryptionSettings, LocalTrust, OlmError, OlmMachine, TrustRequirement,
    types::requests::ToDeviceRequest,
};

use super::fixture::{
    KeyDirectory, assert_decrypts, assert_receive_failure, deliver, encrypted_event,
};

fn settings(strategy: CollectStrategy) -> EncryptionSettings {
    EncryptionSettings {
        sharing_strategy: strategy,
        ..Default::default()
    }
}

fn recipients(requests: &[Arc<ToDeviceRequest>], event_type: &str) -> BTreeSet<(String, String)> {
    requests
        .iter()
        .filter(|request| request.event_type.to_string() == event_type)
        .flat_map(|request| request.messages.iter())
        .flat_map(|(user, devices)| {
            devices
                .keys()
                .map(move |device| (user.to_string(), device.to_string()))
        })
        .collect()
}

fn wedge(error: OlmError) -> QueueWedgeError {
    QueueWedgeError::from(&matrix_sdk::Error::OlmError(Box::new(error)))
}

#[tokio::test]
async fn recipient_policy_comparison_proves_delivery_and_unsigned_exclusions() {
    for strategy in [
        super::super::room_key_recipient_strategy(),
        CollectStrategy::IdentityBasedStrategy,
    ] {
        let alice = OlmMachine::new(user_id!("@alice:example.org"), "ALICE".into()).await;
        let bob = OlmMachine::new(user_id!("@bob:example.org"), "SIGNED".into()).await;
        let bob_unsigned = OlmMachine::new(bob.user_id(), "UNSIGNED".into()).await;
        let carol = OlmMachine::new(user_id!("@carol:example.org"), "NO_IDENTITY".into()).await;
        let mut directory = KeyDirectory::new();
        for (machine, signed) in [
            (&alice, true),
            (&bob, true),
            (&bob_unsigned, false),
            (&carol, false),
        ] {
            directory.publish(machine, signed).await;
        }
        for machine in [&alice, &bob, &bob_unsigned, &carol] {
            directory.query(machine).await;
        }
        directory.establish_sessions(&alice).await;
        assert!(
            !alice
                .get_identity(bob.user_id(), None)
                .await
                .expect("identity")
                .expect("Bob identity")
                .is_verified(),
            "owner-signing does not mean Alice manually verified Bob"
        );
        let room = room_id!("!recipient-policy:example.org");
        let candidate = matches!(strategy, CollectStrategy::IdentityBasedStrategy);
        let requests = alice
            .share_room_key(
                room,
                [bob.user_id(), carol.user_id()].into_iter(),
                settings(strategy),
            )
            .await
            .expect("both policies allow sending to this mixed room");
        let signed = (bob.user_id().to_string(), bob.device_id().to_string());
        let unsigned = (
            bob_unsigned.user_id().to_string(),
            bob_unsigned.device_id().to_string(),
        );
        let no_identity = (carol.user_id().to_string(), carol.device_id().to_string());
        assert_eq!(
            recipients(&requests, "m.room.encrypted"),
            if candidate {
                BTreeSet::from([signed])
            } else {
                BTreeSet::from([signed, unsigned.clone(), no_identity.clone()])
            }
        );
        assert_eq!(
            recipients(&requests, "m.room_key.withheld"),
            if candidate {
                BTreeSet::from([unsigned, no_identity])
            } else {
                BTreeSet::new()
            }
        );
        for request in requests
            .iter()
            .filter(|r| r.event_type.to_string() == "m.room_key.withheld")
        {
            for content in request
                .messages
                .values()
                .flat_map(|devices| devices.values())
            {
                let value: serde_json::Value =
                    serde_json::from_str(content.json().get()).expect("withheld content");
                assert_eq!(value["code"], "m.unverified");
            }
        }
        deliver(&alice, &[&bob, &bob_unsigned, &carol], &requests).await;
        let event = encrypted_event(&alice, room).await;
        assert_decrypts(&bob, room, &event, TrustRequirement::Untrusted).await;
        for excluded in [&bob_unsigned, &carol] {
            if candidate {
                let error = excluded
                    .decrypt_room_event(
                        &event,
                        room,
                        &super::fixture::decryption_settings(TrustRequirement::Untrusted),
                    )
                    .await
                    .expect_err("excluded recipient must not have the room key");
                assert!(
                    matches!(
                        error,
                        matrix_sdk_base::crypto::MegolmError::MissingRoomKey(_)
                    ),
                    "unexpected decryption failure: {error:?}"
                );
                assert_receive_failure(
                    excluded,
                    room,
                    &event,
                    TrustRequirement::Untrusted,
                    crate::timeline::DecryptionFailureCause::WithheldForUnverifiedDevice,
                )
                .await;
            } else {
                assert_decrypts(excluded, room, &event, TrustRequirement::Untrusted).await;
            }
        }
    }
}

#[tokio::test]
async fn identity_policy_does_not_turn_persistent_ignore_into_owner_signing() {
    let alice = OlmMachine::new(user_id!("@alice:example.org"), "ALICE".into()).await;
    let bob = OlmMachine::new(user_id!("@bob:example.org"), "UNSIGNED".into()).await;
    let bob_signed = OlmMachine::new(bob.user_id(), "SIGNED".into()).await;
    let mut directory = KeyDirectory::new();
    directory.publish(&alice, true).await;
    directory.publish(&bob_signed, true).await;
    directory.publish(&bob, false).await;
    directory.query(&alice).await;
    let signature = alice
        .get_identity(bob.user_id(), None)
        .await
        .expect("identity lookup")
        .expect("Bob identity")
        .other()
        .expect("other identity")
        .verify()
        .await
        .expect("verify synthetic contact");
    directory.apply_signatures(&signature.signed_keys);
    directory.query(&alice).await;
    directory.establish_sessions(&alice).await;
    let legacy_room = room_id!("!ignored-current:example.org");
    let error = alice
        .share_room_key(
            legacy_room,
            iter::once(bob.user_id()),
            settings(super::super::room_key_recipient_strategy()),
        )
        .await
        .expect_err("current policy blocks an unsigned device of a verified user");
    assert!(matches!(
        wedge(error),
        QueueWedgeError::InsecureDevices { .. }
    ));
    alice
        .get_device(bob.user_id(), bob.device_id(), None)
        .await
        .expect("device lookup")
        .expect("Bob device")
        .set_local_trust(LocalTrust::Ignored)
        .await
        .expect("persist explicit trust override");
    let current = alice
        .share_room_key(
            legacy_room,
            iter::once(bob.user_id()),
            settings(super::super::room_key_recipient_strategy()),
        )
        .await
        .expect("current policy accepts its explicit override");
    assert_eq!(
        recipients(&current, "m.room.encrypted"),
        BTreeSet::from([
            (bob.user_id().to_string(), bob.device_id().to_string()),
            (
                bob_signed.user_id().to_string(),
                bob_signed.device_id().to_string()
            ),
        ])
    );
    let requests = alice
        .share_room_key(
            room_id!("!ignored:example.org"),
            iter::once(bob.user_id()),
            settings(CollectStrategy::IdentityBasedStrategy),
        )
        .await
        .expect("excluded recipient does not wedge the send");
    assert_eq!(
        recipients(&requests, "m.room.encrypted"),
        BTreeSet::from([(
            bob_signed.user_id().to_string(),
            bob_signed.device_id().to_string()
        ),])
    );
    assert_eq!(
        recipients(&requests, "m.room_key.withheld"),
        BTreeSet::from([(bob.user_id().to_string(), bob.device_id().to_string())])
    );
}

#[tokio::test]
async fn identity_policy_requires_own_identity_recovery_before_retry() {
    let owner = OlmMachine::new(user_id!("@alice:example.org"), "OLD".into()).await;
    let alice = OlmMachine::new(owner.user_id(), "NEW".into()).await;
    let bob = OlmMachine::new(user_id!("@bob:example.org"), "BOB".into()).await;
    let room = room_id!("!own-readiness:example.org");
    let policy = settings(CollectStrategy::IdentityBasedStrategy);
    let mut directory = KeyDirectory::new();
    directory.publish(&bob, true).await;
    directory.query(&alice).await;
    let error = alice
        .share_room_key(room, iter::once(bob.user_id()), policy.clone())
        .await
        .expect_err("missing own identity");
    assert!(matches!(
        wedge(error),
        QueueWedgeError::CrossVerificationRequired
    ));

    directory.publish(&owner, true).await;
    directory.publish(&alice, false).await;
    directory.query(&alice).await;
    assert!(
        !alice
            .get_identity(alice.user_id(), None)
            .await
            .expect("own identity lookup")
            .expect("published own identity")
            .is_verified()
    );
    let error = alice
        .share_room_key(room, iter::once(bob.user_id()), policy.clone())
        .await
        .expect_err("untrusted own identity");
    assert!(matches!(
        wedge(error),
        QueueWedgeError::CrossVerificationRequired
    ));
    let export = owner
        .export_cross_signing_keys()
        .await
        .expect("export identity")
        .expect("private identity");
    alice
        .import_cross_signing_keys(export)
        .await
        .expect("recover the existing own identity");
    directory.establish_sessions(&alice).await;
    directory.query(&bob).await;
    let requests = alice
        .share_room_key(room, iter::once(bob.user_id()), policy)
        .await
        .expect("retry after recovery");
    assert_eq!(
        recipients(&requests, "m.room.encrypted"),
        BTreeSet::from([(bob.user_id().to_string(), bob.device_id().to_string())])
    );
    deliver(&alice, &[&bob], &requests).await;
    assert_decrypts(
        &bob,
        room,
        &encrypted_event(&alice, room).await,
        TrustRequirement::Untrusted,
    )
    .await;
}

#[tokio::test]
async fn changed_verified_identity_requires_explicit_resolution_before_delivery() {
    for strategy in [
        super::super::room_key_recipient_strategy(),
        CollectStrategy::IdentityBasedStrategy,
    ] {
        let alice = OlmMachine::new(user_id!("@alice:example.org"), "ALICE".into()).await;
        let bob = OlmMachine::new(user_id!("@bob:example.org"), "BOB".into()).await;
        let mut directory = KeyDirectory::new();
        directory.publish(&alice, true).await;
        directory.publish(&bob, true).await;
        directory.query(&alice).await;
        let signature = alice
            .get_identity(bob.user_id(), None)
            .await
            .expect("identity lookup")
            .expect("Bob identity")
            .other()
            .expect("other identity")
            .verify()
            .await
            .expect("explicitly verify synthetic contact");
        directory.apply_signatures(&signature.signed_keys);
        directory.query(&alice).await;
        assert!(
            alice
                .get_identity(bob.user_id(), None)
                .await
                .expect("identity lookup")
                .expect("Bob identity")
                .is_verified()
        );

        directory.bootstrap(&bob, true).await;
        directory.query(&alice).await;
        directory.query(&bob).await;
        directory.establish_sessions(&alice).await;
        let room = room_id!("!changed-identity:example.org");
        let policy = settings(strategy);
        let error = alice
            .share_room_key(room, iter::once(bob.user_id()), policy.clone())
            .await
            .expect_err("changed verified identity must block");
        let QueueWedgeError::IdentityViolations { users } = wedge(error) else {
            panic!("identity change must retain the existing explicit remediation contract");
        };
        assert_eq!(users, vec![bob.user_id().to_owned()]);
        alice
            .get_identity(bob.user_id(), None)
            .await
            .expect("identity lookup")
            .expect("changed identity")
            .withdraw_verification()
            .await
            .expect("explicitly acknowledge identity change");
        let requests = alice
            .share_room_key(room, iter::once(bob.user_id()), policy)
            .await
            .expect("retry the original room after explicit resolution");
        assert_eq!(
            recipients(&requests, "m.room.encrypted"),
            BTreeSet::from([(bob.user_id().to_string(), bob.device_id().to_string())])
        );
        deliver(&alice, &[&bob], &requests).await;
        assert_decrypts(
            &bob,
            room,
            &encrypted_event(&alice, room).await,
            TrustRequirement::CrossSignedOrLegacy,
        )
        .await;
    }
}
