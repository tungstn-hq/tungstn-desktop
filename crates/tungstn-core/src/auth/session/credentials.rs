//! On-disk authentication format and conversion to the SDK's session types.

use matrix_sdk::{
    AuthSession, Client, SessionMeta,
    authentication::{
        SessionTokens,
        matrix::MatrixSession,
        oauth::{ClientId, OAuthSession, UserSession},
    },
};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

use super::store::SessionStoreId;
use crate::error::{CoreError, Result};

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(in crate::auth) enum StoredAuthentication {
    #[default]
    Matrix,
    #[serde(rename = "oauth")]
    OAuth { client_id: String },
}

impl StoredAuthentication {
    fn is_matrix(&self) -> bool {
        matches!(self, Self::Matrix)
    }
}

/// Missing authentication metadata means a legacy Matrix session. Unknown modes
/// and malformed OAuth metadata must never fall back to Matrix authentication.
#[derive(Clone, Serialize, Deserialize)]
pub(in crate::auth) struct StoredSession {
    pub client_id: String,
    pub homeserver_url: String,
    pub user_id: String,
    pub device_id: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "StoredAuthentication::is_matrix")]
    pub authentication: StoredAuthentication,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_id: Option<SessionStoreId>,
    #[serde(default)]
    pub invalidated: bool,
    #[serde(default)]
    pub soft_logout: bool,
}

impl Drop for StoredSession {
    fn drop(&mut self) {
        self.access_token.zeroize();
        self.refresh_token.zeroize();
    }
}

impl ZeroizeOnDrop for StoredSession {}

impl std::fmt::Debug for StoredSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredSession")
            .field("client_id", &self.client_id)
            .field("authentication", &self.authentication)
            .field("invalidated", &self.invalidated)
            .field("soft_logout", &self.soft_logout)
            .finish_non_exhaustive()
    }
}

impl StoredSession {
    pub(in crate::auth) fn from_client(
        client_id: &str,
        client: &Client,
        store_id: Option<SessionStoreId>,
    ) -> Result<Self> {
        let session = client
            .session()
            .ok_or_else(|| CoreError::msg("The client has no authenticated session"))?;
        let (meta, tokens, authentication) = match session {
            AuthSession::Matrix(session) => {
                (session.meta, session.tokens, StoredAuthentication::Matrix)
            }
            AuthSession::OAuth(session) => (
                session.user.meta,
                session.user.tokens,
                StoredAuthentication::OAuth {
                    client_id: session.client_id.as_str().to_owned(),
                },
            ),
            _ => return Err(CoreError::msg("Unsupported session authentication")),
        };
        Ok(Self {
            client_id: client_id.to_owned(),
            homeserver_url: client.homeserver().to_string(),
            user_id: meta.user_id.to_string(),
            device_id: meta.device_id.to_string(),
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            authentication,
            store_id,
            invalidated: false,
            soft_logout: false,
        })
    }

    pub(in crate::auth) fn into_auth_session(mut self) -> Result<AuthSession> {
        let meta = SessionMeta {
            user_id: self.user_id.parse()?,
            device_id: std::mem::take(&mut self.device_id).into(),
        };
        if matches!(&self.authentication, StoredAuthentication::OAuth { client_id } if client_id.trim().is_empty())
        {
            return Err(CoreError::msg("The saved OAuth session has no client ID"));
        }
        let tokens = self.take_tokens();
        Ok(match std::mem::take(&mut self.authentication) {
            StoredAuthentication::Matrix => MatrixSession { meta, tokens }.into(),
            StoredAuthentication::OAuth { client_id } => OAuthSession {
                client_id: ClientId::new(client_id),
                user: UserSession { meta, tokens },
            }
            .into(),
        })
    }

    pub(super) fn take_tokens(&mut self) -> SessionTokens {
        SessionTokens {
            access_token: std::mem::take(&mut self.access_token),
            refresh_token: self.refresh_token.take(),
        }
    }

    pub(in crate::auth) fn is_matrix(&self) -> bool {
        matches!(self.authentication, StoredAuthentication::Matrix)
    }

    pub(super) fn same_identity(&self, other: &Self) -> bool {
        self.client_id == other.client_id
            && self.user_id == other.user_id
            && self.device_id == other.device_id
            && self.authentication == other.authentication
            && self.store_id == other.store_id
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn legacy_record() -> serde_json::Value {
        json!({
            "client_id": "alice@example.org", "homeserver_url": "https://example.org/",
            "user_id": "@alice:example.org", "device_id": "DEVICE",
            "access_token": "synthetic-access", "refresh_token": "synthetic-refresh"
        })
    }

    #[test]
    fn old_records_restore_as_matrix_and_oauth_records_keep_the_registration() -> Result<()> {
        let legacy: StoredSession = serde_json::from_value(legacy_record())?;
        assert!(matches!(
            legacy.into_auth_session()?,
            AuthSession::Matrix(_)
        ));
        let mut value = legacy_record();
        value["authentication"] = json!({"type": "oauth", "client_id": "registered-client"});
        let stored: StoredSession = serde_json::from_value(value)?;
        let roundtrip: StoredSession = serde_json::from_str(&serde_json::to_string(&stored)?)?;
        let AuthSession::OAuth(session) = roundtrip.into_auth_session()? else {
            panic!("OAuth credentials must never restore as Matrix auth");
        };
        assert_eq!(session.client_id.as_str(), "registered-client");
        assert_eq!(session.user.tokens.access_token, "synthetic-access");
        assert_eq!(
            session.user.tokens.refresh_token.as_deref(),
            Some("synthetic-refresh")
        );
        Ok(())
    }

    #[test]
    fn malformed_or_future_authentication_never_falls_back_to_matrix() -> Result<()> {
        for authentication in [
            json!({"type": "future"}),
            json!({"type": "oauth"}),
            serde_json::Value::Null,
        ] {
            let mut value = legacy_record();
            value["authentication"] = authentication;
            assert!(serde_json::from_value::<StoredSession>(value).is_err());
        }
        let mut value = legacy_record();
        value["authentication"] = json!({"type": "oauth", "client_id": " "});
        let stored: StoredSession = serde_json::from_value(value)?;
        assert!(stored.into_auth_session().is_err());
        Ok(())
    }

    #[test]
    fn session_debug_does_not_include_credentials() -> Result<()> {
        let stored: StoredSession = serde_json::from_value(legacy_record())?;
        let debug = format!("{stored:?}");
        assert!(!debug.contains("synthetic-access"));
        assert!(!debug.contains("synthetic-refresh"));
        Ok(())
    }
}
