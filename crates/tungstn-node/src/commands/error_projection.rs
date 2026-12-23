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

    fn capture_error_log<T>(action: impl FnOnce() -> T) -> (T, String) {
        // Other test threads may register the same callsite before this scoped capture.
        tungstn_core::init_logging();
        let logs = CapturedLogs::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_target(false)
            .with_max_level(tracing::Level::ERROR)
            .with_writer(logs.clone())
            .finish();
        let result = tracing::subscriber::with_default(subscriber, action);
        let output =
            String::from_utf8(logs.0.lock().expect("read captured tracing output").clone())
                .expect("tracing output is UTF-8");
        (result, output)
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
}
