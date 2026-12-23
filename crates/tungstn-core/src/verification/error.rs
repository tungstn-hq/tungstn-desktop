//! Typed failures for verification, session removal, and recovery policy.

#[derive(Debug, thiserror::Error)]
pub enum VerificationError {
    #[error("Password is required")]
    PasswordRequired,

    #[error("Not logged in")]
    NotLoggedIn,

    #[error("Session not found: {device_id}")]
    SessionNotFound { device_id: String },

    #[error("Refusing to remove the current session")]
    CurrentSessionRemoval,

    #[error("Own identity not found — cross-signing not set up")]
    OwnIdentityMissing,

    #[error("No other verified device is available for session verification")]
    NoOtherDeviceToVerifyAgainst,

    #[error("Device not found: {device_id}")]
    DeviceNotFound { device_id: String },

    #[error("Verification request not found")]
    VerificationRequestNotFound,

    #[error("Verification flow is not tracked or is stale: {flow_id}")]
    VerificationFlowNotTracked { flow_id: String },

    #[error("Verification flow {flow_id} is already terminal ({state})")]
    VerificationFlowTerminal { flow_id: String, state: String },

    #[error("Verification flow {flow_id} is not ready for {action} ({state})")]
    VerificationInvalidAction {
        flow_id: String,
        action: &'static str,
        state: String,
    },

    #[error("SAS emoji comparison is not ready for verification flow {flow_id}")]
    VerificationSasNotReady { flow_id: String },

    #[error("The other client does not support SAS verification for flow {flow_id}")]
    VerificationSasUnsupported { flow_id: String },

    #[error("Verification lifecycle coordinator is closed")]
    VerificationCoordinatorClosed,

    #[error("Another verification flow is already active: {flow_id}")]
    VerificationFlowConflict { flow_id: String },

    #[error("Password required to remove session")]
    SessionRemovalPasswordRequired,

    #[error(
        "Recovery exists, but this session cannot unlock it. Use reset encrypted identity if you \
         forgot the recovery key."
    )]
    RecoveryIncomplete,

    #[error("Recovery is already enabled; changing its key requires the separate change action")]
    RecoveryAlreadyEnabled,

    #[error("Recovery is not enabled; create a recovery key before trying to change it")]
    RecoveryNotEnabled,

    #[error("Recovery state is still unknown. Wait for sync to finish and try again.")]
    RecoveryStateUnknown,

    #[error("Confirm this device before creating or changing a recovery key.")]
    RecoveryIdentitySecretsMissing,

    #[error("Use a device that can access your existing message backup to set up recovery.")]
    RecoveryBackupNotConnected,

    #[error("Recovery setup did not complete. Refresh security status and try again.")]
    RecoverySetupFailed,

    #[error("This recovery key cannot unlock the current recovery setup.")]
    InvalidRecoveryKey,

    #[error("Recovery did not complete. Check your connection and try again.")]
    RecoveryFailed,

    #[error("Recovery key change did not complete. Refresh security status and try again.")]
    RecoveryKeyChangeFailed,

    #[error("No encrypted identity reset is in progress")]
    IdentityResetMissing,

    #[error("Encrypted identity reset requires user-interactive authentication")]
    IdentityResetRequiresUiaa,
}

#[cfg(test)]
mod message_contracts {
    use super::VerificationError;

    #[test]
    fn verification_error_messages_remain_stable() {
        let cases = [
            (VerificationError::PasswordRequired, "Password is required"),
            (VerificationError::NotLoggedIn, "Not logged in"),
            (
                VerificationError::SessionNotFound {
                    device_id: "MISSING".to_owned(),
                },
                "Session not found: MISSING",
            ),
            (
                VerificationError::CurrentSessionRemoval,
                "Refusing to remove the current session",
            ),
            (
                VerificationError::OwnIdentityMissing,
                "Own identity not found — cross-signing not set up",
            ),
            (
                VerificationError::NoOtherDeviceToVerifyAgainst,
                "No other verified device is available for session verification",
            ),
            (
                VerificationError::DeviceNotFound {
                    device_id: "DEVICE".to_owned(),
                },
                "Device not found: DEVICE",
            ),
            (
                VerificationError::VerificationRequestNotFound,
                "Verification request not found",
            ),
            (
                VerificationError::VerificationFlowNotTracked {
                    flow_id: "FLOW".to_owned(),
                },
                "Verification flow is not tracked or is stale: FLOW",
            ),
            (
                VerificationError::VerificationFlowTerminal {
                    flow_id: "FLOW".to_owned(),
                    state: "done".to_owned(),
                },
                "Verification flow FLOW is already terminal (done)",
            ),
            (
                VerificationError::VerificationInvalidAction {
                    flow_id: "FLOW".to_owned(),
                    action: "confirm",
                    state: "ready".to_owned(),
                },
                "Verification flow FLOW is not ready for confirm (ready)",
            ),
            (
                VerificationError::VerificationSasNotReady {
                    flow_id: "FLOW".to_owned(),
                },
                "SAS emoji comparison is not ready for verification flow FLOW",
            ),
            (
                VerificationError::VerificationSasUnsupported {
                    flow_id: "FLOW".to_owned(),
                },
                "The other client does not support SAS verification for flow FLOW",
            ),
            (
                VerificationError::VerificationCoordinatorClosed,
                "Verification lifecycle coordinator is closed",
            ),
            (
                VerificationError::VerificationFlowConflict {
                    flow_id: "FLOW".to_owned(),
                },
                "Another verification flow is already active: FLOW",
            ),
            (
                VerificationError::SessionRemovalPasswordRequired,
                "Password required to remove session",
            ),
            (
                VerificationError::RecoveryIncomplete,
                "Recovery exists, but this session cannot unlock it. Use reset encrypted identity if you forgot the recovery key.",
            ),
            (
                VerificationError::RecoveryAlreadyEnabled,
                "Recovery is already enabled; changing its key requires the separate change action",
            ),
            (
                VerificationError::RecoveryNotEnabled,
                "Recovery is not enabled; create a recovery key before trying to change it",
            ),
            (
                VerificationError::RecoveryStateUnknown,
                "Recovery state is still unknown. Wait for sync to finish and try again.",
            ),
            (
                VerificationError::RecoveryFailed,
                "Recovery did not complete. Check your connection and try again.",
            ),
            (
                VerificationError::RecoveryKeyChangeFailed,
                "Recovery key change did not complete. Refresh security status and try again.",
            ),
            (
                VerificationError::IdentityResetMissing,
                "No encrypted identity reset is in progress",
            ),
            (
                VerificationError::IdentityResetRequiresUiaa,
                "Encrypted identity reset requires user-interactive authentication",
            ),
        ];

        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }
    }
}
