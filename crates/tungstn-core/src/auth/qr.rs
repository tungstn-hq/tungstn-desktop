//! Owned generated-QR login using the pinned SDK's MSC4108 protocol.
//!
//! Desktop access remains gated for development qualification. The initial server
//! hosts rendezvous; the authenticated scanning peer chooses the account server.
//! A compatible existing-device peer is required. MSC4388 discovery does not
//! establish compatibility with this SDK transport.

mod candidate;
mod continuation;
mod protocol;
mod store;

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use matrix_sdk::authentication::oauth::qrcode::CheckCodeSender;
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tungstn_ipc_types::LoginResult;

use crate::{
    client::{ClientManager, ClientSession},
    error::{CoreError, Result},
};

const ATTEMPT_LIFETIME: Duration = Duration::from_secs(5 * 60);

pub use tungstn_ipc_types::{QrLoginFailure, QrLoginOutcome, QrLoginProgress};

#[derive(Default)]
struct Decision {
    cancelled: bool,
    finished: bool,
    /// Set before sending user input to the SDK. Thereafter its future must
    /// drain, even if progress updates coalesce or cancellation wins a select.
    may_issue_tokens: bool,
    check_code: Option<CheckCodeSender>,
    /// Exact session selected at adoption. Retained results must not keep a
    /// removed runtime alive or retarget a later login with the same account ID.
    continuation: Option<Weak<ClientSession>>,
}

struct Attempt {
    decision: Mutex<Decision>,
    cancelled: CancellationToken,
    progress: watch::Sender<QrLoginProgress>,
}

impl Attempt {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            decision: Mutex::new(Decision::default()),
            cancelled: CancellationToken::new(),
            progress: watch::channel(QrLoginProgress::Starting).0,
        })
    }

    fn cancel(&self) {
        let mut decision = self.decision.lock();
        decision.continuation = None;
        if !decision.finished {
            decision.cancelled = true;
            decision.check_code = None;
            self.cancelled.cancel();
            self.progress.send_replace(QrLoginProgress::Cancelling);
        }
    }

    fn publish(&self, progress: QrLoginProgress, check_code: Option<CheckCodeSender>) {
        let mut decision = self.decision.lock();
        if !decision.cancelled && !decision.finished {
            if check_code.is_some() {
                decision.check_code = check_code;
            }
            self.progress.send_replace(progress);
        }
    }

    fn finish(&self, outcome: QrLoginOutcome) {
        let mut decision = self.decision.lock();
        decision.finished = true;
        decision.check_code = None;
        self.progress
            .send_replace(QrLoginProgress::Finished { outcome });
    }
}

/// A revocable lease on one QR attempt. Dropping it cancels adoption. The
/// manager still owns protocol/cleanup work that could receive credentials.
/// Subscriptions carry progress only; retaining one does not retain authority.
pub struct QrLogin {
    attempt: Arc<Attempt>,
    manager: Weak<ClientManager>,
}

impl QrLogin {
    pub fn subscribe(&self) -> watch::Receiver<QrLoginProgress> {
        self.attempt.progress.subscribe()
    }

    /// Consumes the challenge once. Values outside 00–99 leave it available.
    /// A wrong valid code fails the SDK attempt; it cannot be tried repeatedly.
    pub async fn submit_check_code(&self, code: u8) -> Result<()> {
        let sender = {
            let mut decision = self.attempt.decision.lock();
            if code > 99 || decision.cancelled || decision.finished {
                return Err(CoreError::msg("This check code cannot be submitted"));
            }
            let sender = decision
                .check_code
                .take()
                .ok_or_else(|| CoreError::msg("This sign-in is not waiting for a check code"))?;
            decision.may_issue_tokens = true;
            sender
        };
        sender
            .send(code)
            .await
            .map_err(|_| CoreError::msg("This check code is no longer pending"))
    }

