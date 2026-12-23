//! E2EE verification and cross-signing.
//!
//! Provides verification state queries, SAS emoji verification flow,
//! and cross-signing bootstrap. This mirrors the original Flutter
//! client's `MatrixSecurityTab` and `MatrixVerificationPage`.

mod error;
mod lifecycle_coordinator;
mod recovery;
mod reset_coordinator;

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use crate::error::Result;
use futures_util::{StreamExt, pin_mut};
use matrix_sdk::encryption::backups::BackupState;
use matrix_sdk::encryption::recovery::{RecoveryError, RecoveryState};
use matrix_sdk::encryption::{
    CrossSigningResetAuthType, CrossSigningStatus, LocalTrust, VerificationState,
};
use matrix_sdk::ruma::api::client::uiaa;
use matrix_sdk::ruma::events::key::verification::VerificationMethod;
use matrix_sdk::ruma::{OwnedRoomId, assign};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;

use crate::{
    client::{ClientManager, ClientRuntime, ClientSession},
    event_bus::EventBus,
};

pub use error::VerificationError;
pub(crate) use lifecycle_coordinator::{
    RetiredVerificationLifecycle, VerificationLifecycleCoordinator,
};
pub(crate) use reset_coordinator::{RetiredVerificationResets, VerificationCoordinator};
pub use tungstn_ipc_types::verification::{
    CrossSigningAuthError, CrossSigningAuthFlow, CrossSigningAuthRequired,
    CrossSigningPrivateKeyState, DeviceInfo, DeviceVerificationState, IdentityResetResult,
    IgnoredDeviceTrustOverride, RecoveryKeyCreationResult, RecoverySetupCapability,
    RemoteBackupState, RoomKeyBackupRestoreResult, SasEmoji, SecurityBackupState,
    SecurityRecoveryState, SecurityState, UnableToDecryptCryptoStoreDiagnostics,
    UnableToDecryptDiagnostics, UnableToDecryptEventCacheDiagnostics,
    UnableToDecryptKeyRequestDiagnostics, UserIdentityVerificationState, VerificationAction,
    VerificationCancellation, VerificationDirection, VerificationFlowRef, VerificationFlowState,
    VerificationSession, VerificationSessionState,
};

fn device_verification_state(state: VerificationState) -> DeviceVerificationState {
    match state {
        VerificationState::Unknown => DeviceVerificationState::Unknown,
        VerificationState::Verified => DeviceVerificationState::Verified,
        VerificationState::Unverified => DeviceVerificationState::Unverified,
    }
}

fn recovery_state(state: RecoveryState) -> SecurityRecoveryState {
    match state {
        RecoveryState::Unknown => SecurityRecoveryState::Unknown,
        RecoveryState::Enabled => SecurityRecoveryState::Enabled,
        RecoveryState::Disabled => SecurityRecoveryState::Disabled,
        RecoveryState::Incomplete => SecurityRecoveryState::Incomplete,
    }
}

fn backup_state(state: BackupState) -> SecurityBackupState {
    match state {
        BackupState::Unknown => SecurityBackupState::Unknown,
        BackupState::Creating => SecurityBackupState::Creating,
        BackupState::Enabling => SecurityBackupState::Enabling,
        BackupState::Resuming => SecurityBackupState::Resuming,
        BackupState::Enabled => SecurityBackupState::Enabled,
        BackupState::Downloading => SecurityBackupState::Downloading,
        BackupState::Disabling => SecurityBackupState::Disabling,
    }
}

fn cross_signing_private_key_state(
    status: Option<&CrossSigningStatus>,
) -> CrossSigningPrivateKeyState {
    let Some(status) = status else {
        return CrossSigningPrivateKeyState::Missing;
    };
    let available = [
        status.has_master,
        status.has_self_signing,
        status.has_user_signing,
    ]
    .into_iter()
    .filter(|available| *available)
    .count();
    match available {
        0 => CrossSigningPrivateKeyState::Missing,
        3 => CrossSigningPrivateKeyState::Complete,
        _ => CrossSigningPrivateKeyState::Partial,
    }
}

fn validate_single_delete_target(devices: &[DeviceInfo], device_id: &str) -> Result<()> {
    let Some(target) = devices.iter().find(|device| device.device_id == device_id) else {
        return Err(VerificationError::SessionNotFound {
            device_id: device_id.to_owned(),
        }
        .into());
    };

    if target.is_current {
        return Err(VerificationError::CurrentSessionRemoval.into());
    }

    Ok(())
}

/// Verification, device, and recovery operations bound to one authenticated
/// client generation.
///
/// The handle never re-resolves its client ID, so same-ID replacement cannot
/// retarget an in-flight verification or recovery operation.
#[derive(Clone)]
pub struct VerificationHandle {
    runtime: Arc<ClientRuntime>,
    data_dir: PathBuf,
    events: Arc<EventBus>,
}

impl VerificationHandle {
    fn new(runtime: Arc<ClientRuntime>, data_dir: PathBuf, events: Arc<EventBus>) -> Self {
        Self {
            runtime,
            data_dir,
            events,
        }
    }

    fn session(&self) -> Arc<ClientSession> {
        self.runtime.session()
    }

    /// Return the stable external ID shared by this runtime generation.
    pub fn client_id(&self) -> &str {
        self.runtime.client_id()
    }

    #[cfg(test)]
    pub(crate) fn owns_runtime(&self, runtime: &Arc<ClientRuntime>) -> bool {
        Arc::ptr_eq(&self.runtime, runtime)
    }
}

impl ClientManager {
    /// Resolve verification operations for one exact authenticated generation.
    ///
    /// Passing `None` preserves the existing implicit-client selection policy.
    pub fn resolve_verification(&self, client_id: Option<&str>) -> Result<VerificationHandle> {
        self.resolve_runtime(client_id).map(|runtime| {
            VerificationHandle::new(runtime, self.data_dir.clone(), self.events.clone())
        })
    }
}

fn own_user_id(session: &ClientSession) -> Result<&matrix_sdk::ruma::UserId> {
    session
        .client
        .user_id()
        .ok_or_else(|| VerificationError::NotLoggedIn.into())
}

fn serde_string<T>(value: &T) -> String
where
    T: Serialize + std::fmt::Debug,
{
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| format!("{value:?}"))
}

