use std::{collections::HashMap, sync::Arc};

use parking_lot::Mutex;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use super::ClientId;

/// Stable per-client transition locks shared by every session generation.
///
/// Entries intentionally live for the lifetime of the manager. Removing a
/// lock while waiters still hold its `Arc` could let a new generation create a
/// second lock for the same client ID and break serialization.
#[derive(Default)]
pub(crate) struct SessionTransitionLocks {
    locks: Mutex<HashMap<ClientId, Arc<AsyncMutex<()>>>>,
}

impl SessionTransitionLocks {
    pub(crate) async fn lock(&self, client_id: &str) -> OwnedMutexGuard<()> {
        self.lock_for(client_id).lock_owned().await
    }

    #[cfg(test)]
    pub(crate) fn try_lock(&self, client_id: &str) -> Option<OwnedMutexGuard<()>> {
        self.lock_for(client_id).try_lock_owned().ok()
    }

    pub(crate) fn lock_for(&self, client_id: &str) -> Arc<AsyncMutex<()>> {
        self.locks
            .lock()
            .entry(client_id.to_owned())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn same_client_serializes_while_different_clients_remain_independent() {
        let transitions = SessionTransitionLocks::default();
        let alice = transitions.lock("alice").await;

        assert!(transitions.try_lock("alice").is_none());
        assert!(transitions.try_lock("bob").is_some());

        drop(alice);
        assert!(transitions.try_lock("alice").is_some());
    }
}
