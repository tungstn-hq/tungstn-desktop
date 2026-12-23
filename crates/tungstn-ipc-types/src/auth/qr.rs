use serde::{Deserialize, Serialize};

use super::LoginResult;

/// Sanitized task failures. SDK errors may contain tokens or protocol payloads.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum QrLoginFailure {
    UnsupportedRendezvous,
    Protocol,
    DeviceNotVerified,
    Storage,
    /// Preserve an existing saved device instead of replacing its crypto store.
    SavedSessionRequiresReauthentication,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Serialize, Deserialize, schemars::JsonSchema)]
pub struct QrLoginOutcome {
    pub result: std::result::Result<LoginResult, QrLoginFailure>,
    /// A durable non-secret marker allows local deletion to be retried.
    #[serde(default = "cleanup_unknown")]
    pub local_cleanup_pending: bool,
    /// Only true when this attempt started sync for its exact adopted session.
    /// Authentication remains successful if sync startup fails after commitment.
    #[serde(default)]
    pub sync_started: bool,
}

fn cleanup_unknown() -> bool {
    true
}

/// Ephemeral progress: never log or persist QR bytes or authorization codes.
#[derive(Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "stage", rename_all = "snake_case")]
pub enum QrLoginProgress {
    Starting,
    /// Raw SDK QR payload, for byte-mode QR encoding by the presentation layer.
    ShowingQr {
        bytes: Vec<u8>,
    },
    /// Enter the two-digit code displayed by the existing scanning device.
    ConfirmCode,
    WaitingForApproval {
        user_code: String,
    },
    ReceivingSecrets,
    Cancelling,
    Finished {
        outcome: QrLoginOutcome,
    },
    #[serde(other)]
    Unknown,
}

impl std::fmt::Debug for QrLoginProgress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Starting => "Starting",
            Self::ShowingQr { .. } => "ShowingQr([redacted])",
            Self::ConfirmCode => "ConfirmCode",
            Self::WaitingForApproval { .. } => "WaitingForApproval([redacted])",
            Self::ReceivingSecrets => "ReceivingSecrets",
            Self::Cancelling => "Cancelling",
            Self::Finished { .. } => "Finished",
            Self::Unknown => "Unknown",
        })
    }
}

/// A retained transport lease. Terminal outcomes remain until explicit release.
#[derive(Clone, Debug, Serialize, Deserialize, schemars::JsonSchema)]
pub struct QrLoginAttempt {
    pub attempt_id: String,
    pub progress: QrLoginProgress,
}

/// Fresh reconciliation of one retained attempt with its exact live session.
/// This does not assert device readiness or restart sync.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum QrLoginContinuation {
    Current {
        client_id: String,
        newly_signed_in: bool,
    },
    Unavailable,
    #[serde(other)]
    Unknown,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_progress_and_missing_cleanup_cannot_claim_success() {
        let progress: QrLoginProgress = serde_json::from_value(serde_json::json!({
            "stage": "future_stage", "data": {"future": true}
        }))
        .expect("future progress");
        assert!(matches!(progress, QrLoginProgress::Unknown));
        let outcome: QrLoginOutcome = serde_json::from_value(serde_json::json!({
            "result": {"Err": "future_failure"}
        }))
        .expect("future failure");
        assert_eq!(
            outcome.result.expect_err("failure"),
            QrLoginFailure::Unknown
        );
        assert!(outcome.local_cleanup_pending);
        assert!(!outcome.sync_started);
    }

    #[test]
    fn snapshots_transport_payloads_but_redact_diagnostics() {
        let snapshot = QrLoginAttempt {
            attempt_id: "attempt".into(),
            progress: QrLoginProgress::ShowingQr {
                bytes: vec![0, 255, 42],
            },
        };
        assert_eq!(
            serde_json::to_value(&snapshot).expect("QR snapshot"),
            serde_json::json!({
                "attempt_id": "attempt", "progress": {"stage": "showing_qr", "bytes": [0, 255, 42]}
            })
        );
        assert!(!format!("{snapshot:?}").contains("255"));
        let progress = QrLoginProgress::WaitingForApproval {
            user_code: "synthetic-code".into(),
        };
        assert!(!format!("{progress:?}").contains("synthetic-code"));
    }
}