fn uiaa_info_to_auth_required(info: &uiaa::UiaaInfo) -> CrossSigningAuthRequired {
    let flows: Vec<CrossSigningAuthFlow> = info
        .flows
        .iter()
        .map(|flow| CrossSigningAuthFlow {
            stages: flow.stages.iter().map(serde_string).collect(),
        })
        .collect();

    let completed: Vec<String> = info.completed.iter().map(serde_string).collect();
    let mut supports_password = false;
    let mut supports_sso = false;
    let mut supports_oauth = false;
    for stage in info.flows.iter().flat_map(|flow| &flow.stages) {
        match stage {
            uiaa::AuthType::Password => supports_password = true,
            uiaa::AuthType::Sso => supports_sso = true,
            uiaa::AuthType::OAuth => supports_oauth = true,
            _ => {}
        }
    }

    CrossSigningAuthRequired {
        session: info.session.clone(),
        flows,
        completed,
        auth_error: info.auth_error.as_ref().map(|error| CrossSigningAuthError {
            kind: serde_string(&error.kind),
            message: error.message.clone(),
        }),
        supports_password,
        supports_sso,
        supports_oauth,
    }
}

fn password_uiaa_auth_data(
    session: &ClientSession,
    password: &str,
    uiaa_session: Option<String>,
) -> Result<uiaa::AuthData> {
    if password.is_empty() {
        return Err(VerificationError::PasswordRequired.into());
    }

    let user_id = own_user_id(session)?.to_string();

    Ok(password_uiaa_auth_data_for_user(
        user_id,
        password,
        uiaa_session,
    ))
}

fn password_uiaa_auth_data_for_user(
    user_id: String,
    password: &str,
    uiaa_session: Option<String>,
) -> uiaa::AuthData {
    uiaa::AuthData::Password(assign!(
        uiaa::Password::new(
            uiaa::MatrixUserIdentifier::new(user_id).into(),
            password.to_owned()
        ),
        {
            session: uiaa_session,
        }
    ))
}

fn identity_reset_auth_required_result(info: &uiaa::UiaaInfo) -> IdentityResetResult {
    IdentityResetResult::AuthRequired {
        auth: uiaa_info_to_auth_required(info),
    }
}

fn identity_reset_oauth_required_result(
    info: &matrix_sdk::encryption::OAuthCrossSigningResetInfo,
) -> IdentityResetResult {
    IdentityResetResult::OauthRequired {
        approval_url: info.approval_url.to_string(),
        session: Some(info.session.clone()),
    }
}

impl VerificationHandle {
    /// Get the encryption status of a client.
    pub async fn get_security_state(&self) -> Result<SecurityState> {
        let session = self.session();

        let encryption = session.client.encryption();
        let own_user_id = own_user_id(&session)?;

        let cross_signing_identity_exists = encryption
            .get_user_identity(own_user_id)
            .await
            .map(|identity| identity.is_some())?;
        let can_verify_with_another_device = encryption.has_devices_to_verify_against().await?;

        let recovery = recovery::RecoverySnapshot::load(&session.client).await;

        Ok(SecurityState {
            device_verification: device_verification_state(encryption.verification_state().get()),
            can_verify_with_another_device,
            cross_signing_identity_exists,
            cross_signing_private_keys: recovery.private_keys,
            recovery: recovery.state,
            backup: recovery.backup,
            remote_backup: recovery.remote_backup,
            recovery_setup: recovery.capability,
            recovery_key_id: recovery.key_id,
        })
    }

    /// Get all sessions/devices for the current account.
    pub async fn get_devices(&self) -> Result<Vec<DeviceInfo>> {
        let session = self.session();

        let response = session.client.devices().await?;
        let current_device_id = session.client.device_id().map(|d| d.to_string());
        let own_user_id = own_user_id(&session)?;

        let encryption = session.client.encryption();
        let _user_identity = encryption.get_user_identity(own_user_id).await?;

        let mut devices = Vec::new();
        for device in response.devices {
            let device_id_str = device.device_id.to_string();
            let is_current = current_device_id.as_deref() == Some(&device_id_str);

            let verification_state = if is_current {
                device_verification_state(encryption.verification_state().get())
            } else if let Some(crypto_device) = encryption
                .get_device(own_user_id, &device.device_id)
                .await?
            {
                if crypto_device.is_verified() {
                    DeviceVerificationState::Verified
                } else {
                    DeviceVerificationState::Unverified
                }
            } else {
                DeviceVerificationState::Unknown
            };

            devices.push(DeviceInfo {
                device_id: device_id_str,
                display_name: device.display_name,
                last_seen_ip: device.last_seen_ip,
                last_seen_ts: device.last_seen_ts.map(|ts| ts.get().into()),
                verification_state,
                is_current,
            });
        }

        // Sort: current device first, then by last seen
        devices.sort_by(|a, b| {
            b.is_current
                .cmp(&a.is_current)
                .then(b.last_seen_ts.cmp(&a.last_seen_ts))
        });

        Ok(devices)
    }

    /// Get the SDK-owned cross-signing trust state for a Matrix user identity.
    pub async fn get_user_identity_verification_state(
        &self,
        user_id: &str,
    ) -> Result<UserIdentityVerificationState> {
        let user_id = matrix_sdk::ruma::UserId::parse(user_id)?;
        let encryption = self.session().client.encryption();
        let identity = match encryption.get_user_identity(&user_id).await? {
            Some(identity) => Some(identity),
            None => encryption.request_user_identity(&user_id).await?,
        };

        Ok(match identity {
            None => UserIdentityVerificationState::Unknown,
            Some(identity) if identity.has_verification_violation() => {
                UserIdentityVerificationState::VerificationViolation
            }
            Some(identity) if identity.is_verified() => UserIdentityVerificationState::Verified,
            Some(_) => UserIdentityVerificationState::Unverified,
        })
    }

