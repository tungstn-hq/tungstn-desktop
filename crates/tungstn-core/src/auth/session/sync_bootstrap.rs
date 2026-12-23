use std::sync::Arc;

use crate::error::{Result, SessionLifecycleError};

use crate::client::{ClientManager, ClientRuntime, ClientSession};
use crate::sync::SyncService;

#[cfg(test)]
mod sync_bootstrap_tests;

impl ClientManager {
    /// Start the sync loop for a client. Should be called after login.
    pub async fn start_sync(self: &Arc<Self>, client_id: &str) -> Result<()> {
        let runtime =
            self.get_runtime(client_id)
                .ok_or_else(|| SessionLifecycleError::ClientNotFound {
                    client_id: client_id.to_owned(),
                })?;
        self.start_runtime_sync(runtime).await
    }

    /// Login completion must never resolve a later session for the same account.
    pub(in crate::auth) async fn start_sync_for_session(
        self: &Arc<Self>,
        expected: &Arc<ClientSession>,
    ) -> Result<()> {
        let runtime = self
            .get_runtime(&expected.id)
            .filter(|runtime| Arc::ptr_eq(&runtime.session(), expected))
            .ok_or(SessionLifecycleError::SessionChangedWhileStartingSync)?;
        self.start_runtime_sync(runtime).await
    }

    async fn start_runtime_sync(self: &Arc<Self>, runtime: Arc<ClientRuntime>) -> Result<()> {
        let session = runtime.session();
        session.hydrate_hidden_vault_rooms().await;

        let cid = session.id.clone();
        runtime.verification_lifecycle().register_event_handlers(
            &session.client,
            cid.clone(),
            self.events.clone(),
        );

        let existing = runtime.take_sync_service();
        if let Some(sync_service) = existing {
            sync_service.stop().await;
        }

        let sync_service = SyncService::new(
            session.clone(),
            cid.clone(),
            self.events.clone(),
            self.search.clone(),
            self.session_invalidation_handler(),
        )
        .await?;
        self.register_sync_service(&cid, &runtime, sync_service.clone())?;
        drop(session);
        sync_service.start().await?;

        Ok(())
    }

    pub(in crate::auth) fn register_sync_service(
        &self,
        client_id: &str,
        expected_runtime: &Arc<ClientRuntime>,
        sync_service: Arc<SyncService>,
    ) -> Result<()> {
        let runtimes = self.runtimes.read();
        let current_runtime = runtimes
            .get(client_id)
            .ok_or(SessionLifecycleError::SessionChangedWhileStartingSync)?;
        if !Arc::ptr_eq(current_runtime, expected_runtime) {
            return Err(SessionLifecycleError::SessionChangedWhileStartingSync.into());
        }
        let expected_session = expected_runtime.session();
        if !sync_service.belongs_to(&expected_session) {
            return Err(SessionLifecycleError::SyncServiceForAnotherSession.into());
        }

        if current_runtime.try_register_sync_service(sync_service) {
            Ok(())
        } else {
            Err(SessionLifecycleError::ConcurrentSyncRuntime.into())
        }
    }
}
