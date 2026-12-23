//! Browser login attempts and ownership of unadopted SDK sessions.

mod browser;

use std::{collections::HashMap, sync::Arc};

use matrix_sdk::{AuthSession, Client, store::RoomLoadSettings};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::LoginResult;
use uuid::Uuid;

use super::{
    client_factory::AuthenticationClientBuildRequest,
    homeserver::validate_homeserver_url,
    login::{client_id_for_user_id, require_sso_session},
    session::reset_local_client_store_async,
};
use crate::{
    client::ClientManager,
    error::{CoreError, Result},
};

enum AttemptState {
    Pending(Option<url::Url>),
    OAuthPending,
    Exchanging(CancellationToken),
}

#[derive(Default)]
pub(crate) struct SsoLoginAttempts {
    attempts: Arc<Mutex<HashMap<String, AttemptState>>>,
}

impl SsoLoginAttempts {
    fn begin(&self) -> String {
        let id = Uuid::new_v4().to_string();
        self.attempts
            .lock()
            .insert(id.clone(), AttemptState::Pending(None));
        id
    }

    fn claim(&self, id: &str) -> Option<BrowserLoginAttempt> {
        self.claim_kind(id, false)
    }

    pub(super) fn begin_oauth(&self) -> String {
        let id = Uuid::new_v4().to_string();
        self.attempts
            .lock()
            .insert(id.clone(), AttemptState::OAuthPending);
        id
    }

    pub(super) fn claim_oauth(&self, id: &str) -> Option<BrowserLoginAttempt> {
        self.claim_kind(id, true)
    }

    fn claim_kind(&self, id: &str, oauth: bool) -> Option<BrowserLoginAttempt> {
        let mut attempts = self.attempts.lock();
        let state = attempts.get_mut(id)?;
        let homeserver = match state {
            AttemptState::Pending(homeserver) if !oauth => homeserver.take(),
            AttemptState::OAuthPending if oauth => None,
            _ => return None,
        };
        let cancelled = CancellationToken::new();
        *state = AttemptState::Exchanging(cancelled.clone());
        Some(BrowserLoginAttempt {
            owner: self.attempts.clone(),
            id: id.to_owned(),
            cancelled,
            homeserver,
        })
    }

    fn can_prepare(&self, id: &str) -> bool {
        matches!(
            self.attempts.lock().get(id),
            Some(AttemptState::Pending(None))
        )
    }

    fn bind_homeserver(&self, id: &str, homeserver: url::Url) -> bool {
        let mut attempts = self.attempts.lock();
        if let Some(AttemptState::Pending(target @ None)) = attempts.get_mut(id) {
            *target = Some(homeserver);
            true
        } else {
            false
        }
    }

    fn cancel(&self, id: &str) {
        if let Some(AttemptState::Exchanging(cancelled)) = self.attempts.lock().remove(id) {
            cancelled.cancel();
        }
    }

    pub(crate) fn cancel_all(&self) {
        for state in self.attempts.lock().drain().map(|(_, state)| state) {
            if let AttemptState::Exchanging(cancelled) = state {
                cancelled.cancel();
            }
        }
    }
}

pub(super) struct BrowserLoginAttempt {
    owner: Arc<Mutex<HashMap<String, AttemptState>>>,
    id: String,
    pub(super) cancelled: CancellationToken,
    homeserver: Option<url::Url>,
}

impl BrowserLoginAttempt {
    fn commit(&self, action: impl FnOnce() -> Result<LoginResult>) -> Result<LoginResult> {
        // Serialize the synchronous adoption with cancellation. There are no
        // protocol awaits or runtime tasks under this guard.
        let _attempts = self.owner.lock();
        if self.cancelled.is_cancelled() {
            Ok(LoginResult::Cancelled)
        } else {
            action()
        }
    }

