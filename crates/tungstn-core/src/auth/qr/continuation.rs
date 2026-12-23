use std::sync::{Arc, Weak};

use tungstn_ipc_types::{LoginResult, QrLoginContinuation, QrLoginProgress};

use super::QrLogin;

impl QrLogin {
    /// Reconcile a completed attempt with the exact session selected at adoption.
    /// No credentials, sync workers, or security state are changed by this read.
    /// Cancellation revokes this capability while preserving terminal history.
    pub async fn continuation(&self) -> QrLoginContinuation {
        let Some(manager) = self.manager.upgrade() else {
            return QrLoginContinuation::Unavailable;
        };
        let expected = self
            .attempt
            .decision
            .lock()
            .continuation
            .as_ref()
            .and_then(Weak::upgrade);
        let Some(expected) = expected else {
            return QrLoginContinuation::Unavailable;
        };
        let _transition = manager.session_transitions.lock(&expected.id).await;
        // Cancellation/release can happen while waiting for a login or teardown.
        let decision = self.attempt.decision.lock();
        if decision.continuation.is_none()
            || !manager
                .get_client(&expected.id)
                .is_some_and(|current| Arc::ptr_eq(&expected, &current))
        {
            return QrLoginContinuation::Unavailable;
        }
        let progress = self.subscribe();
        let newly_signed_in = match &*progress.borrow() {
            QrLoginProgress::Finished { outcome } => match &outcome.result {
                Ok(LoginResult::Success { client_id }) if client_id == &expected.id => true,
                Ok(LoginResult::AlreadyLoggedIn { client_id }) if client_id == &expected.id => {
                    false
                }
                _ => return QrLoginContinuation::Unavailable,
            },
            _ => return QrLoginContinuation::Unavailable,
        };
        QrLoginContinuation::Current {
            client_id: expected.id.clone(),
            newly_signed_in,
        }
    }
}
