//! SDK OAuth authorization, with attempt-bound callbacks and candidate ownership.

mod callback;
mod preparation;

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use matrix_sdk::{Client, authentication::oauth::CsrfToken};
use parking_lot::Mutex;
use tungstn_ipc_types::LoginResult;

use super::{
    login::client_id_for_user_id,
    sso::{BrowserLoginAttempt, discard_candidate},
};
use crate::{
    client::ClientManager,
    error::{CoreError, Result},
};

const ATTEMPT_LIFETIME: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
pub(crate) struct OAuthLogins {
    pending: Mutex<HashMap<String, PreparedLogin>>,
}

impl OAuthLogins {
    pub(crate) fn clear(&self) {
        // Dropping an unauthenticated candidate also releases its SDK state and
        // PKCE verifier. Exchanges retain their own cancellation guard.
        self.pending.lock().clear();
    }
}

struct PreparedLogin {
    candidate: Client,
    attempt: BrowserLoginAttempt,
    state: CsrfToken,
    redirect: url::Url,
    issuer: String,
    expires: Instant,
}

impl ClientManager {
    pub fn begin_oauth_login(&self) -> String {
        self.sso_logins.begin_oauth()
    }

    pub async fn cancel_oauth_login(&self, attempt_id: &str) {
        self.cancel_sso_login(attempt_id);
        let pending = self.oauth_logins.pending.lock().remove(attempt_id);
        if let Some(pending) = pending {
            pending.candidate.oauth().abort_login(&pending.state).await;
        }
    }

    /// A callback consumes the pending attempt exactly once. Once token exchange
    /// starts we await it even after cancellation, so issued tokens can be revoked.
    pub async fn complete_oauth_login(
        self: &Arc<Self>,
        attempt_id: &str,
        callback_url: &str,
    ) -> Result<LoginResult> {
        let pending = self.oauth_logins.pending.lock().remove(attempt_id);
        let Some(pending) = pending else {
            return Ok(LoginResult::Cancelled);
        };
        let oauth = pending.candidate.oauth();
        if pending.attempt.cancelled.is_cancelled() || Instant::now() >= pending.expires {
            oauth.abort_login(&pending.state).await;
            return Ok(LoginResult::Cancelled);
        }
        let callback = match callback::validate(
            callback_url,
            &pending.redirect,
            pending.state.secret(),
            &pending.issuer,
        ) {
            Ok(callback) => callback,
            Err(error) => {
                oauth.abort_login(&pending.state).await;
                return Err(error);
            }
        };
        // Never return provider error text or SDK diagnostics containing codes,
        // tokens or response bodies across the public authentication boundary.
        let exchange = oauth.finish_login(callback.into()).await;
        if exchange.is_err() {
            let result = if pending.attempt.cancelled.is_cancelled() {
                Ok(LoginResult::Cancelled)
            } else {
                Err(CoreError::msg(
                    "Browser sign-in could not be completed. Please try again.",
                ))
            };
            // finish_login stores tokens before whoami/crypto initialization.
            return if pending.candidate.session_tokens().is_some() {
                discard_candidate(&pending.candidate, result).await
            } else {
                result
            };
        }
        let Some(session) = oauth.full_session() else {
            return discard_candidate(
                &pending.candidate,
                Err(CoreError::msg(
                    "Browser sign-in did not return an account. Please try again.",
                )),
            )
            .await;
        };
        let client_id = client_id_for_user_id(&session.user.meta.user_id);
        let _transition = self.session_transitions.lock(&client_id).await;
        let result = self
            .adopt_browser_session(
                &pending.attempt,
                &pending.candidate.homeserver(),
                &client_id,
                &session.clone().into(),
            )
            .await;
        if matches!(result, Ok(LoginResult::Success { .. })) {
            return result;
        }
        let retained_device = self.get_client(&client_id).is_some_and(|retained| {
            retained.client.user_id() == Some(&session.user.meta.user_id)
                && retained.client.device_id() == Some(&session.user.meta.device_id)
        });
        if retained_device {
            return result;
        }
        let result = discard_candidate(&pending.candidate, result).await;
        if pending.attempt.cancelled.is_cancelled()
            && matches!(result, Ok(LoginResult::AlreadyLoggedIn { .. }))
        {
            return Ok(LoginResult::Cancelled);
        }
        result
    }
}

#[cfg(test)]
mod tests;