    /// Immediate withdrawal of adoption authority; cleanup may finish later.
    pub fn cancel(&self) {
        self.attempt.cancel();
    }

    pub async fn outcome(&self) -> QrLoginOutcome {
        let mut progress = self.subscribe();
        loop {
            if let QrLoginProgress::Finished { outcome } = progress.borrow_and_update().clone() {
                return outcome;
            }
            if progress.changed().await.is_err() {
                // The handle owns the sender; a worker interruption is instead
                // published by the manager's completion coordinator.
                unreachable!("QR progress sender is owned by this handle");
            }
        }
    }
}

impl Drop for QrLogin {
    fn drop(&mut self) {
        self.cancel();
    }
}

#[derive(Default)]
pub(crate) struct QrLogins {
    active: Mutex<Option<Weak<Attempt>>>,
    tasks: TaskTracker,
    stores: store::CandidateStores,
}

impl QrLogins {
    pub(crate) fn cancel_all(&self) {
        if let Some(attempt) = self
            .active
            .lock()
            .take()
            .and_then(|attempt| attempt.upgrade())
        {
            attempt.cancel();
        }
    }
}

impl ClientManager {
    /// Begin generated QR sign-in. A new attempt cancels the preceding lease.
    /// No SDK client, protocol parser, or cryptography crosses this boundary.
    /// The peer's homeserver is authoritative, not the rendezvous URL.
    pub fn begin_qr_login(self: &Arc<Self>, rendezvous_url: &str) -> Result<QrLogin> {
        let rendezvous = super::homeserver::validate_homeserver_base_url(rendezvous_url)?;
        let mut active = self.qr_logins.active.lock();
        if self.qr_logins.tasks.is_closed() {
            return Err(CoreError::msg("QR sign-in is shutting down"));
        }
        if self.qr_logins.tasks.len() >= 2 {
            return Err(CoreError::msg(
                "Previous QR sign-in cleanup is still running. Please try again shortly.",
            ));
        }
        if let Some(previous) = active.take().and_then(|attempt| attempt.upgrade()) {
            previous.cancel();
        }
        let attempt = Attempt::new();
        *active = Some(Arc::downgrade(&attempt));
        let manager = self.clone();
        let worker_attempt = attempt.clone();
        // The tracker reaps completed tasks without accumulating join handles.
        // Cancellation of an IPC caller never owns or aborts this worker.
        let worker = tokio::spawn(async move {
            let work = candidate::run(manager, worker_attempt.clone(), rendezvous);
            tokio::pin!(work);
            let outcome = tokio::select! {
                outcome = &mut work => outcome,
                _ = tokio::time::sleep(ATTEMPT_LIFETIME) => {
                    worker_attempt.cancel();
                    work.await
                }
            };
            outcome
        });
        let completion = attempt.clone();
        self.qr_logins.tasks.spawn(async move {
            let outcome = worker.await.unwrap_or_else(|_| QrLoginOutcome {
                // A worker failure cannot establish whether credentials were
                // issued or revoked. Retain the reservation for local recovery.
                result: Ok(LoginResult::SsoCleanupFailed {
                    user_id: String::new(),
                    device_id: String::new(),
                }),
                local_cleanup_pending: true,
                sync_started: false,
            });
            completion.finish(outcome);
        });
        Ok(QrLogin {
            attempt,
            manager: Arc::downgrade(self),
        })
    }

    /// Terminal, cancellation-safe drain. After check-code submission, the SDK
    /// exchange may wait for OAuth polling before cleanup. The SDK bounds the
    /// rendezvous channel lifetime without aborting token acquisition; local
    /// cancellation alone does not establish remote credential revocation.
    pub async fn shutdown_qr_logins(&self) {
        {
            let _active = self.qr_logins.active.lock();
            self.qr_logins.tasks.close();
        }
        self.qr_logins.cancel_all();
        self.qr_logins.tasks.wait().await;
    }
}

#[cfg(test)]
mod tests;
