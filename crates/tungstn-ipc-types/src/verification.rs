//! Verification, cross-signing, recovery, and encryption wire types.

use serde::{Deserialize, Serialize};

/// SDK verification state for one of the account's device sessions.
///
/// `Unknown` is intentionally distinct from `Unverified`: the SDK has not
/// loaded enough identity/device-key data to make a trust decision yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeviceVerificationState {
    Unknown,
    Verified,
    Unverified,
}

/// SDK-owned cross-signing trust state for a Matrix user identity.
///
/// `Unknown` means the SDK has no identity for the user. A verification
/// violation is kept distinct from an identity that has never been verified so
/// clients do not hide a previously trusted identity change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UserIdentityVerificationState {
    Unknown,
    Unverified,
    Verified,
    VerificationViolation,
}

/// Summary of a logged-in device/session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct DeviceInfo {
    pub device_id: String,
    pub display_name: Option<String>,
    pub last_seen_ip: Option<String>,
    pub last_seen_ts: Option<u64>,
    pub verification_state: DeviceVerificationState,
    pub is_current: bool,
}

/// One SDK-local device trust override that suppresses an unsigned-session warning.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct IgnoredDeviceTrustOverride {
    pub user_id: String,
    pub device_id: String,
    pub display_name: Option<String>,
}

/// Availability of the account's private cross-signing keys in this SDK store.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CrossSigningPrivateKeyState {
    Missing,
    Partial,
    Complete,
}

/// SDK recovery state projected without frontend string parsing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SecurityRecoveryState {
    Unknown,
    Enabled,
    Disabled,
    Incomplete,
}

/// SDK key-backup lifecycle projected without collapsing transitional states.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SecurityBackupState {
    Unknown,
    Creating,
    Enabling,
    Resuming,
    Enabled,
    Downloading,
    Disabling,
}

/// Whether a key-backup version could be resolved on the homeserver.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RemoteBackupState {
    Unknown,
    Absent,
    Present,
}

/// Next safe recovery operation, derived in core from current SDK/server state.
/// This is a presentation hint; mutations recheck their preconditions.
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum RecoverySetupCapability {
    CreateKey,
    ChangeKey,
    Recover,
    VerifyDevice,
    ReconnectBackup,
    #[default]
    #[serde(other)]
    Unavailable,
}

/// Current SDK-owned security state for an authenticated session.
///
/// Device verification, cross-signing key availability, recovery, and room-key
/// backup are separate domains. Keeping them separate prevents the renderer
/// from treating one as proof of another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SecurityState {
    pub device_verification: DeviceVerificationState,
    pub can_verify_with_another_device: bool,
    pub cross_signing_identity_exists: bool,
    pub cross_signing_private_keys: CrossSigningPrivateKeyState,
    pub recovery: SecurityRecoveryState,
    pub backup: SecurityBackupState,
    pub remote_backup: RemoteBackupState,
    #[serde(default)]
    pub recovery_setup: RecoverySetupCapability,
    /// Non-secret Secret Storage key identifier for per-setup UX progress.
    /// Missing/unknown identifiers must never stand in for a saved key or trust.
    #[serde(default)]
    pub recovery_key_id: Option<String>,
}

/// One UIA flow returned by the homeserver.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct CrossSigningAuthFlow {
    pub stages: Vec<String>,
}

/// UIA rejection details from the homeserver.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct CrossSigningAuthError {
    pub kind: String,
    pub message: String,
}

/// Safe UIA data that the frontend needs to continue cross-signing setup.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct CrossSigningAuthRequired {
    pub session: Option<String>,
    pub flows: Vec<CrossSigningAuthFlow>,
    pub completed: Vec<String>,
    pub auth_error: Option<CrossSigningAuthError>,
    pub supports_password: bool,
    pub supports_sso: bool,
    pub supports_oauth: bool,
}

/// A newly generated Matrix recovery key.
///
/// The SDK returns this value only from an explicit enable/change operation.
/// It cannot be fetched again after the flow is dismissed.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RecoveryKeyCreationResult {
    pub recovery_key: String,
    /// Public setup ID validated by the SDK against this exact key. Missing
    /// metadata must not cause the client to discard a successfully created key.
    #[serde(default)]
    pub recovery_key_id: Option<String>,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub homeserver_url: Option<String>,
}

/// Result of resetting an unusable encrypted identity.
///
/// Recovery remains disabled after `Complete`. Creating a new recovery key is a
/// separate explicit user action, matching Matrix SDK and Element X behavior.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum IdentityResetResult {
    Complete,
    AuthRequired {
        auth: CrossSigningAuthRequired,
    },
    OauthRequired {
        approval_url: String,
        session: Option<String>,
    },
}

/// Result of restoring room keys for a single room from server-side backup.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomKeyBackupRestoreResult {
    pub room_id: String,
    pub backup_enabled: bool,
    pub backup_exists_on_server: bool,
    pub sessions_imported: usize,
}

