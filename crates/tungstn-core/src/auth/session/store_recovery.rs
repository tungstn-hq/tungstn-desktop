use std::{path::Path, sync::Arc};

use matrix_sdk::store::RoomLoadSettings;
use tungstn_ipc_types::{LogoutLocalCleanup, SessionRestoreReport};

use crate::{
    auth::client_factory::AuthenticationClientBuildRequest,
    client::ClientManager,
    error::{CoreError, Result},
};

use super::{
    persistence::metadata_if_present, reset_local_client_store_async, store::session_store_path,
};

fn store_directory_exists(path: &Path) -> Result<bool> {
    match metadata_if_present(path)? {
        Some(entry) if entry.is_dir() => Ok(true),
        Some(_) => Err(CoreError::msg("Saved account store is not a directory")),
        None => Ok(false),
    }
}

enum RestoreAccount {
    Available,
    Reauthenticate,
    Removed,
}

impl ClientManager {
    /// Return the available accounts for callers that only consume account IDs.
    pub async fn restore_sessions(self: &Arc<Self>) -> Vec<String> {
        self.restore_sessions_with_status().await.client_ids
    }

    /// Restore saved sessions independently. A failed read never authorizes credential cleanup.
    pub async fn restore_sessions_with_status(self: &Arc<Self>) -> SessionRestoreReport {
        if self.cleanup_abandoned_qr_stores_async().await.is_err() {
            tracing::warn!("Unused QR sign-in store cleanup remains pending");
        }
        let mut report = SessionRestoreReport::default();
        let snapshot = {
            let _guard = self.session_persistence.lock();
            self.read_sessions_checked()
        };
        let Ok(stored) = snapshot else {
            tracing::warn!("Could not read saved session manifest");
            report.client_ids = self.client_ids();
            report.needs_retry = true;
            return report;
        };

        for mut snapshot in stored {
            let client_id = std::mem::take(&mut snapshot.client_id);
            drop(snapshot);
            match self.restore_saved_session(&client_id).await {
                Ok(RestoreAccount::Available) => report.client_ids.push(client_id),
                Ok(RestoreAccount::Reauthenticate) => {
                    report.soft_logout_client_ids.push(client_id);
                }
                Ok(RestoreAccount::Removed) => {}
                Err(_) => {
                    // Parse and SDK errors may include values from the credential file.
                    tracing::warn!(client_id, "Could not restore saved account");
                    if self.get_client(&client_id).is_some() {
                        report.client_ids.push(client_id);
                    }
                    report.needs_retry = true;
                }
            }
        }
        // An earlier account may have logged out while we awaited a later store.
        let runtimes = self.runtimes.read();
        report.client_ids.retain(|id| runtimes.contains_key(id));
        report
    }

    async fn restore_saved_session(self: &Arc<Self>, client_id: &str) -> Result<RestoreAccount> {
        let _transition = self.session_transitions.lock(client_id).await;
        if self.retirement_barrier_exists(client_id)? {
            let (credentials, store) = self.remove_session_persistence_async(client_id).await;
            if credentials != LogoutLocalCleanup::Complete || store != LogoutLocalCleanup::Complete
            {
                return Err(CoreError::msg("Retired account cleanup remains pending"));
            }
            return Ok(RestoreAccount::Removed);
        }
        let Some(stored) = self.stored_session_checked(client_id)? else {
            return Ok(RestoreAccount::Removed);
        };
        if stored.invalidated {
            return Ok(if stored.soft_logout {
                RestoreAccount::Reauthenticate
            } else {
                RestoreAccount::Removed
            });
        }
        if self.get_client(client_id).is_some() {
            return Ok(RestoreAccount::Available);
        }

        let store_id = stored.store_id.clone();
        let db_path = session_store_path(&self.data_dir, client_id, store_id.as_ref())?;
        // On Windows a non-directory parent can make its child appear missing.
        // Check the managed root itself before retiring any saved credentials.
        if store_id.is_some()
            && let Some(root) = db_path.parent()
        {
            store_directory_exists(root)?;
        }
        if !store_directory_exists(&db_path)? {
            return self.retire_stale_credentials(client_id);
        }

        let url = url::Url::parse(&stored.homeserver_url)?;
        let client = match self
            .authentication_client_factory
            .build(AuthenticationClientBuildRequest::sqlite(
                url,
                db_path.clone(),
            ))
            .await
        {
            Ok(client) => client,
            Err(error) if error.is_crypto_store_mismatch() => {
                tracing::warn!(client_id, "Removing mismatched crypto store");
                reset_local_client_store_async(&db_path).await?;
                return self.retire_stale_credentials(client_id);
            }
            Err(error) => return Err(error),
        };
        let auth_session = stored.into_auth_session()?;
        let restoring = self.prepare_restoring_client_session(client_id, client, store_id)?;
        restoring
            .session
            .client
            .restore_session_with(auth_session, RoomLoadSettings::All)
            .await?;
        restoring.session.hydrate_hidden_vault_rooms().await;
        let adopted = self.commit_client_session(restoring.session.clone())?;
        drop(restoring);
        if adopted && let Err(e) = self.start_sync(client_id).await {
            tracing::warn!(
                client_id,
                "Failed to start sync for restored session: {e:#}"
            );
        }

        Ok(RestoreAccount::Available)
    }

    fn retire_stale_credentials(&self, client_id: &str) -> Result<RestoreAccount> {
        if self.remove_stored_session(client_id) == LogoutLocalCleanup::Complete {
            Ok(RestoreAccount::Removed)
        } else {
            Err(CoreError::msg("Could not retire stale credentials"))
        }
    }
}

#[cfg(test)]
mod store_recovery_tests;