    /// Request SAS verification with another device.
    ///
    /// Returns the complete SDK lookup key used to track this verification.
    pub async fn request_self_verification(&self) -> Result<VerificationFlowRef> {
        self.runtime
            .verification_lifecycle()
            .ensure_can_start_outgoing()?;
        let session = self.session();

        let own_user_id = own_user_id(&session)?.to_owned();

        let encryption = session.client.encryption();
        if !encryption.has_devices_to_verify_against().await? {
            return Err(VerificationError::NoOtherDeviceToVerifyAgainst.into());
        }
        let identity = encryption
            .get_user_identity(&own_user_id)
            .await?
            .ok_or(VerificationError::OwnIdentityMissing)?;

        let request = identity
            .request_verification_with_methods(vec![VerificationMethod::SasV1])
            .await?;
        self.runtime.verification_lifecycle().track_request(
            request,
            self.client_id().to_owned(),
            self.events.clone(),
        )
    }

    /// Request SAS verification for a specific device.
    pub async fn request_device_verification(
        &self,
        device_id: &str,
    ) -> Result<VerificationFlowRef> {
        self.runtime
            .verification_lifecycle()
            .ensure_can_start_outgoing()?;
        let session = self.session();

        let own_user_id = own_user_id(&session)?;

        let encryption = session.client.encryption();
        let device = encryption
            .get_device(own_user_id, device_id.into())
            .await?
            .ok_or_else(|| VerificationError::DeviceNotFound {
                device_id: device_id.to_owned(),
            })?;

        let request = device
            .request_verification_with_methods(vec![VerificationMethod::SasV1])
            .await?;
        self.runtime.verification_lifecycle().track_request(
            request,
            self.client_id().to_owned(),
            self.events.clone(),
        )
    }

    /// Request verification with another user's SDK identity.
    pub async fn request_user_verification(&self, user_id: &str) -> Result<VerificationFlowRef> {
        self.runtime
            .verification_lifecycle()
            .ensure_can_start_outgoing()?;
        let session = self.session();
        let user_id = matrix_sdk::ruma::UserId::parse(user_id)?;
        let identity = session
            .client
            .encryption()
            .get_user_identity(&user_id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("Matrix identity is unavailable for {user_id}"))?;
        let request = identity
            .request_verification_with_methods(vec![VerificationMethod::SasV1])
            .await?;
        self.runtime.verification_lifecycle().track_request(
            request,
            self.client_id().to_owned(),
            self.events.clone(),
        )
    }

    /// Accept an incoming verification request.
    pub async fn accept_verification(&self, flow: &VerificationFlowRef) -> Result<()> {
        self.runtime.verification_lifecycle().accept(flow).await
    }

    /// Confirm SAS emoji match.
    pub async fn confirm_sas_verification(&self, flow: &VerificationFlowRef) -> Result<()> {
        self.runtime.verification_lifecycle().confirm(flow).await
    }

    /// Report that the SAS emoji did not match.
    pub async fn mismatch_sas_verification(&self, flow: &VerificationFlowRef) -> Result<()> {
        self.runtime.verification_lifecycle().mismatch(flow).await
    }

    /// Cancel a verification flow.
    pub async fn cancel_verification(&self, flow: &VerificationFlowRef) -> Result<()> {
        self.runtime.verification_lifecycle().cancel(flow).await
    }

    /// Get the SAS emojis for the current verification flow.
    pub fn get_sas_emojis(&self, flow: &VerificationFlowRef) -> Result<Vec<SasEmoji>> {
        self.runtime.verification_lifecycle().emojis(flow)
    }

    /// Snapshot the authoritative SDK lifecycle projection for renderer replay.
    pub fn verification_sessions(&self) -> Vec<VerificationSession> {
        self.runtime.verification_lifecycle().snapshot()
    }

    /// Read completion and cancellation directly from the SDK verification flow.
    pub fn get_verification_flow_state(
        &self,
        flow: &VerificationFlowRef,
    ) -> Result<VerificationFlowState> {
        Ok(self.runtime.verification_lifecycle().flow_state(flow))
    }

    /// Reset a persistent SDK-local ignored-device trust override.
    pub async fn reset_ignored_device_trust(&self, user_id: &str, device_id: &str) -> Result<()> {
        let session = self.session();
        let user_id = matrix_sdk::ruma::UserId::parse(user_id)?;
        let device = session
            .client
            .encryption()
            .get_device(&user_id, device_id.into())
            .await?
            .ok_or_else(|| VerificationError::DeviceNotFound {
                device_id: device_id.to_owned(),
            })?;
        device.set_local_trust(LocalTrust::Unset).await?;
        Ok(())
    }

    /// List persistent SDK-local ignored-device trust overrides for one Matrix user.
    pub async fn get_ignored_device_trust_overrides(
        &self,
        user_id: &str,
    ) -> Result<Vec<IgnoredDeviceTrustOverride>> {
        let session = self.session();
        let user_id = matrix_sdk::ruma::UserId::parse(user_id)?;
        let devices = session
            .client
            .encryption()
            .get_user_devices(&user_id)
            .await?;
        let mut overrides = devices
            .devices()
            .filter(|device| device.local_trust_state() == LocalTrust::Ignored)
            .map(|device| IgnoredDeviceTrustOverride {
                user_id: user_id.to_string(),
                device_id: device.device_id().to_string(),
                display_name: device.display_name().map(ToOwned::to_owned),
            })
            .collect::<Vec<_>>();
        overrides.sort_by(|a, b| a.device_id.cmp(&b.device_id));
        Ok(overrides)
    }

    /// Delete a device session (may require UIA password auth).
    pub async fn delete_device(&self, device_id: &str, password: Option<&str>) -> Result<()> {
        let session = self.session();
        let known_devices = self.get_devices().await?;
        validate_single_delete_target(&known_devices, device_id)?;

        let device_id: matrix_sdk::ruma::OwnedDeviceId = device_id.into();
        let devices = [device_id.clone()];

        match session.client.delete_devices(&devices, None).await {
            Ok(_) => {}
            Err(error) => {
                if let Some(info) = error.as_uiaa_response() {
                    let password =
                        password.ok_or(VerificationError::SessionRemovalPasswordRequired)?;
                    let auth_data =
                        password_uiaa_auth_data(&session, password, info.session.clone())?;

                    session
                        .client
                        .delete_devices(&[device_id], Some(auth_data))
                        .await?;
                } else {
                    return Err(error.into());
                }
            }
        }

        Ok(())
    }

