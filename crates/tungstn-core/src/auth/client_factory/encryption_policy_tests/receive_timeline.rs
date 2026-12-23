//! Candidate receive policies exercised through the live production projection.
//! All clients, ciphertext, identities, and history exports are synthetic.

use matrix_sdk_base::crypto::TrustRequirement;

use crate::timeline::DecryptionFailureCause;

mod backup;
mod fixture;
use fixture::ReceiveFixture;

const CANDIDATES: [TrustRequirement; 2] = [
    TrustRequirement::CrossSignedOrLegacy,
    TrustRequirement::CrossSigned,
];

#[tokio::test]
async fn candidate_receive_policy_accepts_signed_key_and_ciphertext_in_the_same_sync() {
    for requirement in CANDIDATES {
        let mut fixture = ReceiveFixture::new(requirement, true).await;
        fixture.sync_message(true).await;
        fixture.expect_plaintext().await;
        fixture.assert_sender_is_not_manually_verified().await;
        fixture.finish().await;
    }
}

#[tokio::test]
async fn candidate_receive_policy_automatically_replaces_the_same_item_after_key_arrival() {
    for requirement in CANDIDATES {
        let mut fixture = ReceiveFixture::new(requirement, true).await;
        fixture.sync_message(false).await;
        let encrypted = fixture.expect_encrypted(None).await;

        // Only deliver the original SDK key share. Do not decrypt explicitly,
        // request a retry, resend the event, or reopen the timeline.
        fixture.sync_key().await;
        let decrypted = fixture.expect_plaintext().await;
        assert_eq!(decrypted.timeline_item_id, encrypted.timeline_item_id);
        assert_eq!(decrypted.remote_event_id, encrypted.remote_event_id);
        fixture.finish().await;
    }
}

#[tokio::test]
async fn candidate_receive_policy_automatically_retries_after_sender_owner_signing() {
    for requirement in CANDIDATES {
        let mut fixture = ReceiveFixture::new(requirement, false).await;
        fixture.sync_message(true).await;
        let encrypted = fixture
            .expect_encrypted(Some(DecryptionFailureCause::SenderDeviceUnsigned))
            .await;

        fixture.sign_sender_and_refresh().await;
        let decrypted = fixture.expect_plaintext().await;
        assert_eq!(decrypted.timeline_item_id, encrypted.timeline_item_id);
        assert_eq!(decrypted.remote_event_id, encrypted.remote_event_id);
        fixture.assert_sender_is_not_manually_verified().await;
        fixture.finish().await;
    }
}

#[tokio::test]
async fn candidate_receive_policy_recovers_changed_identity_after_explicit_resolution_and_reopen() {
    for requirement in CANDIDATES {
        let mut fixture = ReceiveFixture::new(requirement, true).await;
        fixture.verify_then_replace_sender_identity().await;
        // The message was sent before the replacement but reaches this device
        // after it has learned that the previously verified identity changed.
        fixture.sync_message(true).await;
        let encrypted = fixture
            .expect_encrypted(Some(DecryptionFailureCause::SenderIdentityChanged))
            .await;

        // Simply revisiting the room must not withdraw contact verification.
        fixture.reopen().await;
        fixture
            .expect_encrypted(Some(DecryptionFailureCause::SenderIdentityChanged))
            .await;
        fixture.withdraw_sender_verification().await;
        fixture.reopen().await;
        let decrypted = fixture.expect_plaintext().await;
        assert_eq!(decrypted.remote_event_id, encrypted.remote_event_id);
        assert_ne!(decrypted.timeline_item_id, encrypted.timeline_item_id);
        fixture.assert_sender_is_not_manually_verified().await;
        fixture.finish().await;
    }
}

#[tokio::test]
async fn legacy_compatible_receive_policy_automatically_retries_imported_history() {
    let mut fixture = ReceiveFixture::new(TrustRequirement::CrossSignedOrLegacy, false).await;
    fixture.sync_message(false).await;
    let encrypted = fixture.expect_encrypted(None).await;

    // The receiver never gets the direct key share. Import an SDK export into
    // its fresh crypto store while the original failed timeline item is open.
    fixture.import_history().await;
    let decrypted = fixture.expect_plaintext().await;
    assert_eq!(decrypted.timeline_item_id, encrypted.timeline_item_id);
    assert_eq!(decrypted.remote_event_id, encrypted.remote_event_id);
    fixture.finish().await;
}

#[tokio::test]
async fn strict_receive_policy_explains_imported_history_with_unknown_sender_provenance() {
    let mut fixture = ReceiveFixture::new(TrustRequirement::CrossSigned, false).await;
    fixture.import_history().await;
    fixture.sync_message(false).await;
    fixture
        .expect_encrypted(Some(DecryptionFailureCause::SenderDeviceUnknown))
        .await;
    fixture.finish().await;
}
