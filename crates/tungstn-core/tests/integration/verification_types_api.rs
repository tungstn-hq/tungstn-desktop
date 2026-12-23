use tungstn_core::verification as core;
use tungstn_ipc_types::verification as ipc;

#[test]
fn verification_wire_type_public_paths_are_exact_compatibility_aliases() {
    macro_rules! assert_identical_type {
        ($core:ty, $canonical:ty) => {{
            let canonical: Option<$canonical> = None::<$core>;
            let compatibility: Option<$core> = canonical;
            assert!(compatibility.is_none());
        }};
    }

    assert_identical_type!(core::DeviceInfo, ipc::DeviceInfo);
    assert_identical_type!(core::DeviceVerificationState, ipc::DeviceVerificationState);
    assert_identical_type!(
        core::CrossSigningPrivateKeyState,
        ipc::CrossSigningPrivateKeyState
    );
    assert_identical_type!(core::SecurityRecoveryState, ipc::SecurityRecoveryState);
    assert_identical_type!(core::SecurityBackupState, ipc::SecurityBackupState);
    assert_identical_type!(core::RemoteBackupState, ipc::RemoteBackupState);
    assert_identical_type!(core::SecurityState, ipc::SecurityState);
    assert_identical_type!(core::RecoverySetupCapability, ipc::RecoverySetupCapability);
    assert_identical_type!(core::CrossSigningAuthFlow, ipc::CrossSigningAuthFlow);
    assert_identical_type!(core::CrossSigningAuthError, ipc::CrossSigningAuthError);
    assert_identical_type!(
        core::CrossSigningAuthRequired,
        ipc::CrossSigningAuthRequired
    );
    assert_identical_type!(
        core::RecoveryKeyCreationResult,
        ipc::RecoveryKeyCreationResult
    );
    assert_identical_type!(core::IdentityResetResult, ipc::IdentityResetResult);
    assert_identical_type!(
        core::RoomKeyBackupRestoreResult,
        ipc::RoomKeyBackupRestoreResult
    );
    assert_identical_type!(
        core::UnableToDecryptDiagnostics,
        ipc::UnableToDecryptDiagnostics
    );
    assert_identical_type!(
        core::UnableToDecryptEventCacheDiagnostics,
        ipc::UnableToDecryptEventCacheDiagnostics
    );
    assert_identical_type!(
        core::UnableToDecryptCryptoStoreDiagnostics,
        ipc::UnableToDecryptCryptoStoreDiagnostics
    );
    assert_identical_type!(
        core::UnableToDecryptKeyRequestDiagnostics,
        ipc::UnableToDecryptKeyRequestDiagnostics
    );
    assert_identical_type!(core::SasEmoji, ipc::SasEmoji);
}
