use tungstn_core::error::CoreError;
use tungstn_ipc_types::CommandErrorCode;

pub(crate) use tungstn_ipc_types::{CommandError, ErrorKind, Result};

/// Project core-domain failures into the stable sidecar wire contract.
pub(crate) fn project_core_error(error: CoreError) -> CommandError {
    match error {
        CoreError::ProfileRateLimited { retry_after_ms } => CommandError {
            kind: ErrorKind::MatrixApi,
            code: None,
            matrix_error_code: Some("M_LIMIT_EXCEEDED".into()),
            http_status_code: Some(429),
            message: "Profile lookup is rate limited".into(),
            retry_after_ms: Some(retry_after_ms),
        },
        CoreError::InvalidUsernameStyle(message) => CommandError::invalid_arguments(message),
        CoreError::InvalidPowerLevelTag(error) => match error {
            tungstn_core::error::PowerLevelTagError::Forbidden => {
                CommandError::new(ErrorKind::Other, error.to_string())
            }
            _ => CommandError::invalid_arguments(error.to_string()),
        },
        CoreError::ImagePreparation(error) => {
            use tungstn_core::image_upload::PreparationError;
            let code = match error {
                PreparationError::Unsupported => CommandErrorCode::ImageUnsupported,
                PreparationError::Invalid => CommandErrorCode::ImageInvalid,
                PreparationError::TooLarge => CommandErrorCode::ImageTooLarge,
                PreparationError::Unavailable => CommandErrorCode::ImagePreparationUnavailable,
                PreparationError::Failed => CommandErrorCode::ImagePreparationFailed,
                PreparationError::Timeout => CommandErrorCode::ImagePreparationTimeout,
                PreparationError::Busy => CommandErrorCode::ImagePreparationBusy,
                PreparationError::Cancelled => CommandErrorCode::ImagePreparationCancelled,
            };
            CommandError {
                kind: ErrorKind::Other,
                retry_after_ms: None,
                code: Some(code),
                matrix_error_code: None,
                http_status_code: None,
                message: error.to_string(),
            }
        }
        CoreError::EmoticonTooLarge { .. } => CommandError {
            kind: ErrorKind::InvalidArguments,
            code: Some(CommandErrorCode::EmoticonTooLarge),
            matrix_error_code: None,
            http_status_code: None,
            message: error.to_string(),
            retry_after_ms: None,
        },
        CoreError::ClientNotFound(client_id) => CommandError::new(
            ErrorKind::ClientNotFound,
            format!("Client not found: {client_id}"),
        ),
        CoreError::RoomCreatedWithoutParent => {
            CommandError::new(ErrorKind::Other, error.to_string())
        }
        CoreError::RoomNotFound(room_id) => CommandError::new(
            ErrorKind::RoomNotFound,
            format!("Room not found: {room_id}"),
        ),
        CoreError::UserAlreadyInRoom(_) => {
            CommandError::invalid_arguments("That user is already in this room.")
        }
        CoreError::UserAlreadyInvited(_) => {
            CommandError::invalid_arguments("That user has already been invited to this room.")
        }
        CoreError::MatrixApi { kind, code, msg } => {
            let command_code = match kind.as_str() {
                "M_TOO_LARGE" => Some(CommandErrorCode::MatrixTooLarge),
                _ => None,
            };
            CommandError {
                kind: ErrorKind::MatrixApi,
                retry_after_ms: None,
                code: command_code,
                matrix_error_code: Some(kind),
                http_status_code: code.and_then(|value| value.parse().ok()),
                message: msg,
            }
        }
        CoreError::MatrixRateLimited {
            code,
            msg,
            retry_after_ms,
        } => CommandError {
            kind: ErrorKind::MatrixApi,
            code: None,
            matrix_error_code: Some("M_LIMIT_EXCEEDED".into()),
            http_status_code: code.and_then(|value| value.parse().ok()).or(Some(429)),
            message: msg,
            retry_after_ms: Some(retry_after_ms),
        },
        CoreError::MediaTooLarge { msg, .. } => CommandError {
            retry_after_ms: None,
            kind: ErrorKind::MatrixApi,
            code: Some(CommandErrorCode::MatrixTooLarge),
            matrix_error_code: None,
            http_status_code: None,
            message: msg,
        },
        CoreError::SessionInvalidated { msg, .. } => {
            CommandError::new(ErrorKind::SessionInvalidated, msg)
        }
        CoreError::InvalidHomeserverUrl(error) => {
            CommandError::new(ErrorKind::Other, error.to_string())
        }
        CoreError::PasswordChange(error) => CommandError::new(ErrorKind::Other, error.to_string()),
        CoreError::PasswordReset(error) => CommandError::new(ErrorKind::Other, error.to_string()),
        CoreError::SessionLifecycle(error) => {
            CommandError::new(ErrorKind::Other, error.to_string())
        }
        CoreError::SsoLogin(error) => CommandError::new(ErrorKind::Other, error.to_string()),
        CoreError::SearchHandle(error) => CommandError::new(ErrorKind::Other, error.to_string()),
        CoreError::SearchCrawler(error) => CommandError::new(ErrorKind::Other, error.to_string()),
        CoreError::SearchRebuild(error) => CommandError::new(ErrorKind::Other, error.to_string()),
        CoreError::SearchIndex(error) => CommandError::new(ErrorKind::Other, error.to_string()),
        CoreError::Verification(error) => {
            let code = matches!(
                error,
                tungstn_core::verification::VerificationError::InvalidRecoveryKey
            )
            .then_some(CommandErrorCode::InvalidRecoveryKey);
            CommandError {
                code,
                ..CommandError::new(ErrorKind::Other, error.to_string())
            }
        }
        CoreError::VoipExternalFocusConsentRequired { .. } => CommandError {
            code: Some(CommandErrorCode::VoipExternalFocusConsentRequired),
            ..CommandError::new(ErrorKind::Other, error.to_string())
        },
        CoreError::VoipJoinPermissionDenied => CommandError {
            code: Some(CommandErrorCode::VoipJoinPermissionDenied),
            ..CommandError::new(ErrorKind::Other, error.to_string())
        },
        CoreError::Soundboard { code, message } => {
            use tungstn_core::error::SoundboardErrorCode;
            let command_code = match code {
                SoundboardErrorCode::PolicyDisabled => CommandErrorCode::SoundboardPolicyDisabled,
                SoundboardErrorCode::ExternalSoundsDisallowed => {
                    CommandErrorCode::SoundboardExternalSoundsDisallowed
                }
                SoundboardErrorCode::PublishDataDenied => {
                    CommandErrorCode::SoundboardPublishDataDenied
                }
                SoundboardErrorCode::PayloadTooLarge => CommandErrorCode::SoundboardPayloadTooLarge,
                SoundboardErrorCode::UnsupportedAudio => {
                    CommandErrorCode::SoundboardUnsupportedAudio
                }
                SoundboardErrorCode::HashMismatch => CommandErrorCode::SoundboardHashMismatch,
                SoundboardErrorCode::StateLimitExceeded => {
                    CommandErrorCode::SoundboardStateLimitExceeded
                }
            };
            let kind = match code {
                SoundboardErrorCode::PayloadTooLarge
                | SoundboardErrorCode::UnsupportedAudio
                | SoundboardErrorCode::StateLimitExceeded => ErrorKind::InvalidArguments,
                SoundboardErrorCode::PolicyDisabled
                | SoundboardErrorCode::ExternalSoundsDisallowed
                | SoundboardErrorCode::PublishDataDenied
                | SoundboardErrorCode::HashMismatch => ErrorKind::Other,
            };
            CommandError {
                kind,
                code: Some(command_code),
                matrix_error_code: None,
                http_status_code: None,
                message,
                retry_after_ms: None,
            }
        }
        CoreError::InvalidInput(message) => CommandError::invalid_arguments(message),
        CoreError::CryptoStoreMismatch(error) => {
            CommandError::new(ErrorKind::Crypto, error.to_string())
        }
        CoreError::Crypto(_) => CommandError::new(ErrorKind::Crypto, "Encryption operation failed"),
        CoreError::Storage(_) | CoreError::StorageProtection(_) => {
            CommandError::new(ErrorKind::Storage, "Local storage operation failed")
        }
        CoreError::Network(message) => CommandError::new(ErrorKind::Network, message),
        CoreError::Timeout(message) => CommandError::new(ErrorKind::Timeout, message),
        CoreError::RoomJoinCancelled => CommandError {
            kind: ErrorKind::Other,
            code: Some(CommandErrorCode::RoomJoinCancelled),
            matrix_error_code: None,
            http_status_code: None,
            message: error.to_string(),
            retry_after_ms: None,
        },
        CoreError::Io(_) => CommandError::new(ErrorKind::Io, "Local I/O operation failed"),
        CoreError::Other(_) => CommandError::new(ErrorKind::Other, "Operation failed"),
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        encryption::CryptoStoreError,
        ruma::{OwnedDeviceId, UserId},
    };
    use serde_json::{Value, json};
    use tungstn_core::error::{
        CoreError, HomeserverUrlError, PasswordChangeError, PasswordResetError, SearchCrawlerError,
        SearchHandleError, SearchIndexError, SearchRebuildError, SessionLifecycleError,
        SoundboardErrorCode, SsoLoginError,
    };
    use tungstn_core::verification::VerificationError;

    use super::project_core_error;

    fn assert_projection(error: CoreError, expected: Value) {
        let projected = project_core_error(error);
        assert_eq!(
            serde_json::to_value(projected).expect("command error should serialize"),
            expected
        );
    }

    fn assert_other_projection(error: CoreError, message: &str) {
        assert_projection(
            error,
            json!({
                "kind": "Other",
                "code": null,
                "matrixErrorCode": null,
                "httpStatusCode": null,
                "message": message,
            }),
        );
    }

    fn crypto_store_mismatch_error() -> CoreError {
        CoreError::from(CryptoStoreError::MismatchedAccount {
            expected: (
                UserId::parse("@expected:example.org").expect("expected user ID"),
                OwnedDeviceId::from("EXPECTED"),
            ),
            got: (
                UserId::parse("@actual:example.org").expect("actual user ID"),
                OwnedDeviceId::from("ACTUAL"),
            ),
        })
    }

    fn assert_typed_auth_error_projections() {
        assert_other_projection(
            CoreError::InvalidHomeserverUrl(HomeserverUrlError::RemoteHttp),
            "Use HTTPS for your server.",
        );
        assert_other_projection(
            CoreError::PasswordChange(PasswordChangeError::CurrentPasswordRequired),
            "Current password is required",
        );
        assert_other_projection(
            CoreError::PasswordReset(PasswordResetError::InvalidSendAttempt),
            "Invalid send attempt",
        );
        assert_other_projection(
            CoreError::SessionLifecycle(SessionLifecycleError::ConcurrentSyncRuntime),
            "Another sync runtime was registered concurrently",
        );
        assert_other_projection(
            CoreError::SsoLogin(SsoLoginError::MissingMatrixSession),
            "SSO login did not return a Matrix session",
        );
        assert_other_projection(
            CoreError::Verification(VerificationError::PasswordRequired),
            "Password is required",
        );
    }

    fn assert_typed_search_error_projections() {
        assert_other_projection(
            CoreError::SearchHandle(SearchHandleError::Expired),
            "Search handle expired",
        );
        assert_other_projection(
            CoreError::SearchCrawler(SearchCrawlerError::ShutdownTimeout { timeout_ms: 0 }),
            "Search crawler task did not stop within 0 ms",
        );
        assert_other_projection(
            CoreError::SearchRebuild(SearchRebuildError::JobNotFound),
            "Search index job not found",
        );
        assert_other_projection(
            CoreError::SearchIndex(SearchIndexError::IndexedEventRowMissing),
            "Indexed event row was not written",
        );
    }

    fn assert_typed_soundboard_error_projections() {
        let cases = [
            (
                SoundboardErrorCode::PolicyDisabled,
                "Other",
                "SoundboardPolicyDisabled",
                "Disabled by policy",
            ),
            (
                SoundboardErrorCode::ExternalSoundsDisallowed,
                "Other",
                "SoundboardExternalSoundsDisallowed",
                "External sounds disallowed",
            ),
            (
                SoundboardErrorCode::PublishDataDenied,
                "Other",
                "SoundboardPublishDataDenied",
                "Cannot publish data",
            ),
            (
                SoundboardErrorCode::PayloadTooLarge,
                "InvalidArguments",
                "SoundboardPayloadTooLarge",
                "Clip too large",
            ),
            (
                SoundboardErrorCode::UnsupportedAudio,
                "InvalidArguments",
                "SoundboardUnsupportedAudio",
                "Unsupported audio format",
            ),
            (
                SoundboardErrorCode::HashMismatch,
                "Other",
                "SoundboardHashMismatch",
                "SHA-256 mismatch",
            ),
            (
                SoundboardErrorCode::StateLimitExceeded,
                "InvalidArguments",
                "SoundboardStateLimitExceeded",
                "Pack state exceeds 48 KiB",
            ),
        ];
        for (code, kind, wire_code, message) in cases {
            assert_projection(
                CoreError::soundboard(code, message),
                json!({
                    "kind": kind,
                    "code": wire_code,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": message,
                }),
            );
        }
    }

    #[test]
    fn projects_every_core_error_variant_to_the_exact_wire_shape() {
        assert_typed_auth_error_projections();
        assert_typed_search_error_projections();
        assert_typed_soundboard_error_projections();

        let cases = [
            (
                CoreError::ClientNotFound("client-1".to_owned()),
                json!({
                    "kind": "ClientNotFound",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Client not found: client-1",
                }),
            ),
            (
                CoreError::RoomNotFound("!room:example.org".to_owned()),
                json!({
                    "kind": "RoomNotFound",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Room not found: !room:example.org",
                }),
            ),
            (
                CoreError::UserAlreadyInRoom("@alice:example.org".to_owned()),
                json!({
                    "kind": "InvalidArguments",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "That user is already in this room.",
                }),
            ),
            (
                CoreError::UserAlreadyInvited("@alice:example.org".to_owned()),
                json!({
                    "kind": "InvalidArguments",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "That user has already been invited to this room.",
                }),
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_FORBIDDEN".to_owned(),
                    code: Some("403".to_owned()),
                    msg: "Forbidden".to_owned(),
                },
                json!({
                    "kind": "MatrixApi",
                    "code": null,
                    "matrixErrorCode": "M_FORBIDDEN",
                    "httpStatusCode": 403,
                    "message": "Forbidden",
                }),
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_TOO_LARGE".to_owned(),
                    code: Some("413".to_owned()),
                    msg: "Upload is too large".to_owned(),
                },
                json!({
                    "kind": "MatrixApi",
                    "code": "MatrixTooLarge",
                    "matrixErrorCode": "M_TOO_LARGE",
                    "httpStatusCode": 413,
                    "message": "Upload is too large",
                }),
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_UNKNOWN".to_owned(),
                    code: Some("not-a-status".to_owned()),
                    msg: "Unknown failure".to_owned(),
                },
                json!({
                    "kind": "MatrixApi",
                    "code": null,
                    "matrixErrorCode": "M_UNKNOWN",
                    "httpStatusCode": null,
                    "message": "Unknown failure",
                }),
            ),
            (
                CoreError::media_too_large(50, 75, "Maximum upload size exceeded"),
                json!({
                    "kind": "MatrixApi",
                    "code": "MatrixTooLarge",
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Maximum upload size exceeded",
                }),
            ),
            (
                CoreError::session_invalidated(false, "Session expired"),
                json!({
                    "kind": "SessionInvalidated",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Session expired",
                }),
            ),
            (
                CoreError::session_invalidated(true, "Soft logout required"),
                json!({
                    "kind": "SessionInvalidated",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Soft logout required",
                }),
            ),
            (
                CoreError::Crypto("Unable to decrypt: olm session key xyz".to_owned()),
                json!({
                    "kind": "Crypto",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Encryption operation failed",
                }),
            ),
            (
                CoreError::PasswordReset(PasswordResetError::TokenValidation {
                    status: matrix_sdk::reqwest::StatusCode::FORBIDDEN,
                    body: "secret upstream html body".to_owned(),
                }),
                json!({
                    "kind": "Other",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Password reset token validation failed (HTTP 403 Forbidden)",
                }),
            ),
            (
                CoreError::PasswordChange(PasswordChangeError::VerificationLogin {
                    source: matrix_sdk::Error::UnknownError(Box::new(std::io::Error::other(
                        "secret sdk detail",
                    ))),
                }),
                json!({
                    "kind": "Other",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Password change was accepted by the homeserver, but Tungstn could not sign in with the new password.",
                }),
            ),
            (
                crypto_store_mismatch_error(),
                json!({
                    "kind": "Crypto",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "the account in the store doesn't match the account in the constructor: expected @expected:example.org:EXPECTED, got @actual:example.org:ACTUAL",
                }),
            ),
            (
                CoreError::Storage(rusqlite::Error::InvalidQuery),
                json!({
                    "kind": "Storage",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Local storage operation failed",
                }),
            ),
            (
                CoreError::StorageProtection(
                    tungstn_core::error::StorageProtectionError::ProfileLocked,
                ),
                json!({
                    "kind": "Storage",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Local storage operation failed",
                }),
            ),
            (
                CoreError::Network("Homeserver unavailable".to_owned()),
                json!({
                    "kind": "Network",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Homeserver unavailable",
                }),
            ),
            (
                CoreError::Timeout("Room preview timed out".to_owned()),
                json!({
                    "kind": "Timeout",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Room preview timed out",
                }),
            ),
            (
                CoreError::RoomJoinCancelled,
                json!({
                    "kind": "Other",
                    "code": "RoomJoinCancelled",
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Join cancelled.",
                }),
            ),
            (
                CoreError::Io(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Permission denied",
                )),
                json!({
                    "kind": "Io",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Local I/O operation failed",
                }),
            ),
            (
                CoreError::VoipExternalFocusConsentRequired {
                    focus_origin: "https://livekit-jwt.call.matrix.org".to_owned(),
                },
                json!({
                    "kind": "Other",
                    "code": "VoipExternalFocusConsentRequired",
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "External voice server requires approval before joining: https://livekit-jwt.call.matrix.org",
                }),
            ),
            (
                CoreError::InvalidPowerLevelTag(
                    tungstn_core::error::PowerLevelTagError::DuplicateLevel { level: 25 },
                ),
                json!({
                    "kind": "InvalidArguments",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Duplicate power level tag for level 25",
                }),
            ),
            (
                CoreError::InvalidPowerLevelTag(tungstn_core::error::PowerLevelTagError::Forbidden),
                json!({
                    "kind": "Other",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "You cannot edit room role names",
                }),
            ),
            (
                CoreError::InvalidPowerLevelTag(
                    tungstn_core::error::PowerLevelTagError::IconTooLarge {
                        max: 8 * 1024 * 1024,
                        current: 8 * 1024 * 1024 + 1,
                    },
                ),
                json!({
                    "kind": "InvalidArguments",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Role icon images cannot exceed 8 MiB",
                }),
            ),
            (
                CoreError::EmoticonTooLarge {
                    max: 8 * 1024 * 1024,
                    current: 8 * 1024 * 1024 + 1,
                },
                json!({
                    "kind": "InvalidArguments",
                    "code": "EmoticonTooLarge",
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Emoji and sticker images cannot exceed 8 MiB",
                }),
            ),
            (
                CoreError::VoipJoinPermissionDenied,
                json!({
                    "kind": "Other",
                    "code": "VoipJoinPermissionDenied",
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "You do not have permission to join voice in this room",
                }),
            ),
            (
                CoreError::msg("Opaque internal failure"),
                json!({
                    "kind": "Other",
                    "code": null,
                    "matrixErrorCode": null,
                    "httpStatusCode": null,
                    "message": "Operation failed",
                }),
            ),
        ];

        for (error, expected) in cases {
            assert_projection(error, expected);
        }
    }

    #[test]
    fn session_projection_intentionally_omits_soft_logout_state() {
        let hard_logout = serde_json::to_value(project_core_error(CoreError::session_invalidated(
            false, "same",
        )))
        .expect("hard-logout error should serialize");
        let soft_logout = serde_json::to_value(project_core_error(CoreError::session_invalidated(
            true, "same",
        )))
        .expect("soft-logout error should serialize");

        assert_eq!(hard_logout, soft_logout);
        assert_eq!(hard_logout.get("softLogout"), None);
    }

    #[test]
    fn soundboard_download_http_statuses_project_not_found_and_upstream_errors() {
        assert_projection(
            CoreError::MatrixApi {
                kind: "M_NOT_FOUND".to_owned(),
                code: Some("404".to_owned()),
                msg: "Soundboard audio not found on homeserver (HTTP 404)".to_owned(),
            },
            json!({
                "kind": "MatrixApi",
                "code": null,
                "matrixErrorCode": "M_NOT_FOUND",
                "httpStatusCode": 404,
                "message": "Soundboard audio not found on homeserver (HTTP 404)",
            }),
        );

        for status in [500_u16, 503_u16] {
            let projected = project_core_error(CoreError::MatrixApi {
                kind: "M_UNKNOWN".to_owned(),
                code: Some(status.to_string()),
                msg: format!("Soundboard download failed with status {status}"),
            });
            assert_eq!(projected.http_status_code, Some(status));
            assert_eq!(projected.code, None);
            assert_eq!(projected.matrix_error_code.as_deref(), Some("M_UNKNOWN"));
        }
    }
}
