use std::sync::Arc;

use tungstn_ipc_types::{LogoutOutcome, LogoutServerRevocation};

use crate::client::{ClientManager, ClientSession};
use crate::error::{Result, SessionLifecycleError};
use crate::sync::{
    SessionInvalidation, SessionInvalidationDecision, SessionInvalidationHandler,
    SessionInvalidationPermit,
};

impl ClientManager {
    /// Logout and remove a client session.
    pub async fn logout(self: &Arc<Self>, client_id: &str) -> Result<LogoutOutcome> {
        // The account behind an unfinished browser exchange is not known yet.
        // Cancel those attempts before any logout awaits so they cannot restore it.
        self.sso_logins.cancel_all();
        self.oauth_logins.clear();
        self.qr_logins.cancel_all();
        self.invalidate_gif_search_auth(client_id);
        self.evict_warm_timelines(client_id);
        self.teardown_user_session(client_id).await
    }

    pub(super) fn session_invalidation_handler(self: &Arc<Self>) -> SessionInvalidationHandler {
        let manager = Arc::downgrade(self);
        SessionInvalidationHandler::new(move |invalidation: SessionInvalidation| {
            let manager = manager.clone();
            async move {
                let Some(manager) = manager.upgrade() else {
                    return SessionInvalidationDecision::Stale;
                };
                match manager
                    .teardown_invalidated_session(invalidation.clone())
                    .await
                {
                    Ok(decision) => decision,
                    Err(error) => {
                        tracing::warn!(
                            client_id = invalidation.client_id,
                            "Failed to tear down invalidated session: {error:#}"
                        );
                        SessionInvalidationDecision::Stale
                    }
                }
            }
        })
    }

    async fn teardown_user_session(self: &Arc<Self>, client_id: &str) -> Result<LogoutOutcome> {
        let expected_runtime =
            self.get_runtime(client_id)
                .ok_or_else(|| SessionLifecycleError::ClientNotFound {
                    client_id: client_id.to_owned(),
                })?;

        let (session, runtime, verification_resets, transition) = loop {
            let sync_service = expected_runtime.take_sync_service();
            if let Some(sync_service) = sync_service {
                sync_service.stop().await;
            }

            let transition = self.session_transitions.lock(client_id).await;
            let (replacement, removed) = {
                let mut runtimes = self.runtimes.write();

                let current_runtime = runtimes.get(client_id).cloned().ok_or_else(|| {
                    SessionLifecycleError::ClientNotFound {
                        client_id: client_id.to_owned(),
                    }
                })?;
                if !Arc::ptr_eq(&current_runtime, &expected_runtime) {
                    return Err(SessionLifecycleError::SessionChangedWhileLoggingOut.into());
                }

                if let Some(replacement) = current_runtime.take_sync_service() {
                    (Some(replacement), None)
                } else {
                    // Refuse to commit logout unless restart is durably barred.
                    self.mark_explicitly_logged_out(
                        client_id,
                        current_runtime.session().store_id.as_ref(),
                    )?;
                    self.record_retirement(
                        client_id,
                        current_runtime.session().store_id.as_ref(),
                        current_runtime.desktop_generation,
                    );
                    let removed_runtime = runtimes
                        .remove(client_id)
                        .expect("validated client runtime exists");
                    debug_assert!(Arc::ptr_eq(&removed_runtime, &expected_runtime));
                    let verification_resets = removed_runtime.retire_observers();
                    (None, Some((removed_runtime, verification_resets)))
                }
            };

            if let Some(replacement) = replacement {
                drop(transition);
                replacement.stop().await;
                continue;
            }

            let (runtime, verification_resets) =
                removed.expect("logout claim contains removed session resources");
            let session = runtime.session();
            break (session, runtime, verification_resets, transition);
        };
        drop(expected_runtime);
        self.invalidate_gif_search_auth(client_id);
        self.evict_warm_timelines(client_id);
        let manager = Arc::clone(self);
        let client_id = client_id.to_owned();
        // Once committed, cleanup owns the transition even if the IPC caller goes
        // away. A new login cannot race an unfinished deletion of the old store.
        tokio::spawn(async move {
            manager.retire_voice(&client_id).await;
            let space_service = runtime.take_and_close_space_service().await;
            let user_id = session
                .client
                .user_id()
                .map(ToString::to_string)
                .unwrap_or_default();
            let device_id = session
                .client
                .device_id()
                .map(ToString::to_string)
                .unwrap_or_default();
            let server_revocation = match session.client.logout().await {
                Ok(_) => LogoutServerRevocation::Revoked,
                Err(_) => {
                    tracing::warn!(
                        client_id,
                        "Server logout unconfirmed; continuing local cleanup"
                    );
                    LogoutServerRevocation::Unconfirmed
                }
            };
            drop(space_service);
            drop(verification_resets);
            manager
                .pause_client_for_teardown(&client_id, &session)
                .await;
            drop(session);
            drop(runtime);
            let (local_credentials, local_store) =
                manager.remove_session_persistence_async(&client_id).await;
            drop(transition);
            LogoutOutcome {
                client_id,
                user_id,
                device_id,
                automatic_restore_blocked: true,
                server_revocation,
                local_credentials,
                local_store,
            }
        })
        .await
        .map_err(|_| crate::error::CoreError::msg("Logout cleanup was interrupted"))
    }