    /// Remove all sessions except the current one.
    ///
    /// Returns the number of sessions removed.
    pub async fn cleanup_all_other_sessions(&self, password: &str) -> Result<u32> {
        let session = self.session();

        let other_devices: Vec<matrix_sdk::ruma::OwnedDeviceId> = self
            .get_devices()
            .await?
            .into_iter()
            .filter(|device| !device.is_current)
            .map(|device| device.device_id.into())
            .collect();

        if other_devices.is_empty() {
            return Ok(0);
        }

        let removed_count = other_devices.len() as u32;
        match session.client.delete_devices(&other_devices, None).await {
            Ok(_) => {}
            Err(error) => {
                if let Some(info) = error.as_uiaa_response() {
                    let auth_data =
                        password_uiaa_auth_data(&session, password, info.session.clone())?;

                    session
                        .client
                        .delete_devices(&other_devices, Some(auth_data))
                        .await?;
                } else {
                    return Err(error.into());
                }
            }
        }

        Ok(removed_count)
    }

    /// Reset an unusable encrypted identity.
    ///
    /// The Matrix SDK disables recovery and deletes the active room-key backup
    /// as part of this operation. Creating a new recovery key is deliberately
    /// not a side effect of identity reset.
    pub async fn reset_identity(&self) -> Result<IdentityResetResult> {
        let _guard = self.runtime.verification().lock_recovery().await?;
        let session = self.session();

        self.runtime.verification().take_identity();

        match session
            .client
            .encryption()
            .recovery()
            .reset_identity()
            .await
        {
            Ok(Some(handle)) => {
                let result = match handle.auth_type() {
                    CrossSigningResetAuthType::Uiaa(info) => {
                        identity_reset_auth_required_result(info.auth_info())
                    }
                    CrossSigningResetAuthType::OAuth(info) => {
                        identity_reset_oauth_required_result(info)
                    }
                };
                self.runtime.verification().store_identity(Arc::new(handle));
                Ok(result)
            }
            Ok(None) => Ok(IdentityResetResult::Complete),
            // `Recovery::reset_identity()` owns the interactive-auth
            // handshake and returns a continuation handle when UIAA or OAuth
            // is required. Never synthesize an auth-required result from a
            // bare SDK error: there would be no SDK handle to continue.
            Err(RecoveryError::Sdk(error)) => Err(error.into()),
            Err(error) => {
                Err(anyhow::anyhow!("Failed to reset encrypted identity: {error}").into())
            }
        }
    }

    /// Continue encrypted identity reset after password UIA.
    pub async fn continue_reset_identity_with_password(
        &self,
        password: &str,
        uiaa_session: Option<String>,
    ) -> Result<IdentityResetResult> {
        let _guard = self.runtime.verification().lock_recovery().await?;
        let session = self.session();
        let handle = self
            .runtime
            .verification()
            .identity()
            .ok_or(VerificationError::IdentityResetMissing)?;
        let auth_data = password_uiaa_auth_data(&session, password, uiaa_session)?;

        match handle.reset(auth_data).await {
            Ok(()) => {
                self.runtime.verification().take_identity_if(&handle);
                Ok(IdentityResetResult::Complete)
            }
            Err(RecoveryError::Sdk(error)) => {
                if let Some(info) = error.as_uiaa_response() {
                    Ok(identity_reset_auth_required_result(info))
                } else {
                    Err(error.into())
                }
            }
            Err(error) => {
                Err(anyhow::anyhow!("Failed to continue encrypted identity reset: {error}").into())
            }
        }
    }

    /// Continue encrypted identity reset after OAuth approval.
    pub async fn continue_reset_identity_oauth(&self) -> Result<IdentityResetResult> {
        let _guard = self.runtime.verification().lock_recovery().await?;
        let handle = self
            .runtime
            .verification()
            .identity()
            .ok_or(VerificationError::IdentityResetMissing)?;

        let auth_data = match handle.auth_type() {
            CrossSigningResetAuthType::OAuth(info) => info.as_auth_data(),
            CrossSigningResetAuthType::Uiaa(_) => {
                return Err(VerificationError::IdentityResetRequiresUiaa.into());
            }
        };

        match handle.reset(auth_data).await {
            Ok(()) => {
                self.runtime.verification().take_identity_if(&handle);
                Ok(IdentityResetResult::Complete)
            }
            Err(RecoveryError::Sdk(error)) => Err(error.into()),
            Err(error) => {
                Err(anyhow::anyhow!("Failed to continue encrypted identity reset: {error}").into())
            }
        }
    }

    /// Cancel an abandoned encrypted identity reset flow.
    pub async fn cancel_reset_identity(&self) -> Result<()> {
        if let Some(handle) = self.runtime.verification().take_identity() {
            handle.cancel().await;
        }

        Ok(())
    }

    /// Restore encryption keys from a recovery key and repair inconsistent backup state.
    ///
    /// This opens the server-side secret store (4S / SSSS) with the recovery key,
    /// imports all secrets (cross-signing keys + backup key), and re-enables
    /// the local key backup.
    pub async fn recover_with_recovery_key(&self, recovery_key: &str) -> Result<()> {
        let _guard = self.runtime.verification().lock_recovery().await?;
        let session = self.session();

        session
            .client
            .encryption()
            .recovery()
            .recover_and_fix_backup(recovery_key)
            .await
            .map_err(recovery::recovery_failure)?;

        Ok(())
    }

    /// Download all server-side backup room keys for a single room.
    ///
    /// This mirrors Element's manual restore-from-backup path, but scopes the
    /// restore to one room to avoid the Matrix backup API's unpaginated
    /// full-account download.
    pub async fn restore_room_keys_from_backup(
        &self,
        room_id: &str,
    ) -> Result<RoomKeyBackupRestoreResult> {
        let session = self.session();
        let room_id: OwnedRoomId = room_id.parse()?;
        let backups = session.client.encryption().backups();
        let backup_enabled = backups.are_enabled().await;
        let backup_exists_on_server = backups.fetch_exists_on_server().await?;
        let room_keys_stream = backups.room_keys_for_room_stream(&room_id);
        pin_mut!(room_keys_stream);

        backups.download_room_keys_for_room(&room_id).await?;

        let sessions_imported =
            match tokio::time::timeout(Duration::from_millis(500), room_keys_stream.next()).await {
                Ok(Some(Ok(room_keys))) => room_keys.values().map(|sessions| sessions.len()).sum(),
                Ok(Some(Err(e))) => {
                    return Err(
                        anyhow::anyhow!("Failed to observe room key restore result: {e}").into(),
                    );
                }
                Ok(None) | Err(_) => 0,
            };

        Ok(RoomKeyBackupRestoreResult {
            room_id: room_id.to_string(),
            backup_enabled,
            backup_exists_on_server,
            sessions_imported,
        })
    }

