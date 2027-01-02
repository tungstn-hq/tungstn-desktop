//! Recovery capabilities and guarded key creation for one authenticated generation.

use matrix_sdk::{
    Client,
    encryption::{recovery::RecoveryError, secret_storage::SecretStorageError},
    ruma::events::{
        EventContentFromType, GlobalAccountDataEventType,
        secret_storage::key::{SecretStorageEncryptionAlgorithm, SecretStorageKeyEventContent},
    },
};
use matrix_sdk_base::crypto::secret_storage::{DecodeError, SecretStorageKey};
use serde_json::value::to_raw_value;

use super::{
    CrossSigningPrivateKeyState, RecoveryKeyCreationResult, RecoverySetupCapability,
    RemoteBackupState, SecurityBackupState, SecurityRecoveryState, VerificationError,
    VerificationHandle, backup_state, cross_signing_private_key_state, recovery_state,
};
use crate::error::Result;

pub(super) fn recovery_failure(error: RecoveryError) -> VerificationError {
    // Only key decoding/verification failures identify invalid user input.
    // Malformed or unsupported server metadata must remain a service failure.
    match error {
        RecoveryError::SecretStorage(SecretStorageError::SecretStorageKey(
            DecodeError::Prefix(..)
            | DecodeError::Parity(..)
            | DecodeError::Base58(_)
            | DecodeError::KeyLength(..)
            | DecodeError::Mac(_),
        )) => VerificationError::InvalidRecoveryKey,
        _ => VerificationError::RecoveryFailed,
    }
}

pub(super) struct RecoverySnapshot {
    pub private_keys: CrossSigningPrivateKeyState,
    pub state: SecurityRecoveryState,
    pub backup: SecurityBackupState,
    pub remote_backup: RemoteBackupState,
    pub capability: RecoverySetupCapability,
    pub key_id: Option<String>,
}

impl RecoverySnapshot {
    pub(super) async fn load(client: &Client) -> Self {
        let encryption = client.encryption();
        let backups = encryption.backups();
        let remote_backup = match backups.fetch_exists_on_server().await {
            Ok(true) => RemoteBackupState::Present,
            Ok(false) => RemoteBackupState::Absent,
            Err(_) => RemoteBackupState::Unknown,
        };
        // RecoveryState is cached. Check the server too: another device may
        // have created Secret Storage since the last sync. An error is never
        // evidence that storage is absent.
        // Use the same SDK query/deserialization as SecretStorage::is_enabled,
        // retaining its public key identifier for non-secret UX metadata.
        let (secret_storage, key_id) =
            match encryption.secret_storage().fetch_default_key_id().await {
                Ok(Some(raw)) => match raw.deserialize() {
                    Ok(content) => (Some(true), Some(content.key_id)),
                    Err(_) => (Some(false), None),
                },
                Ok(None) => (Some(false), None),
                Err(_) => (None, None),
            };
        let private_keys =
            cross_signing_private_key_state(encryption.cross_signing_status().await.as_ref());
        // Use the SDK's actual local backup capability, not its UI progress
        // state (e.g. Downloading) or the mere existence of a remote version.
        let backup_connected = backups.are_enabled().await;
        let state = recovery_state(encryption.recovery().state());
        let capability = match (state, secret_storage) {
            (SecurityRecoveryState::Unknown, _) | (_, None) => RecoverySetupCapability::Unavailable,
            (SecurityRecoveryState::Enabled, Some(true))
                if private_keys == CrossSigningPrivateKeyState::Complete && backup_connected =>
            {
                RecoverySetupCapability::ChangeKey
            }
            (_, Some(true)) => RecoverySetupCapability::Recover,
            (SecurityRecoveryState::Disabled, Some(false)) => {
                if private_keys != CrossSigningPrivateKeyState::Complete {
                    RecoverySetupCapability::VerifyDevice
                } else if backup_connected || remote_backup == RemoteBackupState::Absent {
                    RecoverySetupCapability::CreateKey
                } else if remote_backup == RemoteBackupState::Present {
                    RecoverySetupCapability::ReconnectBackup
                } else {
                    RecoverySetupCapability::Unavailable
                }
            }
            // A stale/inconsistent SDK state must settle before key creation.
            _ => RecoverySetupCapability::Unavailable,
        };

        Self {
            private_keys,
            state,
            backup: backup_state(backups.state()),
            remote_backup,
            capability,
            key_id,
        }
    }

