//! Private stdio completion receipt, emitted only after all QR workers drain.
//! Contains no attempt IDs, account metadata, QR bytes, or authorization codes.

use serde::Serialize;
use tungstn_ipc_types::{LoginResult, QrLoginAttempt, QrLoginProgress};

#[derive(Serialize)]
pub(crate) struct ShutdownReport {
    #[serde(rename = "type")]
    message_type: &'static str,
    version: u8,
    qr_drain_complete: bool,
    remote_cleanup_failed: bool,
    local_cleanup_pending: bool,
}

impl ShutdownReport {
    pub(crate) fn from_attempts(attempts: &[QrLoginAttempt]) -> Self {
        let mut report = Self {
            message_type: "shutdown",
            version: 1,
            qr_drain_complete: true,
            remote_cleanup_failed: false,
            local_cleanup_pending: false,
        };
        for attempt in attempts {
            match &attempt.progress {
                QrLoginProgress::Finished { outcome } => {
                    report.remote_cleanup_failed |=
                        matches!(outcome.result, Ok(LoginResult::SsoCleanupFailed { .. }));
                    report.local_cleanup_pending |= outcome.local_cleanup_pending;
                }
                _ => report.qr_drain_complete = false,
            }
        }
        report
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tungstn_ipc_types::{QrLoginFailure, QrLoginOutcome};

    fn attempt(progress: QrLoginProgress) -> QrLoginAttempt {
        QrLoginAttempt {
            attempt_id: "private-attempt-id".into(),
            progress,
        }
    }

    #[test]
    fn completed_drain_preserves_independent_cleanup_failures_without_metadata() {
        let attempts = [
            attempt(QrLoginProgress::Finished {
                outcome: QrLoginOutcome {
                    result: Ok(LoginResult::SsoCleanupFailed {
                        user_id: "private-account".into(),
                        device_id: "private-device".into(),
                    }),
                    local_cleanup_pending: false,
                    sync_started: false,
                },
            }),
            attempt(QrLoginProgress::Finished {
                outcome: QrLoginOutcome {
                    result: Err(QrLoginFailure::Storage),
                    local_cleanup_pending: true,
                    sync_started: false,
                },
            }),
        ];
        let report = serde_json::to_value(ShutdownReport::from_attempts(&attempts))
            .expect("shutdown report");
        assert_eq!(
            report,
            serde_json::json!({
                "type": "shutdown", "version": 1, "qr_drain_complete": true,
                "remote_cleanup_failed": true, "local_cleanup_pending": true,
            })
        );
    }

    #[test]
    fn empty_registry_is_complete_but_any_nonterminal_state_is_unknown() {
        assert!(ShutdownReport::from_attempts(&[]).qr_drain_complete);
        for progress in [
            QrLoginProgress::Unknown,
            QrLoginProgress::Cancelling,
            QrLoginProgress::ShowingQr {
                bytes: vec![42, 255],
            },
            QrLoginProgress::WaitingForApproval {
                user_code: "private-code".into(),
            },
        ] {
            let report = ShutdownReport::from_attempts(&[attempt(progress)]);
            assert!(!report.qr_drain_complete);
            assert!(
                !serde_json::to_string(&report)
                    .expect("report")
                    .contains("private")
            );
        }
    }
}