    fn run_if_not_cancelled(&self, action: impl FnOnce() -> Result<()>) -> Result<bool> {
        // Serialize synchronous barrier transitions with cancellation without
        // holding the attempt mutex across async cleanup awaits.
        let _attempts = self.owner.lock();
        if self.cancelled.is_cancelled() {
            Ok(false)
        } else {
            action()?;
            Ok(true)
        }
    }
}

impl Drop for BrowserLoginAttempt {
    fn drop(&mut self) {
        self.owner.lock().remove(&self.id);
        self.cancelled.cancel();
    }
}

impl ClientManager {
    /// Begin before opening the browser. The opaque ID authorizes one exchange.
    pub fn begin_sso_login(&self) -> String {
        self.sso_logins.begin()
    }

    /// Cancel browser or exchange work without touching an adopted session.
    pub fn cancel_sso_login(&self, attempt_id: &str) {
        self.sso_logins.cancel(attempt_id);
    }

    /// Complete SSO for callers that do not have a browser handoff to cancel.
    pub async fn login_sso_token(
        self: &Arc<Self>,
        homeserver_url: &str,
        login_token: &str,
    ) -> Result<LoginResult> {
        let attempt_id = self.begin_sso_login();
        self.complete_sso_login(&attempt_id, homeserver_url, login_token)
            .await
    }

    /// Exchange once, then either adopt the exact SDK session or revoke it.
    /// Cancellation is observed after protocol awaits: dropping the exchange
    /// early would lose the returned session needed for server-side cleanup.
    pub async fn complete_sso_login(
        self: &Arc<Self>,
        attempt_id: &str,
        homeserver_url: &str,
        login_token: &str,
    ) -> Result<LoginResult> {
        let Some(attempt) = self.sso_logins.claim(attempt_id) else {
            return Ok(LoginResult::Cancelled);
        };
        let url = validate_homeserver_url(homeserver_url)?;
        if attempt
            .homeserver
            .as_ref()
            .is_some_and(|expected| expected != &url)
        {
            return Err(CoreError::msg(
                "The browser sign-in provider changed. Please try again.",
            ));
        }
        // A token exchange needs no persistent crypto store. Keep the SDK
        // candidate alive for revocation without writing temporary credentials.
        let candidate = self
            .authentication_client_factory
            .build(AuthenticationClientBuildRequest::in_memory(url.clone()))
            .await?;
        if attempt.cancelled.is_cancelled() {
            return Ok(LoginResult::Cancelled);
        }
        let exchange_error = candidate
            .matrix_auth()
            .login_token(login_token)
            .initial_device_display_name("Tungstn Desktop")
            .send()
            .await
            .err()
            .map(CoreError::from);
        let session = match require_sso_session(candidate.matrix_auth().session()) {
            Ok(session) => session,
            Err(missing_session) => return Err(exchange_error.unwrap_or(missing_session)),
        };
        let client_id = client_id_for_user_id(&session.meta.user_id);
        let _transition = self.session_transitions.lock(&client_id).await;
        let result = match exchange_error {
            Some(error) => Err(error),
            None => {
                self.adopt_browser_session(&attempt, &url, &client_id, &session.clone().into())
                    .await
            }
        };

        if matches!(result, Ok(LoginResult::Success { .. })) {
            return result;
        }
        // Some servers may return an existing device. Logging out such a token
        // could revoke the retained device, so never clean it up as a candidate.
        let retained_device = self.get_client(&client_id).is_some_and(|retained| {
            retained.client.user_id() == Some(&session.meta.user_id)
                && retained.client.device_id() == Some(&session.meta.device_id)
        });
        if retained_device {
            return result;
        }
        let result = discard_candidate(&candidate, result).await;
        if attempt.cancelled.is_cancelled()
            && matches!(result, Ok(LoginResult::AlreadyLoggedIn { .. }))
        {
            return Ok(LoginResult::Cancelled);
        }
        result
    }

