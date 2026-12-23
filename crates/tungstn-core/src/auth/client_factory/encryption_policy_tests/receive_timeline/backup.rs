//! Same-account recovery through SDK-encrypted server backups and SQLite stores.

use matrix_sdk_base::crypto::TrustRequirement;

use crate::timeline::DecryptionFailureCause;

use super::fixture::ReceiveFixture;

#[tokio::test]
async fn legacy_receive_policy_recovers_from_backup_and_retains_history_after_store_restart() {
    for signed_sender in [true, false] {
        let requirement = TrustRequirement::CrossSignedOrLegacy;
        let fixture = ReceiveFixture::new(requirement, signed_sender).await;
        let (mut fixture, recovery) = fixture.with_recoverable_backup(requirement).await;
        fixture.sync_message(false).await;
        let encrypted = fixture.expect_encrypted(None).await;

        // Only restore this account's secrets. The SDK downloads the room key
        // and retries the open event; no direct share or explicit retry is used.
        fixture.recover_backup(&recovery).await;
        let decrypted = fixture.expect_plaintext().await;
        assert_eq!(decrypted.timeline_item_id, encrypted.timeline_item_id);
        assert_eq!(decrypted.remote_event_id, encrypted.remote_event_id);
        recovery.assert_downloaded();
        if signed_sender {
            fixture.assert_sender_is_not_manually_verified().await;
        }

        recovery.disable_downloads();
        let mut fixture = fixture.restart_recovered_receiver(requirement).await;
        fixture.sync_message(false).await;
        let restored = fixture.expect_plaintext().await;
        assert_eq!(restored.remote_event_id, decrypted.remote_event_id);
        assert_ne!(restored.timeline_item_id, decrypted.timeline_item_id);
        recovery.assert_no_further_successful_downloads_or_replacement();
        fixture.finish().await;
    }
}

#[tokio::test]
async fn strict_receive_policy_preserves_backup_provenance_failure_after_store_restart() {
    for signed_sender in [true, false] {
        let requirement = TrustRequirement::CrossSigned;
        let fixture = ReceiveFixture::new(requirement, signed_sender).await;
        let (mut fixture, recovery) = fixture.with_recoverable_backup(requirement).await;
        fixture.recover_backup(&recovery).await;
        // Import before the event to qualify the trust decision independently
        // of the SDK's presentation when a delayed retry also fails to decrypt.
        fixture.download_backup_room().await;
        recovery.assert_downloaded();
        fixture.sync_message(false).await;
        let encrypted = fixture
            .expect_encrypted(Some(DecryptionFailureCause::SenderDeviceUnknown))
            .await;
        if signed_sender {
            fixture.assert_sender_is_not_manually_verified().await;
        }

        recovery.disable_downloads();
        let mut fixture = fixture.restart_recovered_receiver(requirement).await;
        fixture.sync_message(false).await;
        let restored = fixture
            .expect_encrypted(Some(DecryptionFailureCause::SenderDeviceUnknown))
            .await;
        assert_eq!(restored.remote_event_id, encrypted.remote_event_id);
        assert_ne!(restored.timeline_item_id, encrypted.timeline_item_id);
        recovery.assert_no_further_successful_downloads_or_replacement();
        fixture.finish().await;
    }
}
