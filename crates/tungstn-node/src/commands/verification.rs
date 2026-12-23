//! Verification and encryption commands.

pub(crate) mod routing;

use tungstn_core::verification::VerificationHandle;
use tungstn_ipc_types::verification::{
    DeviceInfo, IdentityResetResult, IgnoredDeviceTrustOverride, RecoveryKeyCreationResult,
    RoomKeyBackupRestoreResult, SasEmoji, SecurityState, UnableToDecryptDiagnostics,
    UserIdentityVerificationState, VerificationFlowRef, VerificationFlowState, VerificationSession,
};
use zeroize::Zeroize;

use super::error_projection::sanitize_err;
use crate::error::{Result, project_core_error};
use crate::state::AppState;

fn verification_handle(
    state: &AppState,
    client_id: &str,
) -> std::result::Result<VerificationHandle, tungstn_core::error::CoreError> {
    state.app.clients().resolve_verification(Some(client_id))
}

async fn get_security_state(state: &AppState, client_id: String) -> Result<SecurityState> {
    async {
        verification_handle(state, &client_id)?
            .get_security_state()
            .await
    }
    .await
    .map_err(sanitize_err("Failed to get security state"))
}

async fn get_devices(state: &AppState, client_id: String) -> Result<Vec<DeviceInfo>> {
    async { verification_handle(state, &client_id)?.get_devices().await }
        .await
        .map_err(sanitize_err("Failed to get devices"))
}

async fn get_user_identity_verification_state(
    state: &AppState,
    client_id: String,
    user_id: String,
) -> Result<UserIdentityVerificationState> {
    async {
        verification_handle(state, &client_id)?
            .get_user_identity_verification_state(&user_id)
            .await
    }
    .await
    .map_err(sanitize_err(
        "Failed to get user identity verification state",
    ))
}