    pub(super) async fn adopt_browser_session(
        self: &Arc<Self>,
        attempt: &BrowserLoginAttempt,
        url: &url::Url,
        client_id: &str,
        session: &AuthSession,
    ) -> Result<LoginResult> {
        if attempt.cancelled.is_cancelled() {
            return Ok(LoginResult::Cancelled);
        }
        if self.get_client(client_id).is_some() {
            return Ok(LoginResult::AlreadyLoggedIn {
                client_id: client_id.to_owned(),
            });
        }

        let clearance = self.prepare_explicit_login_cleanup_async(client_id).await?;
        if !attempt.run_if_not_cancelled(|| {
            if let Some(clearance) = clearance {
                self.commit_explicit_login_clearance(client_id, clearance)
            } else if self.is_explicitly_logged_out(client_id) {
                Err(CoreError::msg(
                    "Previous logout cleanup must finish before signing in again",
                ))
            } else {
                Ok(())
            }
        })? {
            return Ok(LoginResult::Cancelled);
        }
        let store_id = self.stored_store_id(client_id)?;
        let db_path = super::session_store_path(&self.data_dir, client_id, store_id.as_ref())?;
        std::fs::create_dir_all(&db_path)?;
        let request = AuthenticationClientBuildRequest::sqlite(url.clone(), db_path.clone());
        let client = match self
            .authentication_client_factory
            .build(request.clone())
            .await
        {
            Ok(client) => client,
            Err(error) if error.is_crypto_store_mismatch() => {
                if attempt.cancelled.is_cancelled() {
                    return Ok(LoginResult::Cancelled);
                }
                reset_local_client_store_async(&db_path).await?;
                self.authentication_client_factory
                    .build(request.clone())
                    .await?
            }
            Err(error) => return Err(error),
        };
        let client = self.prepare_client_session_in_store(client_id, client, store_id.clone())?;
        if attempt.cancelled.is_cancelled() {
            let _ = client.client.pause().await;
            return Ok(LoginResult::Cancelled);
        }
        let restored = client
            .client
            .restore_session_with(session.clone(), RoomLoadSettings::All)
            .await
            .map_err(CoreError::from);
        if attempt.cancelled.is_cancelled() {
            let _ = client.client.pause().await;
            return Ok(LoginResult::Cancelled);
        }
        let client = match restored {
            Ok(()) => client,
            Err(error) if error.is_crypto_store_mismatch() => {
                let _ = client.client.pause().await;
                drop(client);
                if attempt.cancelled.is_cancelled() {
                    return Ok(LoginResult::Cancelled);
                }
                reset_local_client_store_async(&db_path).await?;
                let client = self.authentication_client_factory.build(request).await?;
                let client = self.prepare_client_session_in_store(client_id, client, store_id)?;
                client
                    .client
                    .restore_session_with(session.clone(), RoomLoadSettings::All)
                    .await?;
                client
            }
            Err(error) => return Err(error),
        };
        client.hydrate_hidden_vault_rooms().await;
        let mut pending_client = Some(client);
        let outcome = attempt.commit(|| {
            let Some(client) = pending_client.take() else {
                return Ok(LoginResult::Cancelled);
            };
            if !self.commit_client_session(client)? {
                return Ok(LoginResult::AlreadyLoggedIn {
                    client_id: client_id.to_owned(),
                });
            }
            Ok(LoginResult::Success {
                client_id: client_id.to_owned(),
            })
        });
        if let Some(client) = pending_client {
            let _ = client.client.pause().await;
        }
        outcome
    }
}

pub(in crate::auth) async fn discard_candidate(
    candidate: &Client,
    result: Result<LoginResult>,
) -> Result<LoginResult> {
    if candidate.logout().await.is_err() {
        // Do not expose SDK diagnostics, tokens or response bodies in this
        // actionable outcome. Credentials are discarded even when offline.
        return Ok(LoginResult::SsoCleanupFailed {
            user_id: candidate
                .user_id()
                .map(ToString::to_string)
                .unwrap_or_default(),
            device_id: candidate
                .device_id()
                .map(ToString::to_string)
                .unwrap_or_default(),
        });
    }
    result
}
