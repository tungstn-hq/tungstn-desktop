use serde::{Deserialize, Serialize};

mod qr;
pub use qr::{
    QrLoginAttempt, QrLoginContinuation, QrLoginFailure, QrLoginOutcome, QrLoginProgress,
};

/// Accounts available after startup and whether saved accounts still need a restore attempt.
#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SessionRestoreReport {
    pub client_ids: Vec<String>,
    pub needs_retry: bool,
    #[serde(default)]
    pub soft_logout_client_ids: Vec<String>,
}

/// Information about a homeserver after probing.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct HomeserverInfo {
    pub url: String,
    /// Account domain used for discovery, distinct from the resolved API URL.
    #[serde(default)]
    pub server_name: Option<String>,
    /// A full Matrix ID supplied by the user, never inferred from an email.
    #[serde(default)]
    pub login_hint: Option<String>,
    pub supports_password_login: bool,
    pub supports_sso: bool,
    pub sso_oauth_aware_preferred: bool,
    pub sso_flows: Vec<SsoFlow>,
    /// Native browser login is available only with a configured client and SDK metadata.
    #[serde(default)]
    pub oauth: Option<OAuthCapabilities>,
    pub sliding_sync_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct OAuthCapabilities {
    pub supports_signup: bool,
}

/// Registration does not issue a device. Sign in with the returned canonical Matrix ID.
#[derive(Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TokenRegistrationResult {
    Created {
        user_id: String,
    },
    Failed {
        reason: TokenRegistrationFailure,
        /// Resume this UIA session when retrying the same account details.
        session: Option<String>,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TokenRegistrationFailure {
    TokenRejected,
    UsernameTaken,
    InvalidUsername,
    WeakPassword,
    RateLimited,
    Unsupported,
    Other,
}

/// Ephemeral browser handoff; contains neither tokens nor the PKCE verifier.
#[derive(Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct OAuthAuthorization {
    pub authorization_url: String,
    pub state: String,
    pub issuer: String,
}

/// An SSO login flow option.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SsoFlow {
    pub id: String,
    pub name: String,
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub enum LoginResult {
    Success {
        client_id: String,
    },
    Cancelled,
    AlreadyLoggedIn {
        client_id: String,
    },
    /// An unused sign-in device could not be revoked. No candidate credentials are retained.
    SsoCleanupFailed {
        user_id: String,
        device_id: String,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct PasswordResetEmailResult {
    pub sid: String,
    pub submit_url: Option<String>,
}

/// Explicit logout has retired the runtime. Remote and local cleanup are independent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct LogoutOutcome {
    pub client_id: String,
    pub user_id: String,
    pub device_id: String,
    #[serde(default)]
    pub automatic_restore_blocked: bool,
    #[serde(default)]
    pub server_revocation: LogoutServerRevocation,
    #[serde(default)]
    pub local_credentials: LogoutLocalCleanup,
    #[serde(default)]
    pub local_store: LogoutLocalCleanup,
}

#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum LogoutServerRevocation {
    Revoked,
    #[default]
    #[serde(other)]
    Unconfirmed,
}

#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum LogoutLocalCleanup {
    Complete,
    Incomplete,
    #[default]
    #[serde(other)]
    Unknown,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_probe_results_do_not_invent_account_information() {
        let info: HomeserverInfo = serde_json::from_value(serde_json::json!({
            "url": "https://example.org/", "supports_password_login": true,
            "supports_sso": false, "sso_oauth_aware_preferred": false,
            "sso_flows": [], "sliding_sync_available": false
        }))
        .expect("old homeserver response");
        assert!(info.server_name.is_none());
        assert!(info.login_hint.is_none());
        assert!(info.oauth.is_none());
    }

    #[test]
    fn logout_missing_and_unknown_cleanup_never_claim_success() {
        let base = serde_json::json!({ "client_id": "alice", "user_id": "@alice:example.org", "device_id": "DEVICE" });
        let missing: LogoutOutcome = serde_json::from_value(base.clone()).expect("old outcome");
        assert_eq!(
            missing.server_revocation,
            LogoutServerRevocation::Unconfirmed
        );
        assert_eq!(missing.local_credentials, LogoutLocalCleanup::Unknown);
        assert_eq!(missing.local_store, LogoutLocalCleanup::Unknown);
        let mut future = base;
        future["server_revocation"] = "future-state".into();
        future["local_credentials"] = "future-state".into();
        future["local_store"] = "future-state".into();
        assert_eq!(
            serde_json::from_value::<LogoutOutcome>(future).expect("future outcome"),
            missing
        );
    }
}
