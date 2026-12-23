//! Private stdio startup failure envelope, emitted when the sidecar fails before
//! entering the JSON-RPC loop. Contains no paths, account IDs, or secrets.

use serde::Serialize;
use tungstn_core::error::{CoreError, StorageFailureKind};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StartupErrorCode {
    BootstrapFailed,
    ProfileLocked,
    KeyMismatch,
    DatabaseReadonly,
    DatabaseCorrupt,
    DatabaseError,
    StoragePermissions,
    StorageError,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct StartupFailureReport {
    #[serde(rename = "type")]
    message_type: &'static str,
    version: u8,
    code: StartupErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    sqlite_code: Option<i32>,
}

impl StartupFailureReport {
    fn new(code: StartupErrorCode, sqlite_code: Option<i32>) -> Self {
        Self {
            message_type: "startup_error",
            version: 1,
            code,
            sqlite_code,
        }
    }

    pub(crate) fn bootstrap_failed() -> Self {
        Self::new(StartupErrorCode::BootstrapFailed, None)
    }

    pub(crate) fn from_core_error(error: &CoreError) -> Self {
        match error.classify_storage_startup_failure() {
            StorageFailureKind::ProfileLocked => Self::new(StartupErrorCode::ProfileLocked, None),
            StorageFailureKind::KeyMismatch => Self::new(StartupErrorCode::KeyMismatch, None),
            StorageFailureKind::DatabaseReadonly { sqlite_code } => {
                Self::new(StartupErrorCode::DatabaseReadonly, sqlite_code)
            }
            StorageFailureKind::DatabaseCorrupt { sqlite_code } => {
                Self::new(StartupErrorCode::DatabaseCorrupt, sqlite_code)
            }
            StorageFailureKind::DatabaseError { sqlite_code } => {
                Self::new(StartupErrorCode::DatabaseError, sqlite_code)
            }
            StorageFailureKind::StoragePermissions => {
                Self::new(StartupErrorCode::StoragePermissions, None)
            }
            StorageFailureKind::StorageError => Self::new(StartupErrorCode::StorageError, None),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::ErrorKind;

    use rusqlite::ErrorCode as SqliteErrorCode;
    use tungstn_core::error::StorageProtectionError;

    use super::*;

    #[test]
    fn classifies_storage_startup_failures_without_leaking_metadata() {
        let locked = StartupFailureReport::from_core_error(&CoreError::StorageProtection(
            StorageProtectionError::ProfileLocked,
        ));
        assert_eq!(
            serde_json::to_value(&locked).expect("serialize profile_locked"),
            serde_json::json!({
                "type": "startup_error",
                "version": 1,
                "code": "profile_locked",
            })
        );

        let key_mismatch = StartupFailureReport::from_core_error(&CoreError::StorageProtection(
            StorageProtectionError::KeyMismatch,
        ));
        assert_eq!(
            serde_json::to_value(&key_mismatch).expect("serialize key_mismatch"),
            serde_json::json!({
                "type": "startup_error",
                "version": 1,
                "code": "key_mismatch",
            })
        );

        let readonly = StartupFailureReport::from_core_error(&CoreError::Storage(
            rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error {
                    code: SqliteErrorCode::ReadOnly,
                    extended_code: rusqlite::ffi::SQLITE_READONLY_ROLLBACK,
                },
                Some("/home/private-user/matrix-sdk-crypto.sqlite3".into()),
            ),
        ));
        let serialized = serde_json::to_string(&readonly).expect("serialize readonly");
        assert!(!serialized.contains("private-user"));
        assert!(!serialized.contains("matrix-sdk-crypto"));
        assert_eq!(
            serde_json::to_value(&readonly).expect("readonly value"),
            serde_json::json!({
                "type": "startup_error",
                "version": 1,
                "code": "database_readonly",
                "sqlite_code": 776,
            })
        );

        let corrupt = StartupFailureReport::from_core_error(&CoreError::StorageProtection(
            StorageProtectionError::DatabaseIntegrityFailed,
        ));
        assert_eq!(
            serde_json::to_value(&corrupt).expect("serialize corrupt"),
            serde_json::json!({
                "type": "startup_error",
                "version": 1,
                "code": "database_corrupt",
            })
        );

        let perms = StartupFailureReport::from_core_error(&CoreError::Io(std::io::Error::new(
            ErrorKind::PermissionDenied,
            "/home/private-user/.local/share/tungstn",
        )));
        let perms_json = serde_json::to_string(&perms).expect("serialize perms");
        assert!(!perms_json.contains("private-user"));
        assert_eq!(
            serde_json::to_value(&perms).expect("perms value"),
            serde_json::json!({
                "type": "startup_error",
                "version": 1,
                "code": "storage_permissions",
            })
        );

        let bootstrap = StartupFailureReport::bootstrap_failed();
        assert_eq!(
            serde_json::to_value(&bootstrap).expect("serialize bootstrap"),
            serde_json::json!({
                "type": "startup_error",
                "version": 1,
                "code": "bootstrap_failed",
            })
        );
    }
}
