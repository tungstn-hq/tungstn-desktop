//! Thin registry adapters for verification commands.

use std::sync::Arc;

use tungstn_ipc_types::verification::{
    DeviceInfo, IdentityResetResult, IgnoredDeviceTrustOverride, RecoveryKeyCreationResult,
    RoomKeyBackupRestoreResult, SasEmoji, SecurityState, UnableToDecryptDiagnostics,
    UserIdentityVerificationState, VerificationFlowRef, VerificationFlowState, VerificationSession,
};

use super::requests::{
    ClientFlowRequest, ClientPasswordRequest, ClientPasswordUiaaRequest, ClientRequest,
    DeleteDeviceRequest, DiagnoseUnableToDecryptRequest, IgnoredDeviceTrustOverridesRequest,
    RecoverWithRecoveryKeyRequest, RequestDeviceVerificationRequest,
    RequestUserVerificationRequest, ResetIgnoredDeviceTrustRequest,
    RestoreRoomKeysFromBackupRequest,
};
use crate::error::Result;
use crate::state::AppState;

pub(super) async fn handle_get_security_state(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<SecurityState> {
    super::super::get_security_state(state, request.client_id).await
}

pub(super) async fn handle_get_devices(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<Vec<DeviceInfo>> {
    super::super::get_devices(state, request.client_id).await
}

pub(super) async fn handle_get_user_identity_verification_state(
    state: &Arc<AppState>,
    request: RequestUserVerificationRequest,
) -> Result<UserIdentityVerificationState> {
    super::super::get_user_identity_verification_state(state, request.client_id, request.user_id)
        .await
}

pub(super) async fn handle_get_ignored_device_trust_overrides(
    state: &Arc<AppState>,
    request: IgnoredDeviceTrustOverridesRequest,
) -> Result<Vec<IgnoredDeviceTrustOverride>> {
    super::super::get_ignored_device_trust_overrides(state, request.client_id, request.user_id)
        .await
}

pub(super) async fn handle_request_self_verification(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<VerificationFlowRef> {
    super::super::request_self_verification(state, request.client_id).await
}

pub(super) async fn handle_request_device_verification(
    state: &Arc<AppState>,
    request: RequestDeviceVerificationRequest,
) -> Result<VerificationFlowRef> {
    super::super::request_device_verification(state, request.client_id, request.device_id).await
}

pub(super) async fn handle_request_user_verification(
    state: &Arc<AppState>,
    request: RequestUserVerificationRequest,
) -> Result<VerificationFlowRef> {
    super::super::request_user_verification(state, request.client_id, request.user_id).await
}

pub(super) async fn handle_accept_verification(
    state: &Arc<AppState>,
    request: ClientFlowRequest,
) -> Result<()> {
    super::super::accept_verification(state, request.client_id, request.flow).await
}

pub(super) async fn handle_confirm_sas_verification(
    state: &Arc<AppState>,
    request: ClientFlowRequest,
) -> Result<()> {
    super::super::confirm_sas_verification(state, request.client_id, request.flow).await
}

pub(super) async fn handle_mismatch_sas_verification(
    state: &Arc<AppState>,
    request: ClientFlowRequest,
) -> Result<()> {
    super::super::mismatch_sas_verification(state, request.client_id, request.flow).await
}

pub(super) async fn handle_cancel_verification(
    state: &Arc<AppState>,
    request: ClientFlowRequest,
) -> Result<()> {
    super::super::cancel_verification(state, request.client_id, request.flow).await
}

pub(super) async fn handle_get_sas_emojis(
    state: &Arc<AppState>,
    request: ClientFlowRequest,
) -> Result<Vec<SasEmoji>> {
    super::super::get_sas_emojis(state, request.client_id, request.flow).await
}

pub(super) async fn handle_get_verification_flow_state(
    state: &Arc<AppState>,
    request: ClientFlowRequest,
) -> Result<VerificationFlowState> {
    super::super::get_verification_flow_state(state, request.client_id, request.flow).await
}

pub(super) async fn handle_get_verification_sessions(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<Vec<VerificationSession>> {
    super::super::get_verification_sessions(state, request.client_id).await
}

pub(super) async fn handle_reset_ignored_device_trust(
    state: &Arc<AppState>,
    request: ResetIgnoredDeviceTrustRequest,
) -> Result<()> {
    super::super::reset_ignored_device_trust(
        state,
        request.client_id,
        request.user_id,
        request.device_id,
    )
    .await
}

pub(super) async fn handle_delete_device(
    state: &Arc<AppState>,
    request: DeleteDeviceRequest,
) -> Result<()> {
    super::super::delete_device(
        state,
        request.client_id,
        request.device_id,
        request.password,
    )
    .await
}

pub(super) async fn handle_cleanup_all_other_sessions(
    state: &Arc<AppState>,
    request: ClientPasswordRequest,
) -> Result<u32> {
    super::super::cleanup_all_other_sessions(state, request.client_id, request.password).await
}

pub(super) async fn handle_enable_recovery(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<RecoveryKeyCreationResult> {
    super::super::enable_recovery(state, request.client_id).await
}

pub(super) async fn handle_change_recovery_key(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<RecoveryKeyCreationResult> {
    super::super::change_recovery_key(state, request.client_id).await
}

pub(super) async fn handle_reset_identity(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<IdentityResetResult> {
    super::super::reset_identity(state, request.client_id).await
}

pub(super) async fn handle_continue_reset_identity_with_password(
    state: &Arc<AppState>,
    request: ClientPasswordUiaaRequest,
) -> Result<IdentityResetResult> {
    super::super::continue_reset_identity_with_password(
        state,
        request.client_id,
        request.password,
        request.uiaa_session,
    )
    .await
}

pub(super) async fn handle_continue_reset_identity_oauth(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<IdentityResetResult> {
    super::super::continue_reset_identity_oauth(state, request.client_id).await
}

pub(super) async fn handle_cancel_reset_identity(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<()> {
    super::super::cancel_reset_identity(state, request.client_id).await
}

pub(super) async fn handle_recover_with_recovery_key(
    state: &Arc<AppState>,
    request: RecoverWithRecoveryKeyRequest,
) -> Result<()> {
    super::super::recover_with_recovery_key(state, request.client_id, request.recovery_key).await
}

pub(super) async fn handle_restore_room_keys_from_backup(
    state: &Arc<AppState>,
    request: RestoreRoomKeysFromBackupRequest,
) -> Result<RoomKeyBackupRestoreResult> {
    super::super::restore_room_keys_from_backup(state, request.client_id, request.room_id).await
}

pub(super) async fn handle_diagnose_unable_to_decrypt(
    state: &Arc<AppState>,
    request: DiagnoseUnableToDecryptRequest,
) -> Result<UnableToDecryptDiagnostics> {
    super::super::diagnose_unable_to_decrypt(
        state,
        request.client_id,
        request.room_id,
        request.event_id,
    )
    .await
}
