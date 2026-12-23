//! Command-boundary error projection and diagnostic logging.

use tungstn_core::error::CoreError;

use crate::error::{CommandError, project_core_error};

struct ErrorProjection<'a> {
    log_message: &'a str,
    user_message: &'a str,
}

impl<'a> ErrorProjection<'a> {
    const fn redacted(message: &'a str) -> Self {
        Self {
            log_message: message,
            user_message: message,
        }
    }

    const fn with_public_message(log_message: &'a str, user_message: &'a str) -> Self {
        Self {
            log_message,
            user_message,
        }
    }

    fn project(self, error: CoreError) -> CommandError {
        self.project_with_redaction(error, !cfg!(debug_assertions))
    }

    fn project_with_redaction(self, error: CoreError, redact_logs: bool) -> CommandError {
        if redact_logs {
            return self.project_redacted(error);
        }
        tracing::error!("{}: {error:#}", self.log_message);
        let mut command_error = project_core_error(error);
        command_error.message = self.user_message.to_owned();
        command_error
    }

    fn project_redacted(self, error: CoreError) -> CommandError {
        let mut command_error = project_core_error(error);
        tracing::error!(
            error_kind = ?command_error.kind,
            error_code = ?command_error.code,
            matrix_error_code = ?command_error.matrix_error_code,
            http_status_code = ?command_error.http_status_code,
            "{}",
            self.log_message
        );
        command_error.message = self.user_message.to_owned();
        command_error
    }

    fn project_expected_remote_lookup(self, error: CoreError) -> CommandError {
        let is_expected_non_api = matches!(
            error,
            CoreError::ProfileRateLimited { .. }
                | CoreError::MatrixRateLimited { .. }
                | CoreError::Network(_)
                | CoreError::Timeout(_)
        );
        let is_matrix_api = matches!(error, CoreError::MatrixApi { .. });
        let mut command_error = project_core_error(error);
        let is_expected = is_expected_non_api
            || (is_matrix_api
                && matches!(
                    command_error.http_status_code,
                    Some(403 | 404 | 429 | 502 | 503 | 504)
                ));
        if is_expected {
            tracing::debug!(
                error_kind = ?command_error.kind,
                error_code = ?command_error.code,
                matrix_error_code = ?command_error.matrix_error_code,
                http_status_code = ?command_error.http_status_code,
                "{}",
                self.log_message
            );
        } else {
            tracing::error!(
                error_kind = ?command_error.kind,
                error_code = ?command_error.code,
                matrix_error_code = ?command_error.matrix_error_code,
                http_status_code = ?command_error.http_status_code,
                "{}",
                self.log_message
            );
        }
        command_error.message = self.user_message.to_owned();
        command_error
    }
}

pub(in crate::commands) fn map_command_error(
    error: CoreError,
    log_message: &str,
    user_message: &str,
) -> CommandError {
    ErrorProjection::with_public_message(log_message, user_message).project(error)
}

pub(in crate::commands) fn map_soundboard_error(
    error: CoreError,
    log_message: &str,
    fallback_message: &str,
) -> CommandError {
    match error {
        CoreError::Soundboard { .. } | CoreError::InvalidInput(_) => project_core_error(error),
        other => map_command_error(other, log_message, fallback_message),
    }
}

pub(in crate::commands) fn map_emoticon_error(
    error: CoreError,
    log_message: &str,
    fallback_message: &str,
) -> CommandError {
    match error {
        CoreError::EmoticonTooLarge { .. } | CoreError::ImagePreparation(_) => {
            let command_error = project_core_error(error);
            if cfg!(debug_assertions) {
                tracing::error!("{log_message}: {}", command_error.message);
            } else {
                tracing::error!(
                    error_kind = ?command_error.kind,
                    error_code = ?command_error.code,
                    "{log_message}"
                );
            }
            command_error
        }
        other => map_command_error(other, log_message, fallback_message),
    }
}

