//! Synchronous SDK token persistence bound to the exact installed session.
//!
//! The runtime registry is the write authority, including for SDK refresh work
//! that outlives cancellation. Always lock registry before credential persistence;
//! callbacks must never take the asynchronous account transition lock.

use std::{
    collections::hash_map::Entry,
    sync::{Arc, Weak},
};

use super::store::SessionStoreId;
use matrix_sdk::{Client, authentication::SessionTokens};

use crate::{
    client::{ClientManager, ClientRuntime, ClientSession},
    error::{CoreError, Result},
};

#[derive(Clone)]
struct SessionCallbacks {
    manager: Weak<ClientManager>,
    session: Weak<ClientSession>,
    pending_restore: Option<Arc<parking_lot::Mutex<bool>>>,
}

type CallbackError = Box<dyn std::error::Error + Send + Sync>;

impl SessionCallbacks {
    fn with_current<T>(
        &self,
        action: impl FnOnce(&ClientManager, &ClientSession) -> Result<T>,
        pending_action: Option<fn(&ClientManager, &ClientSession) -> Result<T>>,
    ) -> std::result::Result<T, CallbackError> {
        let stale = || CoreError::msg("Session credentials are no longer writable");
        let manager = self.manager.upgrade().ok_or_else(stale)?;
        let session = self.session.upgrade().ok_or_else(stale)?;
        let runtimes = manager.runtimes.read();
        // Keep the registry guard through the disk operation. Retirement and
        // replacement need its write lock, so neither can race a late save.
        let result = match runtimes.get(&session.id) {
            Some(current) if Arc::ptr_eq(&current.session(), &session) => {
                action(&manager, &session)
            }
            None => {
                let active = self.pending_restore.as_ref().ok_or_else(stale)?.lock();
                if !*active {
                    return Err(stale().into());
                }
                pending_action.ok_or_else(stale)?(&manager, &session)
            }
            Some(_) => return Err(stale().into()),
        };
        result.map_err(|_| {
            CoreError::msg("Unable to persist or reload this session's credentials").into()
        })
    }

    fn save(&self) -> std::result::Result<(), CallbackError> {
        self.with_current(
            ClientManager::save_refreshed_session,
            Some(ClientManager::mark_pending_restore_refreshed),
        )
    }

    fn reload(&self) -> std::result::Result<SessionTokens, CallbackError> {
        self.with_current(ClientManager::reload_session_tokens, None)
    }
}

/// Only a startup restore of saved credentials may mark pre-adoption rotation.
/// Dropping this scope retires that authority even if SDK refresh outlives it.
pub(in crate::auth) struct RestoringClientSession {
    pub session: Arc<ClientSession>,
    pending: Arc<parking_lot::Mutex<bool>>,
    manager: Arc<ClientManager>,
}

impl Drop for RestoringClientSession {
    fn drop(&mut self) {
        let runtimes = self.manager.runtimes.read();
        let mut pending = self.pending.lock();
        // A failed/cancelled restore may still have detached SDK refresh work.
        // Bar its old credentials before retiring pending callback authority.
        // A successfully adopted or replacement runtime owns its own checkpoint.
        if *pending
            && !runtimes.contains_key(&self.session.id)
            && self
                .manager
                .mark_pending_restore_refreshed(&self.session)
                .is_err()
        {
            tracing::error!("Unable to persist the interrupted session restore barrier");
        }
        *pending = false;
    }
}

impl ClientManager {
    /// Attach before SDK login/restore. Pending rotations remain in SDK memory;
    /// adoption snapshots them while excluding callbacks with the registry lock.
    #[cfg(test)]
    pub(in crate::auth) fn prepare_client_session(
        self: &Arc<Self>,
        client_id: &str,
        client: Client,
    ) -> Result<Arc<ClientSession>> {
        self.prepare_client_session_in_store(client_id, client, None)
    }

    /// Retain the store used to construct this client, including a candidate
    /// that has imported secrets before its account was known.
    pub(in crate::auth) fn prepare_client_session_in_store(
        self: &Arc<Self>,
        client_id: &str,
        client: Client,
        store_id: Option<SessionStoreId>,
    ) -> Result<Arc<ClientSession>> {
        self.bind_session_callbacks(client_id, client, store_id, None)
    }

    pub(super) fn prepare_restoring_client_session(
        self: &Arc<Self>,
        client_id: &str,
        client: Client,
        store_id: Option<SessionStoreId>,
    ) -> Result<RestoringClientSession> {
        let pending = Arc::new(parking_lot::Mutex::new(true));
        let session =
            self.bind_session_callbacks(client_id, client, store_id, Some(pending.clone()))?;
        Ok(RestoringClientSession {
            session,
            pending,
            manager: self.clone(),
        })
    }

    fn bind_session_callbacks(
        self: &Arc<Self>,
        client_id: &str,
        client: Client,
        store_id: Option<SessionStoreId>,
        pending_restore: Option<Arc<parking_lot::Mutex<bool>>>,
    ) -> Result<Arc<ClientSession>> {
        let session = Arc::new(ClientSession::new(client_id.to_owned(), client, store_id));
        let save = SessionCallbacks {
            manager: Arc::downgrade(self),
            session: Arc::downgrade(&session),
            pending_restore,
        };
        let reload = save.clone();
        session.client.set_session_callbacks(
            Box::new(move |_| reload.reload()),
            Box::new(move |_| save.save()),
        )?;
        Ok(session)
    }

    /// Caller holds the account transition (and browser attempt, if applicable).
    /// Persist the latest SDK tokens and install authority as one synchronous step.
    pub(in crate::auth) fn commit_client_session(
        &self,
        session: Arc<ClientSession>,
    ) -> Result<bool> {
        let mut runtimes = self.runtimes.write();
        let Entry::Vacant(entry) = runtimes.entry(session.id.clone()) else {
            return Ok(false);
        };
        let runtime = Arc::new(ClientRuntime::new(session.clone(), self.events.clone()));
        self.publish_runtime_generation(entry.key(), runtime.desktop_generation)?;
        self.checkpoint_client_session(&session)?;
        let client_id = session.id.clone();
        entry.insert(runtime);
        drop(runtimes);
        self.invalidate_gif_search_auth(&client_id);
        self.evict_warm_timelines(&client_id);
        Ok(true)
    }
}

#[cfg(test)]
#[path = "refresh_tests.rs"]
mod tests;
