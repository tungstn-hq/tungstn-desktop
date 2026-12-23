//! Transport leases only. Core owns authentication, adoption, and cleanup workers.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use tungstn_core::{auth::QrLogin, client::ClientManager};
use tungstn_ipc_types::{QrLoginAttempt, QrLoginProgress};
use uuid::Uuid;

use crate::error::{CommandError, ErrorKind, Result};

// Never evict an unacknowledged cleanup failure to make room for another attempt.
const MAX_RETAINED_ATTEMPTS: usize = 8;

#[derive(Default)]
struct Leases {
    closed: bool,
    attempts: BTreeMap<Uuid, Arc<QrLogin>>,
}

#[derive(Default)]
pub(super) struct QrLoginRegistry {
    leases: Mutex<Leases>,
}

impl QrLoginRegistry {
    pub(super) fn begin(
        &self,
        manager: &Arc<ClientManager>,
        rendezvous_url: &str,
    ) -> Result<String> {
        // Core begin and installation are one synchronous operation: competing
        // requests cannot install their handles in a different order.
        let mut leases = self.leases.lock().expect("QR lease registry poisoned");
        if leases.closed {
            return Err(CommandError::new(
                ErrorKind::Other,
                "QR sign-in is shutting down",
            ));
        }
        if leases.attempts.len() >= MAX_RETAINED_ATTEMPTS {
            return Err(CommandError::new(
                ErrorKind::Other,
                "Review and release previous QR sign-in results before trying again",
            ));
        }
        let login = manager
            .begin_qr_login(rendezvous_url)
            .map_err(|_| CommandError::new(ErrorKind::Other, "Unable to begin QR sign-in"))?;
        let id = Uuid::new_v4();
        leases.attempts.insert(id, Arc::new(login));
        Ok(id.to_string())
    }

    pub(super) fn get(&self, id: Uuid) -> Result<Arc<QrLogin>> {
        self.leases
            .lock()
            .expect("QR lease registry poisoned")
            .attempts
            .get(&id)
            .cloned()
            .ok_or_else(unknown_attempt)
    }

    pub(super) fn list(&self) -> Vec<QrLoginAttempt> {
        self.leases
            .lock()
            .expect("QR lease registry poisoned")
            .attempts
            .iter()
            .map(|(id, login)| QrLoginAttempt {
                attempt_id: id.to_string(),
                progress: login.subscribe().borrow().clone(),
            })
            .collect()
    }

    pub(super) fn release(&self, id: Uuid) -> Result<()> {
        let mut leases = self.leases.lock().expect("QR lease registry poisoned");
        let login = leases.attempts.get(&id).ok_or_else(unknown_attempt)?;
        if !matches!(
            &*login.subscribe().borrow(),
            QrLoginProgress::Finished { .. }
        ) {
            return Err(CommandError::new(
                ErrorKind::Other,
                "QR sign-in cleanup has not finished",
            ));
        }
        // An in-flight request can retain an Arc after removal. Revoke its
        // continuation authority without changing the reviewed terminal result.
        login.cancel();
        leases.attempts.remove(&id);
        Ok(())
    }

    pub(super) fn close(&self) {
        let mut leases = self.leases.lock().expect("QR lease registry poisoned");
        leases.closed = true;
        for login in leases.attempts.values() {
            // Request futures can retain clones, so dropping the map is not
            // sufficient to withdraw adoption authority.
            login.cancel();
        }
    }
}

impl Drop for QrLoginRegistry {
    fn drop(&mut self) {
        let leases = self
            .leases
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for login in leases.attempts.values() {
            login.cancel();
        }
    }
}

fn unknown_attempt() -> CommandError {
    CommandError::invalid_arguments("This QR sign-in attempt is no longer available")
}

impl super::AppState {
    pub(crate) fn begin_qr_login(&self, rendezvous_url: &str) -> Result<String> {
        self.qr_logins.begin(self.app.clients(), rendezvous_url)
    }

    pub(crate) fn qr_login(&self, id: Uuid) -> Result<Arc<QrLogin>> {
        self.qr_logins.get(id)
    }

    pub(crate) fn qr_login_attempts(&self) -> Vec<QrLoginAttempt> {
        self.qr_logins.list()
    }

    pub(crate) fn release_qr_login(&self, id: Uuid) -> Result<()> {
        self.qr_logins.release(id)
    }

    pub(crate) async fn shutdown_qr_logins(&self) {
        self.close_qr_logins();
        // Core owns the join coordination if this shutdown waiter is cancelled.
        // The SDK bounds rendezvous waiting; OAuth and cleanup still drain.
        self.app.clients().shutdown_qr_logins().await;
    }

    pub(crate) fn close_qr_logins(&self) {
        self.qr_logins.close();
    }
}

#[cfg(test)]
mod tests;