pub(in crate::commands) fn log_command_error(
    context: &str,
    error: &(impl std::fmt::Display + ?Sized),
) {
    if cfg!(debug_assertions) {
        tracing::error!("{context}: {error:#}");
    } else {
        tracing::error!("{context}");
    }
}

pub(in crate::commands) fn log_command_warn(
    context: &str,
    error: &(impl std::fmt::Display + ?Sized),
) {
    if cfg!(debug_assertions) {
        tracing::warn!("{context}: {error:#}");
    } else {
        tracing::warn!("{context}");
    }
}

pub(in crate::commands) fn sanitize_err(
    context: &'static str,
) -> impl FnOnce(CoreError) -> CommandError {
    move |error| ErrorProjection::redacted(context).project_redacted(error)
}

pub(in crate::commands) fn sanitize_expected_remote_lookup_err(
    context: &'static str,
) -> impl FnOnce(CoreError) -> CommandError {
    move |error| ErrorProjection::redacted(context).project_expected_remote_lookup(error)
}

#[cfg(test)]
mod projection_contracts {
    use std::{
        io::{self, Write},
        sync::{Arc, Mutex},
    };

    use tracing_subscriber::fmt::MakeWriter;
    use tungstn_ipc_types::CommandErrorCode;

    use super::*;
    use crate::error::ErrorKind;

    #[derive(Clone, Default)]
    struct CapturedLogs(Arc<Mutex<Vec<u8>>>);

    struct CapturedWriter(Arc<Mutex<Vec<u8>>>);

    impl Write for CapturedWriter {
        fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
            self.0.lock().expect("capture tracing output").write(buffer)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl<'writer> MakeWriter<'writer> for CapturedLogs {
        type Writer = CapturedWriter;

        fn make_writer(&'writer self) -> Self::Writer {
            CapturedWriter(self.0.clone())
        }
    }

    fn capture_logs_at_level<T>(level: tracing::Level, action: impl FnOnce() -> T) -> (T, String) {
        // Other test threads may register the same callsite before this scoped capture.
        tungstn_core::init_logging();
        let logs = CapturedLogs::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_target(false)
            .with_max_level(level)
            .with_writer(logs.clone())
            .finish();
        let result = tracing::subscriber::with_default(subscriber, action);
        let output =
            String::from_utf8(logs.0.lock().expect("read captured tracing output").clone())
                .expect("tracing output is UTF-8");
        (result, output)
    }

    fn capture_error_log<T>(action: impl FnOnce() -> T) -> (T, String) {
        capture_logs_at_level(tracing::Level::ERROR, action)
    }

    #[test]
    fn map_command_error_replaces_only_the_public_message() {
        let projected = map_command_error(
            CoreError::MatrixApi {
                kind: "M_TOO_LARGE".to_owned(),
                code: Some("413".to_owned()),
                msg: "Sensitive server detail".to_owned(),
            },
            "internal log context",
            "Upload failed",
        );

        assert!(matches!(projected.kind, ErrorKind::MatrixApi));
        assert!(matches!(
            projected.code,
            Some(CommandErrorCode::MatrixTooLarge)
        ));
        assert_eq!(projected.matrix_error_code.as_deref(), Some("M_TOO_LARGE"));
        assert_eq!(projected.http_status_code, Some(413));
        assert_eq!(projected.message, "Upload failed");
    }