    fn require(&self, expected: RecoverySetupCapability) -> Result<()> {
        if self.capability == expected {
            return Ok(());
        }
        Err(match self.capability {
            RecoverySetupCapability::Unavailable => VerificationError::RecoveryStateUnknown,
            RecoverySetupCapability::VerifyDevice => {
                VerificationError::RecoveryIdentitySecretsMissing
            }
            RecoverySetupCapability::ReconnectBackup => {
                VerificationError::RecoveryBackupNotConnected
            }
            RecoverySetupCapability::Recover => VerificationError::RecoveryIncomplete,
            RecoverySetupCapability::ChangeKey => VerificationError::RecoveryAlreadyEnabled,
            RecoverySetupCapability::CreateKey => VerificationError::RecoveryNotEnabled,
        }
        .into())
    }
}

impl VerificationHandle {
    /// Create the first recovery key without replacing existing Secret Storage
    /// or an inaccessible backup. Keep the SDK's connected backup when present.
    pub async fn enable_recovery(&self) -> Result<RecoveryKeyCreationResult> {
        let _guard = self.runtime.verification().lock_recovery().await?;
        let session = self.session();
        RecoverySnapshot::load(&session.client)
            .await
            .require(RecoverySetupCapability::CreateKey)?;

        let recovery_key = session
            .client
            .encryption()
            .recovery()
            .enable()
            .await
            .map_err(|_| VerificationError::RecoverySetupFailed)?;
        Ok(creation_result(&session.client, recovery_key).await)
    }

    /// Deliberately replace a recovery key, preserving the connected backup.
    pub async fn change_recovery_key(&self) -> Result<RecoveryKeyCreationResult> {
        let _guard = self.runtime.verification().lock_recovery().await?;
        let session = self.session();
        RecoverySnapshot::load(&session.client)
            .await
            .require(RecoverySetupCapability::ChangeKey)?;

        let recovery_key = session
            .client
            .encryption()
            .recovery()
            .enable()
            .await
            .map_err(|_| VerificationError::RecoveryKeyChangeFailed)?;
        Ok(creation_result(&session.client, recovery_key).await)
    }
}

async fn creation_result(client: &Client, recovery_key: String) -> RecoveryKeyCreationResult {
    RecoveryKeyCreationResult {
        recovery_key_id: validated_recovery_key_id(client, &recovery_key).await,
        recovery_key,
        user_id: client.user_id().map(ToString::to_string),
        homeserver_url: Some(client.homeserver().to_string()),
    }
}

/// Bind non-secret save acknowledgement to the exported key, even if another
/// device replaces the default during creation. SDK/Ruma own parsing and crypto.
/// Metadata failure cannot turn an already-committed creation into a lost key.
async fn validated_recovery_key_id(client: &Client, recovery_key: &str) -> Option<String> {
    let raw_default = client
        .encryption()
        .secret_storage()
        .fetch_default_key_id()
        .await
        .ok()??;
    let default = raw_default.deserialize().ok()?;
    let event_type = GlobalAccountDataEventType::SecretStorageKey(default.key_id);
    let raw_key = client
        .account()
        .fetch_account_data(event_type.clone())
        .await
        .ok()??;
    let raw_content = to_raw_value(&raw_key).ok()?;
    let content =
        SecretStorageKeyEventContent::from_parts(&event_type.to_string(), &raw_content).ok()?;
    // SDK accepts absent IV/MAC for protocol compatibility. That is insufficient
    // evidence for acknowledging that this specific generated key was saved.
    if !matches!(
        &content.algorithm,
        SecretStorageEncryptionAlgorithm::V1AesHmacSha2(properties)
            if properties.iv.is_some() && properties.mac.is_some()
    ) {
        return None;
    }
    let key = SecretStorageKey::from_account_data(recovery_key, content).ok()?;
    Some(key.key_id().to_owned())
}

#[cfg(test)]
mod tests;