    pub(in crate::auth) async fn teardown_invalidated_session(
        &self,
        invalidation: SessionInvalidation,
    ) -> Result<SessionInvalidationDecision> {
        let client_id = &invalidation.client_id;
        let transition = self.session_transitions.lock(client_id).await;
        let (sync_service, session, runtime, verification_resets) = {
            let mut runtimes = self.runtimes.write();

            let Some(current_runtime) = runtimes.get(client_id).cloned() else {
                return Ok(SessionInvalidationDecision::Stale);
            };
            let session = current_runtime.session();

            let sync_service = current_runtime.take_sync_service_if(|current_sync| {
                if current_sync.runtime_id() != invalidation.runtime_id
                    || !current_sync.belongs_to(&session)
                {
                    return false;
                }
                // Commit the cleanup target before retiring hard-invalidated
                // credentials. A stale invalidation cannot mark another runtime.
                if !invalidation.soft_logout {
                    self.record_retirement(client_id, session.store_id.as_ref(), current_runtime.desktop_generation);
                    if self.mark_explicitly_logged_out(client_id, session.store_id.as_ref()).is_err() {
                        tracing::warn!("Hard revocation marker failed; retiring the verified runtime and retrying its durable cleanup");
                    }
                }
                true
            });
            let Some(sync_service) = sync_service else {
                return Ok(SessionInvalidationDecision::Stale);
            };
            let removed_runtime = runtimes
                .remove(client_id)
                .expect("validated client runtime exists");
            debug_assert!(Arc::ptr_eq(&removed_runtime, &current_runtime));
            let verification_resets = removed_runtime.retire_observers();

            (sync_service, session, removed_runtime, verification_resets)
        };
        let proof = (!invalidation.soft_logout).then(|| {
            tungstn_ipc_types::events::AccountRetirementProof {
                generation: runtime.desktop_generation.to_string(),
                store_id: session.store_id.clone().map(String::from),
            }
        });
        self.invalidate_gif_search_auth(client_id);
        self.evict_warm_timelines(client_id);
        self.retire_voice(client_id).await;
        let space_service = runtime.take_and_close_space_service().await;
        drop(runtime);

        drop(space_service);
        drop(sync_service);
        drop(verification_resets);
        self.pause_client_for_teardown(client_id, &session).await;
        drop(session);

        if invalidation.soft_logout {
            self.mark_stored_session_invalidated(client_id, true);
        } else {
            self.remove_session_persistence_async(client_id).await;
        }

        Ok(SessionInvalidationDecision::Applied(
            SessionInvalidationPermit::new(transition, proof),
        ))
    }

    async fn retire_voice(&self, client_id: &str) {
        let voice = self.voice.read().upgrade();
        if let Some(voice) = voice {
            voice.retire_client(client_id).await;
        }
    }

    async fn pause_client_for_teardown(&self, client_id: &str, session: &ClientSession) {
        self.search.stop_account_work(client_id).await;
        if let Err(error) = session.client.pause().await {
            tracing::warn!(
                client_id,
                "Failed to pause client before teardown: {error:#}"
            );
        }
    }
}