    #[test]
    fn map_soundboard_error_preserves_typed_soundboard_code_and_message() {
        let disabled = map_soundboard_error(
            CoreError::soundboard(
                tungstn_core::error::SoundboardErrorCode::PolicyDisabled,
                "Soundboard is disabled in this room",
            ),
            "trigger_room_voice_soundboard failed",
            "Fallback error",
        );
        assert_eq!(
            disabled.code,
            Some(CommandErrorCode::SoundboardPolicyDisabled)
        );
        assert_eq!(disabled.retry_after_ms, None);
        assert_eq!(disabled.message, "Soundboard is disabled in this room");

        let fallback = map_soundboard_error(
            CoreError::Other(anyhow::Error::msg("internal secret detail")),
            "trigger_room_voice_soundboard failed",
            "Failed to trigger soundboard clip",
        );
        assert_eq!(fallback.code, None);
        assert_eq!(fallback.message, "Failed to trigger soundboard clip");

        let invalid_input = map_soundboard_error(
            CoreError::InvalidInput("Invalid Matrix user ID: bad".to_owned()),
            "share_personal_soundboard_pack failed",
            "Failed to share pack",
        );
        assert!(matches!(invalid_input.kind, ErrorKind::InvalidArguments));
        assert_eq!(invalid_input.message, "Invalid Matrix user ID: bad");
    }

    #[test]
    fn map_emoticon_error_preserves_size_and_image_prep_errors_and_redacts_others() {
        let too_large = map_emoticon_error(
            CoreError::EmoticonTooLarge {
                max: 8 * 1024 * 1024,
                current: 9 * 1024 * 1024,
            },
            "Failed to create emoji",
            "Fallback emoji error",
        );
        assert!(matches!(too_large.kind, ErrorKind::InvalidArguments));
        assert_eq!(too_large.code, Some(CommandErrorCode::EmoticonTooLarge));
        assert_eq!(
            too_large.message,
            "Emoji and sticker images cannot exceed 8 MiB"
        );

        let fallback = map_emoticon_error(
            CoreError::Other(anyhow::Error::msg("internal detail")),
            "Failed to create emoji",
            "Failed to create emoji",
        );
        assert_eq!(fallback.code, None);
        assert_eq!(fallback.message, "Failed to create emoji");
    }

    #[test]
    fn sanitize_err_redacts_the_cause_without_losing_classification() {
        let projected = sanitize_err("Failed to update room")(CoreError::MatrixApi {
            kind: "M_TOO_LARGE".to_owned(),
            code: Some("413".to_owned()),
            msg: "Sensitive server detail".to_owned(),
        });

        assert!(matches!(projected.kind, ErrorKind::MatrixApi));
        assert!(matches!(
            projected.code,
            Some(CommandErrorCode::MatrixTooLarge)
        ));
        assert_eq!(projected.matrix_error_code.as_deref(), Some("M_TOO_LARGE"));
        assert_eq!(projected.http_status_code, Some(413));
        assert_eq!(projected.message, "Failed to update room");
    }

    #[test]
    fn recovery_input_classification_survives_redaction() {
        use tungstn_core::verification::VerificationError;

        let projected = sanitize_err("Recovery failed")(CoreError::Verification(
            VerificationError::InvalidRecoveryKey,
        ));
        assert_eq!(projected.code, Some(CommandErrorCode::InvalidRecoveryKey));
        assert_eq!(projected.message, "Recovery failed");
        let service = sanitize_err("Recovery failed")(CoreError::Verification(
            VerificationError::RecoveryFailed,
        ));
        assert_eq!(service.code, None);
    }

    #[test]
    fn auth_redaction_keeps_causal_diagnostics_out_of_errors_and_logs() {
        const SECRET_CONTEXT: &str = "homeserver rejected access_token=outer-secret";
        const SECRET_CAUSE: &str = "access_token=inner-secret";

        let (projected, logs) = capture_error_log(|| {
            sanitize_err("Login failed")(CoreError::Other(
                anyhow::Error::msg(SECRET_CAUSE).context(SECRET_CONTEXT),
            ))
        });
        let public_error = serde_json::to_string(&projected).expect("serialize projected error");

        assert_eq!(projected.message, "Login failed");
        assert!(!public_error.contains(SECRET_CONTEXT));
        assert!(!public_error.contains(SECRET_CAUSE));
        assert!(logs.contains("Login failed"));
        assert!(!logs.contains(SECRET_CONTEXT));
        assert!(!logs.contains(SECRET_CAUSE));
    }