/// Read-only diagnostics for a single unable-to-decrypt timeline event.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct UnableToDecryptDiagnostics {
    pub client_id: String,
    pub own_user_id: Option<String>,
    pub room_id: String,
    pub event_id: String,
    pub recovery_state: SecurityRecoveryState,
    pub backup_enabled: bool,
    pub backup_exists_on_server: Option<bool>,
    pub backup_error: Option<String>,
    pub event_cache_path_exists: bool,
    pub crypto_store_path_exists: bool,
    pub event_cache: Option<UnableToDecryptEventCacheDiagnostics>,
    pub crypto_store: UnableToDecryptCryptoStoreDiagnostics,
    pub diagnosis: String,
    pub recommended_next_step: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct UnableToDecryptEventCacheDiagnostics {
    pub event_type: String,
    pub session_id: Option<String>,
    pub sender: Option<String>,
    pub sender_device_id: Option<String>,
    pub sender_key: Option<String>,
    pub timestamp: Option<u64>,
    pub membership: Option<String>,
    pub utd_reason: Option<String>,
    pub withheld_code: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, schemars::JsonSchema)]
pub struct UnableToDecryptCryptoStoreDiagnostics {
    pub inbound_group_session_exists: bool,
    pub room_inbound_group_session_count: usize,
    pub direct_withheld_info_exists: bool,
    pub received_room_key_bundle_count: usize,
    pub received_room_key_bundle_from_sender: bool,
    pub room_key_backup_marked_fully_downloaded: bool,
    pub sender_device_known: bool,
    pub sender_device_trust_state: Option<String>,
    pub sender_olm_session_count: usize,
    pub total_key_request_count: usize,
    pub matching_key_requests: Vec<UnableToDecryptKeyRequestDiagnostics>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct UnableToDecryptKeyRequestDiagnostics {
    pub request_id: String,
    pub sent_out: bool,
    pub request_recipient: Option<String>,
}

/// Complete lookup key for a Matrix verification flow.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VerificationFlowRef {
    pub other_user_id: String,
    pub flow_id: String,
}

/// Which side initiated a verification request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VerificationDirection {
    Incoming,
    Outgoing,
}

/// SDK-backed action that is currently valid for a verification session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VerificationAction {
    Accept,
    Confirm,
    Mismatch,
    Cancel,
}

/// SDK cancellation details safe to project across IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VerificationCancellation {
    pub code: String,
    pub reason: String,
    pub cancelled_by_us: bool,
}

/// Phase-specific SDK state for a verification session.
///
/// The tagged shape makes invalid cross-phase field combinations
/// unrepresentable in generated TypeScript. Actions are present only for
/// interactive phases and are projected from the live SDK handles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case", tag = "phase")]
pub enum VerificationSessionState {
    Requested {
        supported_methods: Vec<String>,
        available_actions: Vec<VerificationAction>,
    },
    Ready {
        supported_methods: Vec<String>,
        available_actions: Vec<VerificationAction>,
    },
    ComparingEmojis {
        emojis: Vec<SasEmoji>,
        confirmed_by_us: bool,
        available_actions: Vec<VerificationAction>,
    },
    Done,
    Cancelled {
        cancellation: VerificationCancellation,
    },
    Expired {
        cancellation: VerificationCancellation,
    },
    Failed {
        error: String,
    },
}

impl VerificationSessionState {
    pub fn phase_name(&self) -> &'static str {
        match self {
            Self::Requested { .. } => "requested",
            Self::Ready { .. } => "ready",
            Self::ComparingEmojis { .. } => "comparing_emojis",
            Self::Done => "done",
            Self::Cancelled { .. } => "cancelled",
            Self::Expired { .. } => "expired",
            Self::Failed { .. } => "failed",
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Done | Self::Cancelled { .. } | Self::Expired { .. } | Self::Failed { .. }
        )
    }

    pub fn allows(&self, action: VerificationAction) -> bool {
        match self {
            Self::Requested {
                available_actions, ..
            }
            | Self::Ready {
                available_actions, ..
            }
            | Self::ComparingEmojis {
                available_actions, ..
            } => available_actions.contains(&action),
            Self::Done | Self::Cancelled { .. } | Self::Expired { .. } | Self::Failed { .. } => {
                false
            }
        }
    }

    pub fn supported_methods(&self) -> &[String] {
        match self {
            Self::Requested {
                supported_methods, ..
            }
            | Self::Ready {
                supported_methods, ..
            } => supported_methods,
            Self::ComparingEmojis { .. }
            | Self::Done
            | Self::Cancelled { .. }
            | Self::Expired { .. }
            | Self::Failed { .. } => &[],
        }
    }
}