    /// Diagnose a single unable-to-decrypt event using read-only SDK store metadata.
    pub async fn diagnose_unable_to_decrypt(
        &self,
        room_id: &str,
        event_id: &str,
    ) -> Result<UnableToDecryptDiagnostics> {
        let session = self.session();
        let client_id = session.id.clone();
        let room_id: OwnedRoomId = room_id.parse()?;
        let store_dir =
            crate::auth::session_store_path(&self.data_dir, &client_id, session.store_id.as_ref())?;
        let own_user_id = session.client.user_id().map(ToString::to_string);
        let event_cache_path = store_dir.join("matrix-sdk-event-cache.sqlite3");
        let crypto_store_path = store_dir.join("matrix-sdk-crypto.sqlite3");
        let event_cache_path_exists = event_cache_path.exists();
        let crypto_store_path_exists = crypto_store_path.exists();

        let event_cache = match open_readonly_sqlite(&event_cache_path)? {
            Some(conn) => load_utd_event_cache_diagnostics(&conn, room_id.as_str(), event_id)?,
            None => None,
        };

        let crypto_store = match open_readonly_sqlite(&crypto_store_path)? {
            Some(conn) => {
                load_utd_crypto_store_diagnostics(&conn, room_id.as_str(), event_cache.as_ref())?
            }
            None => UnableToDecryptCryptoStoreDiagnostics::default(),
        };

        let backups = session.client.encryption().backups();
        let backup_enabled = backups.are_enabled().await;
        let (backup_exists_on_server, backup_error) = match backups.fetch_exists_on_server().await {
            Ok(exists) => (Some(exists), None),
            Err(error) => (None, Some(summarize_backup_check_error(&error))),
        };

        let recovery_state = recovery_state(session.client.encryption().recovery().state());
        let diagnosis =
            diagnose_utd_state(event_cache.as_ref(), &crypto_store, own_user_id.as_deref());
        let recommended_next_step = recommend_utd_next_step(event_cache.as_ref(), &crypto_store);

        Ok(UnableToDecryptDiagnostics {
            client_id,
            own_user_id,
            room_id: room_id.to_string(),
            event_id: event_id.to_owned(),
            recovery_state,
            backup_enabled,
            backup_exists_on_server,
            backup_error,
            event_cache_path_exists,
            crypto_store_path_exists,
            event_cache,
            crypto_store,
            diagnosis,
            recommended_next_step,
        })
    }
}

fn open_readonly_sqlite(path: &Path) -> Result<Option<Connection>> {
    if !path.exists() {
        return Ok(None);
    }

    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    Ok(Some(conn))
}

