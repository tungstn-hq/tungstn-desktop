//! Typed wire contracts and static router for verification commands.

mod handlers;
mod requests;

use tungstn_ipc_types::verification::{
    DeviceInfo, IdentityResetResult, IgnoredDeviceTrustOverride, RecoveryKeyCreationResult,
    RoomKeyBackupRestoreResult, SasEmoji, SecurityState, UnableToDecryptDiagnostics,
    UserIdentityVerificationState, VerificationFlowRef, VerificationFlowState, VerificationSession,
};

crate::command_registry::declare_mixed_commands! {
    GET_SECURITY_STATE {
        visibility: Public,
        id: "get_security_state",
        request: requests::ClientRequest,
        response: SecurityState,
        handler: Async(handlers::handle_get_security_state)
    },
    GET_DEVICES {
        visibility: Public,
        id: "get_devices",
        request: requests::ClientRequest,
        response: Vec<DeviceInfo>,
        handler: Async(handlers::handle_get_devices)
    },
    GET_USER_IDENTITY_VERIFICATION_STATE {
        visibility: Public,
        id: "get_user_identity_verification_state",
        request: requests::RequestUserVerificationRequest,
        response: UserIdentityVerificationState,
        handler: Async(handlers::handle_get_user_identity_verification_state)
    },
    GET_IGNORED_DEVICE_TRUST_OVERRIDES {
        visibility: Public,
        id: "get_ignored_device_trust_overrides",
        request: requests::IgnoredDeviceTrustOverridesRequest,
        response: Vec<IgnoredDeviceTrustOverride>,
        handler: Async(handlers::handle_get_ignored_device_trust_overrides)
    },
    REQUEST_SELF_VERIFICATION {
        visibility: Public,
        id: "request_self_verification",
        request: requests::ClientRequest,
        response: VerificationFlowRef,
        handler: Async(handlers::handle_request_self_verification)
    },
    REQUEST_DEVICE_VERIFICATION {
        visibility: Public,
        id: "request_device_verification",
        request: requests::RequestDeviceVerificationRequest,
        response: VerificationFlowRef,
        handler: Async(handlers::handle_request_device_verification)
    },
    REQUEST_USER_VERIFICATION {
        visibility: Public,
        id: "request_user_verification",
        request: requests::RequestUserVerificationRequest,
        response: VerificationFlowRef,
        handler: Async(handlers::handle_request_user_verification)
    },
    ACCEPT_VERIFICATION {
        visibility: Public,
        id: "accept_verification",
        request: requests::ClientFlowRequest,
        response: (),
        handler: Async(handlers::handle_accept_verification)
    },
    CONFIRM_SAS_VERIFICATION {
        visibility: Public,
        id: "confirm_sas_verification",
        request: requests::ClientFlowRequest,
        response: (),
        handler: Async(handlers::handle_confirm_sas_verification)
    },
    MISMATCH_SAS_VERIFICATION {
        visibility: Public,
        id: "mismatch_sas_verification",
        request: requests::ClientFlowRequest,
        response: (),
        handler: Async(handlers::handle_mismatch_sas_verification)
    },
    CANCEL_VERIFICATION {
        visibility: Public,
        id: "cancel_verification",
        request: requests::ClientFlowRequest,
        response: (),
        handler: Async(handlers::handle_cancel_verification)
    },
    GET_SAS_EMOJIS {
        visibility: Public,
        id: "get_sas_emojis",
        request: requests::ClientFlowRequest,
        response: Vec<SasEmoji>,
        handler: Async(handlers::handle_get_sas_emojis)
    },
    GET_VERIFICATION_FLOW_STATE {
        visibility: Public,
        id: "get_verification_flow_state",
        request: requests::ClientFlowRequest,
        response: VerificationFlowState,
        handler: Async(handlers::handle_get_verification_flow_state)
    },
    GET_VERIFICATION_SESSIONS {
        visibility: Public,
        id: "get_verification_sessions",
        request: requests::ClientRequest,
        response: Vec<VerificationSession>,
        handler: Async(handlers::handle_get_verification_sessions)
    },
    RESET_IGNORED_DEVICE_TRUST {
        visibility: Public,
        id: "reset_ignored_device_trust",
        request: requests::ResetIgnoredDeviceTrustRequest,
        response: (),
        handler: Async(handlers::handle_reset_ignored_device_trust)
    },
    DELETE_DEVICE {
        visibility: Public,
        id: "delete_device",
        request: requests::DeleteDeviceRequest,
        response: (),
        handler: Async(handlers::handle_delete_device)
    },
    CLEANUP_ALL_OTHER_SESSIONS {
        visibility: Public,
        id: "cleanup_all_other_sessions",
        request: requests::ClientPasswordRequest,
        response: u32,
        handler: Async(handlers::handle_cleanup_all_other_sessions)
    },
    ENABLE_RECOVERY {
        visibility: Public,
        id: "enable_recovery",
        request: requests::ClientRequest,
        response: RecoveryKeyCreationResult,
        handler: Async(handlers::handle_enable_recovery)
    },
    CHANGE_RECOVERY_KEY {
        visibility: Public,
        id: "change_recovery_key",
        request: requests::ClientRequest,
        response: RecoveryKeyCreationResult,
        handler: Async(handlers::handle_change_recovery_key)
    },
    RESET_IDENTITY {
        visibility: Public,
        id: "reset_identity",
        request: requests::ClientRequest,
        response: IdentityResetResult,
        handler: Async(handlers::handle_reset_identity)
    },
    CONTINUE_RESET_IDENTITY_WITH_PASSWORD {
        visibility: Public,
        id: "continue_reset_identity_with_password",
        request: requests::ClientPasswordUiaaRequest,
        response: IdentityResetResult,
        handler: Async(handlers::handle_continue_reset_identity_with_password)
    },
    CONTINUE_RESET_IDENTITY_OAUTH {
        visibility: Public,
        id: "continue_reset_identity_oauth",
        request: requests::ClientRequest,
        response: IdentityResetResult,
        handler: Async(handlers::handle_continue_reset_identity_oauth)
    },
    CANCEL_RESET_IDENTITY {
        visibility: Public,
        id: "cancel_reset_identity",
        request: requests::ClientRequest,
        response: (),
        handler: Async(handlers::handle_cancel_reset_identity)
    },
    RECOVER_WITH_RECOVERY_KEY {
        visibility: Public,
        id: "recover_with_recovery_key",
        request: requests::RecoverWithRecoveryKeyRequest,
        response: (),
        handler: Async(handlers::handle_recover_with_recovery_key)
    },
    RESTORE_ROOM_KEYS_FROM_BACKUP {
        visibility: Public,
        id: "restore_room_keys_from_backup",
        request: requests::RestoreRoomKeysFromBackupRequest,
        response: RoomKeyBackupRestoreResult,
        handler: Async(handlers::handle_restore_room_keys_from_backup)
    },
    DIAGNOSE_UNABLE_TO_DECRYPT {
        visibility: Public,
        id: "diagnose_unable_to_decrypt",
        request: requests::DiagnoseUnableToDecryptRequest,
        response: UnableToDecryptDiagnostics,
        handler: Async(handlers::handle_diagnose_unable_to_decrypt)
    },
}