/// Durable, renderer-replayable view of one SDK verification flow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VerificationSession {
    pub client_id: String,
    pub flow: VerificationFlowRef,
    pub direction: VerificationDirection,
    pub other_device_id: Option<String>,
    pub is_self_verification: bool,
    pub room_id: Option<String>,
    pub event_id: Option<String>,
    pub state: VerificationSessionState,
    /// Monotonic insertion order within one authenticated runtime generation.
    pub sequence: u64,
}

impl VerificationSession {
    pub fn is_terminal(&self) -> bool {
        self.state.is_terminal()
    }

    pub fn allows(&self, action: VerificationAction) -> bool {
        self.state.allows(action)
    }
}

/// Compatibility state used by the legacy flow-state command.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VerificationFlowState {
    Pending,
    Done,
    Cancelled,
    NotFound,
}

/// A single SAS emoji for the verification step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SasEmoji {
    pub symbol: String,
    pub description: String,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        SasEmoji, UserIdentityVerificationState, VerificationAction, VerificationCancellation,
        VerificationDirection, VerificationFlowRef, VerificationFlowState,
        VerificationSessionState,
    };

    #[test]
    fn verification_flow_reference_round_trips_both_sdk_lookup_fields() {
        let flow = VerificationFlowRef {
            other_user_id: "@alice:example.org".to_owned(),
            flow_id: "$verification".to_owned(),
        };

        let value = serde_json::to_value(&flow).expect("verification flow serializes");
        assert_eq!(
            value,
            json!({
                "other_user_id": "@alice:example.org",
                "flow_id": "$verification"
            })
        );
        assert_eq!(
            serde_json::from_value::<VerificationFlowRef>(value)
                .expect("verification flow deserializes"),
            flow
        );
    }

    #[test]
    fn verification_flow_states_use_stable_snake_case_names() {
        for (state, expected) in [
            (VerificationFlowState::Pending, json!("pending")),
            (VerificationFlowState::Done, json!("done")),
            (VerificationFlowState::Cancelled, json!("cancelled")),
            (VerificationFlowState::NotFound, json!("not_found")),
        ] {
            assert_eq!(
                serde_json::to_value(state).expect("flow state serializes"),
                expected
            );
        }
    }

    #[test]
    fn user_identity_verification_states_preserve_sdk_distinctions() {
        for (state, expected) in [
            (UserIdentityVerificationState::Unknown, json!("unknown")),
            (
                UserIdentityVerificationState::Unverified,
                json!("unverified"),
            ),
            (UserIdentityVerificationState::Verified, json!("verified")),
            (
                UserIdentityVerificationState::VerificationViolation,
                json!("verification_violation"),
            ),
        ] {
            assert_eq!(
                serde_json::to_value(state).expect("identity state serializes"),
                expected
            );
        }
    }

    #[test]
    fn verification_lifecycle_enums_use_stable_snake_case_names() {
        assert_eq!(
            serde_json::to_value(VerificationDirection::Incoming).expect("direction serializes"),
            json!("incoming")
        );

        for (action, expected) in [
            (VerificationAction::Accept, json!("accept")),
            (VerificationAction::Confirm, json!("confirm")),
            (VerificationAction::Mismatch, json!("mismatch")),
            (VerificationAction::Cancel, json!("cancel")),
        ] {
            assert_eq!(
                serde_json::to_value(action).expect("verification action serializes"),
                expected
            );
        }
    }

    #[test]
    fn verification_session_state_is_phase_tagged_and_action_scoped() {
        let comparing = VerificationSessionState::ComparingEmojis {
            emojis: vec![SasEmoji {
                symbol: "🐶".to_owned(),
                description: "Dog".to_owned(),
            }],
            confirmed_by_us: false,
            available_actions: vec![
                VerificationAction::Confirm,
                VerificationAction::Mismatch,
                VerificationAction::Cancel,
            ],
        };
        assert_eq!(
            serde_json::to_value(&comparing).expect("comparison state serializes"),
            json!({
                "phase": "comparing_emojis",
                "emojis": [{ "symbol": "🐶", "description": "Dog" }],
                "confirmed_by_us": false,
                "available_actions": ["confirm", "mismatch", "cancel"],
            })
        );
        assert!(comparing.allows(VerificationAction::Confirm));
        assert!(!comparing.is_terminal());

        let expired = VerificationSessionState::Expired {
            cancellation: VerificationCancellation {
                code: "m.timeout".to_owned(),
                reason: "Timed out".to_owned(),
                cancelled_by_us: false,
            },
        };
        assert_eq!(
            serde_json::to_value(&expired).expect("expiry state serializes"),
            json!({
                "phase": "expired",
                "cancellation": {
                    "code": "m.timeout",
                    "reason": "Timed out",
                    "cancelled_by_us": false,
                },
            })
        );
        assert!(expired.is_terminal());
        assert!(!expired.allows(VerificationAction::Cancel));
    }
}