fn load_utd_event_cache_diagnostics(
    conn: &Connection,
    room_id: &str,
    event_id: &str,
) -> Result<Option<UnableToDecryptEventCacheDiagnostics>> {
    let row = conn
        .query_row(
            "SELECT CAST(event_type AS TEXT), CAST(session_id AS TEXT), CAST(content AS TEXT) \
             FROM events \
             WHERE CAST(room_id AS TEXT) = ?1 AND CAST(event_id AS TEXT) = ?2",
            params![room_id, event_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;

    let Some((event_type, session_id, content)) = row else {
        return Ok(None);
    };

    let value: Value = serde_json::from_str(&content)?;

    Ok(Some(UnableToDecryptEventCacheDiagnostics {
        event_type,
        session_id,
        sender: json_string(&value, "/kind/UnableToDecrypt/event/sender"),
        sender_device_id: json_string(&value, "/kind/UnableToDecrypt/event/content/device_id"),
        sender_key: json_string(&value, "/kind/UnableToDecrypt/event/content/sender_key"),
        timestamp: json_u64(&value, "/timestamp")
            .or_else(|| json_u64(&value, "/kind/UnableToDecrypt/event/origin_server_ts")),
        membership: json_string(&value, "/kind/UnableToDecrypt/event/unsigned/membership"),
        utd_reason: utd_reason(&value),
        withheld_code: json_string(
            &value,
            "/kind/UnableToDecrypt/utd_info/reason/MissingMegolmSession/withheld_code",
        ),
    }))
}

fn load_utd_crypto_store_diagnostics(
    conn: &Connection,
    room_id: &str,
    event_cache: Option<&UnableToDecryptEventCacheDiagnostics>,
) -> Result<UnableToDecryptCryptoStoreDiagnostics> {
    let session_id = event_cache.and_then(|event| event.session_id.as_deref());
    let sender = event_cache.and_then(|event| event.sender.as_deref());
    let sender_device_id = event_cache.and_then(|event| event.sender_device_id.as_deref());
    let sender_key = event_cache.and_then(|event| event.sender_key.as_deref());

    let inbound_group_session_exists = session_id
        .map(|session_id| {
            count_query(
                conn,
                "SELECT COUNT(*) FROM inbound_group_session WHERE CAST(session_id AS TEXT) = ?1",
                params![session_id],
            )
        })
        .transpose()?
        .unwrap_or(0)
        > 0;

    let room_inbound_group_session_count = count_query(
        conn,
        "SELECT COUNT(*) FROM inbound_group_session WHERE CAST(room_id AS TEXT) = ?1",
        params![room_id],
    )?;

    let direct_withheld_info_exists = session_id
        .map(|session_id| {
            count_query(
                conn,
                "SELECT COUNT(*) FROM direct_withheld_info WHERE CAST(session_id AS TEXT) = ?1",
                params![session_id],
            )
        })
        .transpose()?
        .unwrap_or(0)
        > 0;

    let received_room_key_bundle_count = count_query(
        conn,
        "SELECT COUNT(*) FROM received_room_key_bundle WHERE CAST(room_id AS TEXT) = ?1",
        params![room_id],
    )?;

    let received_room_key_bundle_from_sender = sender
        .map(|sender| {
            count_query(
                conn,
                "SELECT COUNT(*) FROM received_room_key_bundle \
                 WHERE CAST(room_id AS TEXT) = ?1 AND CAST(sender_user_id AS TEXT) = ?2",
                params![room_id, sender],
            )
        })
        .transpose()?
        .unwrap_or(0)
        > 0;

    let room_key_backup_marked_fully_downloaded = count_query(
        conn,
        "SELECT COUNT(*) FROM room_key_backups_fully_downloaded WHERE CAST(room_id AS TEXT) = ?1",
        params![room_id],
    )? > 0;

    let total_key_request_count = count_query(conn, "SELECT COUNT(*) FROM key_requests", [])?;

    let matching_key_requests = session_id
        .map(|session_id| load_matching_key_requests(conn, room_id, session_id))
        .transpose()?
        .unwrap_or_default();

    let (sender_device_known, sender_device_trust_state) = match (sender, sender_device_id) {
        (Some(sender), Some(device_id)) => load_sender_device_state(conn, sender, device_id)?,
        _ => (false, None),
    };

    let sender_olm_session_count = sender_key
        .map(|sender_key| {
            count_query(
                conn,
                "SELECT COUNT(*) FROM session WHERE CAST(sender_key AS TEXT) = ?1",
                params![sender_key],
            )
        })
        .transpose()?
        .unwrap_or(0);

    Ok(UnableToDecryptCryptoStoreDiagnostics {
        inbound_group_session_exists,
        room_inbound_group_session_count,
        direct_withheld_info_exists,
        received_room_key_bundle_count,
        received_room_key_bundle_from_sender,
        room_key_backup_marked_fully_downloaded,
        sender_device_known,
        sender_device_trust_state,
        sender_olm_session_count,
        total_key_request_count,
        matching_key_requests,
    })
}

const MAX_MATCHING_KEY_REQUESTS: usize = 50;

fn summarize_backup_check_error(error: &matrix_sdk::Error) -> String {
    if matches!(
        error.client_api_error_kind(),
        Some(matrix_sdk::ruma::api::error::ErrorKind::LimitExceeded(_))
    ) {
        return "Backup status check failed (rate limited)".to_owned();
    }
    if let Some(api_error) = error.as_client_api_error() {
        let status = api_error.status_code.as_u16();
        if status == 429 {
            return "Backup status check failed (rate limited)".to_owned();
        }
        return format!("Backup status check failed (HTTP {status})");
    }
    if let matrix_sdk::Error::Http(http_error) = error {
        return match http_error.as_ref() {
            matrix_sdk::HttpError::Reqwest(_) => {
                "Backup status check failed (network error)".to_owned()
            }
            matrix_sdk::HttpError::Api(_) => "Backup status check failed (server error)".to_owned(),
            matrix_sdk::HttpError::RefreshToken(_) => {
                "Backup status check failed (authentication error)".to_owned()
            }
            _ => "Backup status check failed".to_owned(),
        };
    }
    if matches!(error, matrix_sdk::Error::AuthenticationRequired) {
        return "Backup status check failed (authentication error)".to_owned();
    }
    "Backup status check failed".to_owned()
}

fn load_matching_key_requests(
    conn: &Connection,
    room_id: &str,
    session_id: &str,
) -> Result<Vec<UnableToDecryptKeyRequestDiagnostics>> {
    if session_id.is_empty() || room_id.is_empty() {
        return Ok(Vec::new());
    }

    let mut stmt = conn.prepare(
        "SELECT CAST(request_id AS TEXT), sent_out, data \
         FROM key_requests \
         WHERE INSTR(CAST(data AS BLOB), CAST(?1 AS BLOB)) > 0 \
           AND INSTR(CAST(data AS BLOB), CAST(?2 AS BLOB)) > 0 \
         ORDER BY CAST(request_id AS TEXT)",
    )?;
    let mut rows = stmt.query(params![session_id, room_id])?;
    let mut matches = Vec::new();
    while let Some(row) = rows.next()? {
        let request_id = row.get::<_, String>(0)?;
        let sent_out = row.get::<_, i64>(1)? != 0;
        let data = row.get::<_, Vec<u8>>(2)?;
        if msgpack_string_value(&data, b"session_id").as_deref() != Some(session_id)
            || msgpack_string_value(&data, b"room_id").as_deref() != Some(room_id)
        {
            continue;
        }
        let request_recipient = msgpack_string_value(&data, b"request_recipient");
        matches.push(UnableToDecryptKeyRequestDiagnostics {
            request_id,
            sent_out,
            request_recipient,
        });
        if matches.len() >= MAX_MATCHING_KEY_REQUESTS {
            break;
        }
    }

    Ok(matches)
}

fn load_sender_device_state(
    conn: &Connection,
    sender: &str,
    device_id: &str,
) -> Result<(bool, Option<String>)> {
    let data = conn
        .query_row(
            "SELECT data FROM device WHERE CAST(user_id AS TEXT) = ?1 AND CAST(device_id AS TEXT) = ?2",
            params![sender, device_id],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()?;

    Ok(match data {
        Some(data) => (true, msgpack_string_value(&data, b"trust_state")),
        None => (false, None),
    })
}

fn count_query<P: rusqlite::Params>(conn: &Connection, sql: &str, params: P) -> Result<usize> {
    let count: i64 = conn.query_row(sql, params, |row| row.get(0))?;
    Ok(count.max(0) as usize)
}

fn json_string(value: &Value, pointer: &str) -> Option<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

fn json_u64(value: &Value, pointer: &str) -> Option<u64> {
    value.pointer(pointer).and_then(Value::as_u64)
}

fn utd_reason(value: &Value) -> Option<String> {
    let reason = value.pointer("/kind/UnableToDecrypt/utd_info/reason")?;
    if let Some(reason) = reason.as_str() {
        return Some(reason.to_owned());
    }

    reason
        .as_object()
        .and_then(|object| object.keys().next().cloned())
}

fn diagnose_utd_state(
    event_cache: Option<&UnableToDecryptEventCacheDiagnostics>,
    crypto_store: &UnableToDecryptCryptoStoreDiagnostics,
    own_user_id: Option<&str>,
) -> String {
    let Some(event_cache) = event_cache else {
        return "Event is not present in the local SDK event cache.".to_string();
    };

    if crypto_store.inbound_group_session_exists {
        return "The Megolm session is present locally; this is likely a timeline refresh or redecryption propagation issue.".to_string();
    }

    if event_cache.withheld_code.is_some() || crypto_store.direct_withheld_info_exists {
        return "The event has withheld-key metadata; the sender or server explicitly did not provide the room key.".to_string();
    }

    if crypto_store
        .matching_key_requests
        .iter()
        .any(|request| request.request_recipient.as_deref() == own_user_id)
    {
        return "The Megolm session is missing. The SDK has requested the key from this account's own devices, but no matching inbound session has arrived.".to_string();
    }

    if !crypto_store.matching_key_requests.is_empty() {
        return "The Megolm session is missing and at least one matching key request exists, but no matching inbound session has arrived.".to_string();
    }

    "The Megolm session is missing and no matching key request is stored locally.".to_string()
}

fn recommend_utd_next_step(
    event_cache: Option<&UnableToDecryptEventCacheDiagnostics>,
    crypto_store: &UnableToDecryptCryptoStoreDiagnostics,
) -> String {
    if event_cache.is_none() {
        return "Fetch or paginate the event again, then rerun diagnostics.".to_string();
    }

    if crypto_store.inbound_group_session_exists {
        return "Trigger timeline redecryption or reopen the room timeline; the key is already present.".to_string();
    }

    if crypto_store.direct_withheld_info_exists {
        return "Surface the withheld reason to the user; retrying is unlikely to help unless sender/device trust changes.".to_string();
    }

    if crypto_store.matching_key_requests.is_empty() {
        return "Trigger an SDK decrypt attempt for the event so automatic backup/key-request handling can run.".to_string();
    }

    if crypto_store.received_room_key_bundle_from_sender {
        return "Attempt room-key bundle import/redecryption for this room; a sender bundle is present.".to_string();
    }

    "Keep waiting for own-device/backup recovery, or compare with Element to confirm whether sender-device key gossip is needed here.".to_string()
}

fn msgpack_string_value(data: &[u8], key: &[u8]) -> Option<String> {
    let offset = find_bytes(data, key)? + key.len();
    parse_msgpack_string(data, offset).map(|(value, _)| value)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }

    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn parse_msgpack_string(data: &[u8], offset: usize) -> Option<(String, usize)> {
    let marker = *data.get(offset)?;
    let (start, len) = match marker {
        0xa0..=0xbf => (offset + 1, (marker & 0x1f) as usize),
        0xd9 => (offset + 2, *data.get(offset + 1)? as usize),
        0xda => {
            let len = u16::from_be_bytes([*data.get(offset + 1)?, *data.get(offset + 2)?]);
            (offset + 3, len as usize)
        }
        0xdb => {
            let len = u32::from_be_bytes([
                *data.get(offset + 1)?,
                *data.get(offset + 2)?,
                *data.get(offset + 3)?,
                *data.get(offset + 4)?,
            ]);
            (offset + 5, len as usize)
        }
        _ => return None,
    };
    let end = start.checked_add(len)?;
    let bytes = data.get(start..end)?;
    String::from_utf8(bytes.to_vec())
        .ok()
        .map(|value| (value, end))
}

#[cfg(test)]
mod tests {
    use super::{
        DeviceInfo, DeviceVerificationState, IdentityResetResult, MAX_MATCHING_KEY_REQUESTS,
        VerificationError, find_bytes, identity_reset_auth_required_result,
        load_matching_key_requests, msgpack_string_value, parse_msgpack_string,
        password_uiaa_auth_data_for_user, summarize_backup_check_error, uiaa_info_to_auth_required,
        validate_single_delete_target,
    };
    use crate::error::CoreError;
    use matrix_sdk::ruma::api::client::uiaa::{
        AuthData, AuthFlow, AuthType, UiaaInfo, UserIdentifier,
    };

    fn device(device_id: &str, is_current: bool) -> DeviceInfo {
        DeviceInfo {
            device_id: device_id.to_owned(),
            display_name: None,
            last_seen_ip: None,
            last_seen_ts: None,
            verification_state: DeviceVerificationState::Unverified,
            is_current,
        }
    }

    #[test]
    fn single_delete_target_must_be_known_and_non_current() {
        let devices = [device("CURRENT", true), device("OTHER", false)];

        assert!(validate_single_delete_target(&devices, "OTHER").is_ok());

        let current_error = validate_single_delete_target(&devices, "CURRENT")
            .expect_err("current session must not be removable by single-delete path");
        assert!(matches!(
            &current_error,
            CoreError::Verification(VerificationError::CurrentSessionRemoval)
        ));
        assert_eq!(
            current_error.to_string(),
            "Refusing to remove the current session"
        );

        let missing_error = validate_single_delete_target(&devices, "MISSING")
            .expect_err("unknown session must not be removable");
        assert!(matches!(
            &missing_error,
            CoreError::Verification(VerificationError::SessionNotFound { device_id })
                if device_id == "MISSING"
        ));
        assert_eq!(missing_error.to_string(), "Session not found: MISSING");
    }

    #[test]
    fn cross_signing_password_auth_uses_full_user_id() {
        let auth = password_uiaa_auth_data_for_user(
            "@alice:example.org".to_owned(),
            "current-password",
            Some("uiaa-session".to_owned()),
        );

        let AuthData::Password(password) = auth else {
            panic!("expected password auth data");
        };
        let UserIdentifier::Matrix(identifier) = password.identifier else {
            panic!("expected matrix user identifier");
        };

        assert_eq!(identifier.user, "@alice:example.org");
        assert_eq!(password.session.as_deref(), Some("uiaa-session"));
    }

    #[test]
    fn uiaa_summary_preserves_supported_cross_signing_auth_stages() {
        let info = UiaaInfo::new(vec![
            AuthFlow::new(vec![AuthType::Password]),
            AuthFlow::new(vec![AuthType::OAuth]),
        ]);

        let summary = uiaa_info_to_auth_required(&info);

        assert!(summary.supports_password);
        assert!(summary.supports_oauth);
        assert!(!summary.supports_sso);
        assert_eq!(summary.flows[0].stages, ["m.login.password"]);
        assert_eq!(summary.flows[1].stages, ["m.oauth"]);
    }

    #[test]
    fn reset_identity_auth_required_result_maps_uiaa_password_stage() {
        let mut info = UiaaInfo::new(vec![AuthFlow::new(vec![AuthType::Password])]);
        info.session = Some("reset-session".to_owned());

        let IdentityResetResult::AuthRequired { auth } = identity_reset_auth_required_result(&info)
        else {
            panic!("expected auth required result");
        };

        assert_eq!(auth.session.as_deref(), Some("reset-session"));
        assert!(auth.supports_password);
        assert_eq!(auth.flows[0].stages, ["m.login.password"]);
    }

    #[test]
    fn finds_embedded_msgpack_string_value() {
        let mut data = Vec::new();
        push_msgpack_str(&mut data, "request_recipient");
        push_msgpack_str(&mut data, "@bob:example.org");
        push_msgpack_str(&mut data, "request_id");
        push_msgpack_str(&mut data, "abc123");

        assert_eq!(
            msgpack_string_value(&data, b"request_recipient").as_deref(),
            Some("@bob:example.org"),
        );
        assert_eq!(
            msgpack_string_value(&data, b"request_id").as_deref(),
            Some("abc123"),
        );
        assert_eq!(msgpack_string_value(&data, b"missing"), None);
    }

    #[test]
    fn parses_msgpack_str8_values() {
        let mut data = vec![0xd9, 0x06];
        data.extend_from_slice(b"abc123");

        assert_eq!(
            parse_msgpack_string(&data, 0),
            Some(("abc123".to_string(), 8))
        );
        assert_eq!(find_bytes(&data, b"abc"), Some(2));
    }

    fn push_msgpack_str(target: &mut Vec<u8>, value: &str) {
        let bytes = value.as_bytes();
        if bytes.len() <= 31 {
            target.push(0xa0 | bytes.len() as u8);
        } else {
            target.push(0xd9);
            target.push(bytes.len() as u8);
        }
        target.extend_from_slice(bytes);
    }

    fn encode_key_request_blob(room_id: &str, session_id: &str, recipient: &str) -> Vec<u8> {
        let mut data = vec![0x83];
        push_msgpack_str(&mut data, "request_recipient");
        push_msgpack_str(&mut data, recipient);
        push_msgpack_str(&mut data, "room_id");
        push_msgpack_str(&mut data, room_id);
        push_msgpack_str(&mut data, "session_id");
        push_msgpack_str(&mut data, session_id);
        data
    }

    #[test]
    fn load_matching_key_requests_ignores_like_wildcards_checks_exact_room_and_session_and_caps_results()
     {
        let conn = rusqlite::Connection::open_in_memory().expect("open in-memory sqlite");
        conn.execute(
            "CREATE TABLE key_requests (request_id BLOB PRIMARY KEY, sent_out BOOLEAN, data BLOB)",
            [],
        )
        .expect("create key_requests");

        let room_a = "!room-a:example.org";
        let room_b = "!room-b:example.org";
        conn.execute(
            "INSERT INTO key_requests (request_id, sent_out, data) VALUES (?1, ?2, ?3)",
            rusqlite::params![
                "req-a",
                1_i64,
                encode_key_request_blob(room_a, "sess-alpha", "@alice:example.org"),
            ],
        )
        .expect("insert room-a request");
        conn.execute(
            "INSERT INTO key_requests (request_id, sent_out, data) VALUES (?1, ?2, ?3)",
            rusqlite::params![
                "req-b",
                0_i64,
                encode_key_request_blob(room_b, "sess-alpha", "@bob:example.org"),
            ],
        )
        .expect("insert room-b request");
        conn.execute(
            "INSERT INTO key_requests (request_id, sent_out, data) VALUES (?1, ?2, ?3)",
            rusqlite::params![
                "req-sub",
                1_i64,
                encode_key_request_blob(room_a, "sess-alpha-extended", "@carol:example.org"),
            ],
        )
        .expect("insert substring-only request");

        for wildcard in ["", "%", "_", "sess-%", "sess-alph_"] {
            let result = load_matching_key_requests(&conn, room_a, wildcard)
                .expect("wildcard query succeeds");
            assert!(
                result.is_empty(),
                "wildcard or partial {wildcard:?} must not match any rows"
            );
        }

        let exact =
            load_matching_key_requests(&conn, room_a, "sess-alpha").expect("exact match succeeds");
        assert_eq!(exact.len(), 1);
        assert_eq!(exact[0].request_id, "req-a");
        assert!(exact[0].sent_out);
        assert_eq!(
            exact[0].request_recipient.as_deref(),
            Some("@alice:example.org")
        );

        // Verify hard cap at MAX_MATCHING_KEY_REQUESTS (50).
        for idx in 0..(MAX_MATCHING_KEY_REQUESTS + 10) {
            conn.execute(
                "INSERT INTO key_requests (request_id, sent_out, data) VALUES (?1, ?2, ?3)",
                rusqlite::params![
                    format!("req-cap-{idx:03}"),
                    1_i64,
                    encode_key_request_blob(room_a, "sess-many", "@alice:example.org"),
                ],
            )
            .expect("insert capped row");
        }
        let capped =
            load_matching_key_requests(&conn, room_a, "sess-many").expect("capped query succeeds");
        assert_eq!(capped.len(), MAX_MATCHING_KEY_REQUESTS);
    }

    #[test]
    fn summarize_backup_check_error_strips_urls_and_internal_details() {
        let auth_err = summarize_backup_check_error(&matrix_sdk::Error::AuthenticationRequired);
        assert_eq!(
            auth_err,
            "Backup status check failed (authentication error)"
        );

        let unknown = matrix_sdk::Error::UnknownError(Box::new(std::io::Error::other(
            "https://secret-hs.internal/_matrix/client/v3/room_keys/version?token=syt_secret",
        )));
        let summary = summarize_backup_check_error(&unknown);
        assert_eq!(summary, "Backup status check failed");
        assert!(!summary.contains("secret-hs.internal"));
        assert!(!summary.contains("syt_secret"));
    }
}