    #[test]
    fn session_redaction_separates_public_wording_from_causal_log_context() {
        const SECRET_CONTEXT: &str = "session-store=/private/session.json";
        const SECRET_CAUSE: &str = "database-key=inner-secret";

        let (projected, logs) = capture_error_log(|| {
            map_command_error(
                CoreError::Other(anyhow::Error::msg(SECRET_CAUSE).context(SECRET_CONTEXT)),
                "Failed to restore persisted session",
                "Session restore failed",
            )
        });
        let public_error = serde_json::to_string(&projected).expect("serialize projected error");

        assert_eq!(projected.message, "Session restore failed");
        assert!(!public_error.contains(SECRET_CONTEXT));
        assert!(!public_error.contains(SECRET_CAUSE));
        assert!(logs.contains("Failed to restore persisted session"));
        assert!(!logs.contains("Session restore failed"));
        assert!(logs.contains(SECRET_CONTEXT));
        assert!(logs.contains(SECRET_CAUSE));
    }

    #[test]
    fn release_redaction_keeps_secret_causes_out_of_errors_and_logs() {
        const SECRET_CONTEXT: &str = "https://hs.internal/_matrix/media/v3/download?token=secret";
        const SECRET_CAUSE: &str = "database-key=inner-secret";

        let (projected, logs) = capture_error_log(|| {
            ErrorProjection::with_public_message(
                "Failed to restore persisted session",
                "Session restore failed",
            )
            .project_with_redaction(
                CoreError::Other(anyhow::Error::msg(SECRET_CAUSE).context(SECRET_CONTEXT)),
                true,
            )
        });
        let public_error = serde_json::to_string(&projected).expect("serialize projected error");

        assert_eq!(projected.message, "Session restore failed");
        assert!(!public_error.contains(SECRET_CONTEXT));
        assert!(!public_error.contains(SECRET_CAUSE));
        assert!(logs.contains("Failed to restore persisted session"));
        assert!(!logs.contains(SECRET_CONTEXT));
        assert!(!logs.contains(SECRET_CAUSE));
    }