async fn get_ignored_device_trust_overrides(
    state: &AppState,
    client_id: String,
    user_id: String,
) -> Result<Vec<IgnoredDeviceTrustOverride>> {
    async {
        verification_handle(state, &client_id)?
            .get_ignored_device_trust_overrides(&user_id)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to get ignored device trust overrides"))
}

async fn request_self_verification(
    state: &AppState,
    client_id: String,
) -> Result<VerificationFlowRef> {
    async {
        verification_handle(state, &client_id)?
            .request_self_verification()
            .await
    }
    .await
    .map_err(sanitize_err("Failed to request verification"))
}

async fn request_device_verification(
    state: &AppState,
    client_id: String,
    device_id: String,
) -> Result<VerificationFlowRef> {
    async {
        verification_handle(state, &client_id)?
            .request_device_verification(&device_id)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to request device verification"))
}

async fn request_user_verification(
    state: &AppState,
    client_id: String,
    user_id: String,
) -> Result<VerificationFlowRef> {
    async {
        verification_handle(state, &client_id)?
            .request_user_verification(&user_id)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to request user verification"))
}

async fn accept_verification(
    state: &AppState,
    client_id: String,
    flow: VerificationFlowRef,
) -> Result<()> {
    async {
        verification_handle(state, &client_id)?
            .accept_verification(&flow)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to accept verification"))
}

async fn confirm_sas_verification(
    state: &AppState,
    client_id: String,
    flow: VerificationFlowRef,
) -> Result<()> {
    async {
        verification_handle(state, &client_id)?
            .confirm_sas_verification(&flow)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to confirm verification"))
}

async fn mismatch_sas_verification(
    state: &AppState,
    client_id: String,
    flow: VerificationFlowRef,
) -> Result<()> {
    async {
        verification_handle(state, &client_id)?
            .mismatch_sas_verification(&flow)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to reject mismatched verification"))
}

async fn cancel_verification(
    state: &AppState,
    client_id: String,
    flow: VerificationFlowRef,
) -> Result<()> {
    async {
        verification_handle(state, &client_id)?
            .cancel_verification(&flow)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to cancel verification"))
}

async fn get_sas_emojis(
    state: &AppState,
    client_id: String,
    flow: VerificationFlowRef,
) -> Result<Vec<SasEmoji>> {
    async { verification_handle(state, &client_id)?.get_sas_emojis(&flow) }
        .await
        .map_err(sanitize_err("Failed to get SAS emojis"))
}

async fn get_verification_flow_state(
    state: &AppState,
    client_id: String,
    flow: VerificationFlowRef,
) -> Result<VerificationFlowState> {
    async { verification_handle(state, &client_id)?.get_verification_flow_state(&flow) }
        .await
        .map_err(sanitize_err("Failed to get verification flow state"))
}

async fn get_verification_sessions(
    state: &AppState,
    client_id: String,
) -> Result<Vec<VerificationSession>> {
    async { Ok(verification_handle(state, &client_id)?.verification_sessions()) }
        .await
        .map_err(sanitize_err("Failed to get verification sessions"))
}

async fn reset_ignored_device_trust(
    state: &AppState,
    client_id: String,
    user_id: String,
    device_id: String,
) -> Result<()> {
    async {
        verification_handle(state, &client_id)?
            .reset_ignored_device_trust(&user_id, &device_id)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to reset ignored device trust"))
}

async fn delete_device(
    state: &AppState,
    client_id: String,
    device_id: String,
    mut password: Option<String>,
) -> Result<()> {
    let result = async {
        verification_handle(state, &client_id)?
            .delete_device(&device_id, password.as_deref())
            .await
    }
    .await
    .map_err(sanitize_err("Failed to delete device"));
    if let Some(password) = &mut password {
        password.zeroize();
    }
    result
}

async fn cleanup_all_other_sessions(
    state: &AppState,
    client_id: String,
    mut password: String,
) -> Result<u32> {
    let result = async {
        verification_handle(state, &client_id)?
            .cleanup_all_other_sessions(&password)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to remove all other sessions"));
    password.zeroize();
    result
}

fn preserve_err(
    context: &'static str,
) -> impl FnOnce(tungstn_core::error::CoreError) -> crate::error::CommandError {
    move |error| {
        let projected = project_core_error(error);
        tracing::error!(error_kind = ?projected.kind, "{context}");
        projected
    }
}

async fn enable_recovery(state: &AppState, client_id: String) -> Result<RecoveryKeyCreationResult> {
    async {
        verification_handle(state, &client_id)?
            .enable_recovery()
            .await
    }
    .await
    .map_err(preserve_err("Failed to enable recovery"))
}

async fn change_recovery_key(
    state: &AppState,
    client_id: String,
) -> Result<RecoveryKeyCreationResult> {
    async {
        verification_handle(state, &client_id)?
            .change_recovery_key()
            .await
    }
    .await
    .map_err(preserve_err("Failed to change recovery key"))
}

async fn reset_identity(state: &AppState, client_id: String) -> Result<IdentityResetResult> {
    async {
        verification_handle(state, &client_id)?
            .reset_identity()
            .await
    }
    .await
    .map_err(preserve_err("Failed to reset encrypted identity"))
}

async fn continue_reset_identity_with_password(
    state: &AppState,
    client_id: String,
    mut password: String,
    uiaa_session: Option<String>,
) -> Result<IdentityResetResult> {
    let result = async {
        verification_handle(state, &client_id)?
            .continue_reset_identity_with_password(&password, uiaa_session)
            .await
    }
    .await
    .map_err(preserve_err("Failed to continue encrypted identity reset"));
    password.zeroize();
    result
}

async fn continue_reset_identity_oauth(
    state: &AppState,
    client_id: String,
) -> Result<IdentityResetResult> {
    async {
        verification_handle(state, &client_id)?
            .continue_reset_identity_oauth()
            .await
    }
    .await
    .map_err(preserve_err("Failed to continue encrypted identity reset"))
}

async fn cancel_reset_identity(state: &AppState, client_id: String) -> Result<()> {
    async {
        verification_handle(state, &client_id)?
            .cancel_reset_identity()
            .await
    }
    .await
    .map_err(preserve_err("Failed to cancel encrypted identity reset"))
}

async fn recover_with_recovery_key(
    state: &AppState,
    client_id: String,
    mut recovery_key: String,
) -> Result<()> {
    let result = async {
        verification_handle(state, &client_id)?
            .recover_with_recovery_key(&recovery_key)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to recover with recovery key"));
    recovery_key.zeroize();
    result
}

async fn restore_room_keys_from_backup(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomKeyBackupRestoreResult> {
    async {
        verification_handle(state, &client_id)?
            .restore_room_keys_from_backup(&room_id)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to restore room keys from backup"))
}

async fn diagnose_unable_to_decrypt(
    state: &AppState,
    client_id: String,
    room_id: String,
    event_id: String,
) -> Result<UnableToDecryptDiagnostics> {
    async {
        verification_handle(state, &client_id)?
            .diagnose_unable_to_decrypt(&room_id, &event_id)
            .await
    }
    .await
    .map_err(sanitize_err("Failed to diagnose unable-to-decrypt event"))
}