    #[test]
    fn expected_remote_lookup_errors_log_at_debug_and_preserve_redacted_wire_payload() {
        const SECRET_DETAIL: &str =
            "https://remote.example/_matrix/client/v3/profile/@secret:remote.example?token=abc";

        let expected_cases = [
            (
                CoreError::ProfileRateLimited {
                    retry_after_ms: 90_000,
                },
                ErrorKind::MatrixApi,
                Some("M_LIMIT_EXCEEDED"),
                Some(429_u16),
                Some(90_000_u64),
            ),
            (
                CoreError::Network(format!("Request timed out {SECRET_DETAIL}")),
                ErrorKind::Network,
                None,
                None,
                None,
            ),
            (
                CoreError::Timeout(format!("Room preview timed out {SECRET_DETAIL}")),
                ErrorKind::Timeout,
                None,
                None,
                None,
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_FORBIDDEN".to_owned(),
                    code: Some("403".to_owned()),
                    msg: SECRET_DETAIL.to_owned(),
                },
                ErrorKind::MatrixApi,
                Some("M_FORBIDDEN"),
                Some(403),
                None,
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_NOT_FOUND".to_owned(),
                    code: Some("404".to_owned()),
                    msg: SECRET_DETAIL.to_owned(),
                },
                ErrorKind::MatrixApi,
                Some("M_NOT_FOUND"),
                Some(404),
                None,
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_LIMIT_EXCEEDED".to_owned(),
                    code: Some("429".to_owned()),
                    msg: SECRET_DETAIL.to_owned(),
                },
                ErrorKind::MatrixApi,
                Some("M_LIMIT_EXCEEDED"),
                Some(429),
                None,
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_UNKNOWN".to_owned(),
                    code: Some("502".to_owned()),
                    msg: SECRET_DETAIL.to_owned(),
                },
                ErrorKind::MatrixApi,
                Some("M_UNKNOWN"),
                Some(502),
                None,
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_UNKNOWN".to_owned(),
                    code: Some("503".to_owned()),
                    msg: SECRET_DETAIL.to_owned(),
                },
                ErrorKind::MatrixApi,
                Some("M_UNKNOWN"),
                Some(503),
                None,
            ),
            (
                CoreError::MatrixApi {
                    kind: "M_UNKNOWN".to_owned(),
                    code: Some("504".to_owned()),
                    msg: SECRET_DETAIL.to_owned(),
                },
                ErrorKind::MatrixApi,
                Some("M_UNKNOWN"),
                Some(504),
                None,
            ),
        ];

        for (error, expected_kind, expected_matrix_code, expected_status, expected_retry_after) in
            expected_cases
        {
            let (projected, logs) = capture_logs_at_level(tracing::Level::DEBUG, || {
                sanitize_expected_remote_lookup_err("Failed to load user profile")(error)
            });
            let serialized = serde_json::to_string(&projected).expect("serialize error");

            assert_eq!(
                std::mem::discriminant(&projected.kind),
                std::mem::discriminant(&expected_kind)
            );
            assert_eq!(projected.matrix_error_code.as_deref(), expected_matrix_code);
            assert_eq!(projected.http_status_code, expected_status);
            assert_eq!(projected.retry_after_ms, expected_retry_after);
            assert_eq!(projected.message, "Failed to load user profile");
            assert!(!serialized.contains(SECRET_DETAIL));
            assert!(
                logs.contains("DEBUG") && logs.contains("Failed to load user profile"),
                "expected DEBUG log, got: {logs}"
            );
            assert!(
                !logs.contains("ERROR"),
                "did not expect ERROR log, got: {logs}"
            );
            assert!(!logs.contains(SECRET_DETAIL), "logs leaked secret: {logs}");
        }
    }

    #[test]
    fn unexpected_remote_lookup_errors_still_log_at_error_and_redact_details() {
        const SECRET_DETAIL: &str = "internal-secret-token=xyz";

        let unexpected_cases = [
            CoreError::ClientNotFound(SECRET_DETAIL.to_owned()),
            CoreError::session_invalidated(false, SECRET_DETAIL),
            CoreError::InvalidInput(SECRET_DETAIL.to_owned()),
            CoreError::Storage(rusqlite::Error::InvalidQuery),
            CoreError::Crypto(SECRET_DETAIL.to_owned()),
            CoreError::Io(std::io::Error::other(SECRET_DETAIL)),
            CoreError::Other(anyhow::Error::msg(SECRET_DETAIL)),
            CoreError::MatrixApi {
                kind: "M_BAD_JSON".to_owned(),
                code: Some("400".to_owned()),
                msg: SECRET_DETAIL.to_owned(),
            },
            CoreError::MatrixApi {
                kind: "M_UNAUTHORIZED".to_owned(),
                code: Some("401".to_owned()),
                msg: SECRET_DETAIL.to_owned(),
            },
            CoreError::MatrixApi {
                kind: "M_UNKNOWN".to_owned(),
                code: Some("500".to_owned()),
                msg: SECRET_DETAIL.to_owned(),
            },
        ];

        for error in unexpected_cases {
            let (projected, logs) = capture_logs_at_level(tracing::Level::DEBUG, || {
                sanitize_expected_remote_lookup_err("Failed to load user profile")(error)
            });
            let serialized = serde_json::to_string(&projected).expect("serialize error");

            assert_eq!(projected.message, "Failed to load user profile");
            assert!(!serialized.contains(SECRET_DETAIL));
            assert!(
                logs.contains("ERROR") && logs.contains("Failed to load user profile"),
                "expected ERROR log, got: {logs}"
            );
            assert!(!logs.contains(SECRET_DETAIL), "logs leaked secret: {logs}");
        }
    }
}
