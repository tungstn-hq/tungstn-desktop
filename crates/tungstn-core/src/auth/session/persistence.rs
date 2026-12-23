//! Session credentials and durable explicit-sign-out barriers.
//!
//! A marker is written before logout retires the runtime. It contains no credentials
//! and survives failed deletion and process interruption. Only a deliberate new
//! login, after successful cleanup, may remove it. Account transitions serialize
//! that operation with logout/restore; the file lock also protects other accounts.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

use crate::{
    client::{ClientManager, ClientSession},
    error::{CoreError, Result},
};
use matrix_sdk::authentication::SessionTokens;
use sha2::{Digest, Sha256};
use tungstn_ipc_types::LogoutLocalCleanup;

use super::{
    StoredSession,
    store::{SessionStoreId, remove_store_dir, remove_store_dir_async, session_store_path},
};

/// Verified pre-cleanup proof for clearing an account's explicit-logout
/// barrier. Dropping this value without committing leaves the barrier intact.
pub(in crate::auth) struct ExplicitLoginClearance {
    client_id: String,
    retirement: Option<crate::client::Retirement>,
    receipt: Option<PathBuf>,
    store_path: PathBuf,
}

struct ExplicitLoginCleanupTarget {
    retirement: Option<crate::client::Retirement>,
    receipt: Option<PathBuf>,
    store_path: PathBuf,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum LogoutStore {
    Legacy {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pending: Option<String>,
        #[serde(default)]
        cleaned: bool,
    },
    Managed {
        store_id: SessionStoreId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pending: Option<String>,
        #[serde(default)]
        cleaned: bool,
    },
}

impl LogoutStore {
    fn mark_cleaned(&mut self) {
        match self {
            Self::Legacy { pending, cleaned }
            | Self::Managed {
                pending, cleaned, ..
            } => {
                *pending = None;
                *cleaned = true;
            }
        }
    }
    fn pending(&mut self) -> &mut Option<String> {
        match self {
            Self::Legacy { pending, .. } | Self::Managed { pending, .. } => pending,
        }
    }
}

pub(in crate::auth) fn sync_directory(path: &Path) -> std::io::Result<()> {
    // Windows does not support opening directories with File::open. File sync and
    // rename still apply there; Unix also persists the directory entry.
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// A dangling link still names saved state. Report its inaccessible target as an error.
pub(super) fn metadata_if_present(path: &Path) -> std::io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(entry) if entry.is_symlink() => fs::metadata(path).map(Some),
        Ok(entry) => Ok(Some(entry)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn remove_file_if_present(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

impl ClientManager {
    pub(in crate::auth) fn read_sessions_checked(&self) -> Result<Vec<StoredSession>> {
        match fs::read(&self.sessions_path) {
            Ok(data) => Ok(serde_json::from_slice(
                crate::storage_protection::unprotect_sessions(&mut zeroize::Zeroizing::new(data))?,
            )?),
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    && metadata_if_present(&self.sessions_path)?.is_none() =>
            {
                Ok(Vec::new())
            }
            Err(error) => Err(error.into()),
        }
    }

    pub(crate) fn migrate_session_credentials(&self) -> Result<()> {
        let _guard = self.session_persistence.lock();
        match fs::read(&self.sessions_path) {
            Ok(bytes) => {
                let mut bytes = zeroize::Zeroizing::new(bytes);
                if crate::storage_protection::is_protected_sessions(&bytes) {
                    crate::storage_protection::unprotect_sessions(&mut bytes)?;
                } else {
                    self.write_sessions(&serde_json::from_slice::<Vec<StoredSession>>(&bytes)?)?;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        remove_file_if_present(&self.sessions_path.with_extension("json.tmp"))?;
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn read_sessions(&self) -> Vec<StoredSession> {
        let _guard = self.session_persistence.lock();
        self.read_sessions_checked().expect("read session fixture")
    }

    /// A malformed locator must never silently select the legacy store.
    pub(in crate::auth) fn stored_store_id(
        &self,
        client_id: &str,
    ) -> Result<Option<SessionStoreId>> {
        let _guard = self.session_persistence.lock();
        Ok(self
            .read_sessions_checked()?
            .into_iter()
            .find(|session| session.client_id == client_id)
            .and_then(|session| session.store_id.clone()))
    }

    /// Caller holds session_persistence. Never leave a temporary credential copy.
    fn write_sessions(&self, sessions: &[StoredSession]) -> Result<()> {
        #[cfg(test)]
        if self
            .fail_session_writes
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return Err(std::io::Error::other("Simulated credential write failure").into());
        }
        let bytes = zeroize::Zeroizing::new(serde_json::to_vec(sessions)?);
        crate::private_storage::atomic_write(
            &self.sessions_path,
            &crate::storage_protection::protect_sessions(bytes)?,
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(in crate::auth) fn save_session(&self, session: &StoredSession) {
        let _guard = self.session_persistence.lock();
        let mut sessions = self.read_sessions_checked().expect("read session fixture");
        sessions.retain(|stored| stored.client_id != session.client_id);
        sessions.push(session.clone());
        self.write_sessions(&sessions)
            .expect("persist session fixture");
    }

    /// A credential-only restart barrier; unlike explicit logout it preserves
    /// the crypto store for reauthentication. It contains no secret material.
    fn refresh_marker_path(&self, client_id: &str) -> std::path::PathBuf {
        self.data_dir.join(format!(
            ".refresh-{:x}",
            Sha256::digest(client_id.as_bytes())
        ))
    }

    fn has_uncheckpointed_refresh(&self, client_id: &str) -> bool {
        metadata_if_present(&self.refresh_marker_path(client_id)).map_or(true, |m| m.is_some())
    }

    /// Establish the barrier before reading credentials: even a temporary read
    /// failure after SDK rotation must not leave the old token pair restorable.
    fn begin_session_checkpoint(&self, client_id: &str) -> Result<()> {
        fs::File::create(self.refresh_marker_path(client_id))?.sync_all()?;
        sync_directory(&self.data_dir)?;
        Ok(())
    }

    /// Caller holds session_persistence and has established the restart barrier.
    fn checkpoint_sessions(&self, client_id: &str, sessions: &[StoredSession]) -> Result<()> {
        self.write_sessions(sessions)?;
        remove_file_if_present(&self.refresh_marker_path(client_id))?;
        sync_directory(&self.data_dir)?;
        Ok(())
    }

    pub(super) fn checkpoint_client_session(&self, session: &ClientSession) -> Result<()> {
        let _guard = self.session_persistence.lock();
        if self.is_explicitly_logged_out(&session.id) {
            return Err(CoreError::msg("This account was explicitly logged out"));
        }
        self.begin_session_checkpoint(&session.id)?;
        // Read SDK tokens only after both registry and persistence locks. A
        // refresh callback may already be waiting to save an even newer pair.
        let stored =
            StoredSession::from_client(&session.id, &session.client, session.store_id.clone())?;
        let mut sessions = self.read_sessions_checked()?;
        sessions.retain(|existing| existing.client_id != session.id);
        sessions.push(stored);
        self.checkpoint_sessions(&session.id, &sessions)
    }

    pub(super) fn save_refreshed_session(&self, session: &ClientSession) -> Result<()> {
        let _guard = self.session_persistence.lock();
        self.begin_session_checkpoint(&session.id)?;
        let mut current =
            StoredSession::from_client(&session.id, &session.client, session.store_id.clone())?;
        let mut sessions = self.read_sessions_checked()?;
        let stored = sessions
            .iter_mut()
            .find(|stored| stored.client_id == session.id)
            .ok_or_else(|| CoreError::msg("The saved session is unavailable"))?;
        if stored.invalidated
            || self.is_explicitly_logged_out(&session.id)
            || !stored.same_identity(&current)
        {
            return Err(CoreError::msg("The saved session is no longer active"));
        }
        // Preserve all non-token state. A callback is never an account adoption
        // or permission to clear soft logout, change device, or change auth API.
        std::mem::swap(&mut stored.access_token, &mut current.access_token);
        std::mem::swap(&mut stored.refresh_token, &mut current.refresh_token);
        self.checkpoint_sessions(&session.id, &sessions)
    }

    /// A scoped pending restore may bar its old credentials, but cannot save
    /// candidate credentials before adoption. The caller holds registry authority.
    pub(super) fn mark_pending_restore_refreshed(&self, session: &ClientSession) -> Result<()> {
        let _guard = self.session_persistence.lock();
        self.begin_session_checkpoint(&session.id)
    }

    pub(super) fn reload_session_tokens(&self, session: &ClientSession) -> Result<SessionTokens> {
        let _guard = self.session_persistence.lock();
        let current =
            StoredSession::from_client(&session.id, &session.client, session.store_id.clone())?;
        let mut stored = self
            .read_sessions_checked()?
            .into_iter()
            .find(|stored| stored.client_id == session.id)
            .ok_or_else(|| CoreError::msg("The saved session is unavailable"))?;
        if stored.invalidated
            || self.is_explicitly_logged_out(&session.id)
            || self.has_uncheckpointed_refresh(&session.id)
            || !stored.same_identity(&current)
        {
            return Err(CoreError::msg("The saved session needs reauthentication"));
        }
        Ok(stored.take_tokens())
    }

    pub(in crate::auth) fn stored_session_checked(
        &self,
        client_id: &str,
    ) -> Result<Option<StoredSession>> {
        let _guard = self.session_persistence.lock();
        if self.retirement_barrier_exists(client_id)? {
            return Ok(None);
        }
        let mut session = self
            .read_sessions_checked()?
            .into_iter()
            .find(|s| s.client_id == client_id);
        if let Some(stored) = &mut session
            && metadata_if_present(&self.refresh_marker_path(client_id))?.is_some()
        {
            stored.invalidated = true;
            stored.soft_logout = true;
        }
        Ok(session)
    }

    #[cfg(test)]
    pub(in crate::auth) fn stored_session(&self, client_id: &str) -> Option<StoredSession> {
        self.stored_session_checked(client_id)
            .expect("read session fixture")
    }

    pub(in crate::auth) fn mark_stored_session_invalidated(
        &self,
        client_id: &str,
        soft_logout: bool,
    ) {
        let _guard = self.session_persistence.lock();
        let result = (|| -> Result<()> {
            let mut sessions = self.read_sessions_checked()?;
            if let Some(session) = sessions.iter_mut().find(|s| s.client_id == client_id) {
                session.invalidated = true;
                session.soft_logout = soft_logout;
                self.write_sessions(&sessions)?;
            }
            Ok(())
        })();
        if result.is_err() {
            tracing::error!("Failed to persist session invalidation");
        }
    }

    pub(in crate::auth) fn remove_stored_session(&self, client_id: &str) -> LogoutLocalCleanup {
        let _guard = self.session_persistence.lock();
        let result = (|| -> Result<()> {
            let mut sessions = self.read_sessions_checked()?;
            sessions.retain(|s| s.client_id != client_id);
            self.write_sessions(&sessions)?;
            remove_file_if_present(&self.sessions_path.with_extension("json.tmp"))?;
            remove_file_if_present(&self.refresh_marker_path(client_id))?;
            Ok(())
        })();
        if result.is_ok() {
            LogoutLocalCleanup::Complete
        } else {
            tracing::warn!(client_id, "Local credential cleanup incomplete");
            LogoutLocalCleanup::Incomplete
        }
    }

    pub(in crate::auth) fn logout_marker_path(&self, client_id: &str) -> std::path::PathBuf {
        // Bounded filename with no account-controlled path components or overlap
        // with a normal account's store directory.
        self.data_dir.join(format!(
            ".logout-{:x}",
            Sha256::digest(client_id.as_bytes())
        ))
    }

    pub(super) fn retirement_barrier_exists(&self, client_id: &str) -> Result<bool> {
        Ok(self.revocations.read().contains_key(client_id)
            || metadata_if_present(&self.retirement_path(client_id))?.is_some()
            || metadata_if_present(&self.logout_marker_path(client_id))?.is_some()
            || self
                .desktop_retirement(&format!("{:x}", Sha256::digest(client_id.as_bytes())))?
                .is_some())
    }

    pub(in crate::auth) fn is_explicitly_logged_out(&self, client_id: &str) -> bool {
        self.retirement_barrier_exists(client_id).unwrap_or(true)
    }

    pub(super) fn mark_explicitly_logged_out(
        &self,
        client_id: &str,
        store_id: Option<&SessionStoreId>,
    ) -> Result<()> {
        session_store_path(&self.data_dir, client_id, store_id)?;
        let marker = self.logout_marker_path(client_id);
        let target = match store_id {
            Some(id) => LogoutStore::Managed {
                store_id: id.clone(),
                pending: Some(client_id.to_owned()),
                cleaned: false,
            },
            None => LogoutStore::Legacy {
                pending: Some(client_id.to_owned()),
                cleaned: false,
            },
        };
        crate::private_storage::atomic_write(&marker, &serde_json::to_vec(&target)?)?;
        Ok(())
    }

    /// New markers retain the cleanup owner only until every local deletion
    /// succeeds. The marker then remains as the independent restart barrier.
    pub(crate) fn retry_pending_cleanup(&self) -> Result<()> {
        let mut markers = Vec::new();
        let mut completed = std::collections::HashSet::new();
        let mut pending = std::collections::HashSet::new();
        let mut candidates = HashMap::new();
        for entry in fs::read_dir(&self.data_dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let kind = entry.file_type()?;
            if kind.is_dir() {
                candidates.insert(self.logout_marker_path(name), name.to_owned());
            } else if kind.is_file()
                && let Some(hash) = name.strip_prefix(".account-runtime-")
                && hash.len() == 64
                && hash.bytes().all(|b| b.is_ascii_hexdigit())
            {
                match self.desktop_retirement(hash) {
                    Ok(Some(record)) => {
                        candidates
                            .insert(self.logout_marker_path(&record.owner), record.owner.clone());
                        if self.persist_retirement(&record).is_err() {
                            tracing::warn!("Native retirement recovery remains pending");
                        }
                        pending.insert(record.owner);
                    }
                    Ok(None) => {}
                    Err(_) => tracing::warn!("Desktop retirement recovery remains pending"),
                }
            } else if kind.is_file()
                && name.strip_prefix(".retirement-").is_some_and(|hash| {
                    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
                })
            {
                let Ok(record) =
                    serde_json::from_slice::<crate::client::Retirement>(&fs::read(entry.path())?)
                else {
                    tracing::warn!("Unreadable retirement journal; this account remains barred");
                    continue;
                };
                if self.retirement_path(&record.owner) == entry.path()
                    && session_store_path(&self.data_dir, &record.owner, record.store_id.as_ref())
                        .is_ok()
                {
                    candidates.insert(self.logout_marker_path(&record.owner), record.owner.clone());
                    pending.insert(record.owner);
                }
            } else if kind.is_file()
                && name.strip_prefix(".logout-").is_some_and(|hash| {
                    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
                })
            {
                let bytes = fs::read(entry.path())?;
                let parsed = if bytes.is_empty() {
                    LogoutStore::Legacy {
                        pending: None,
                        cleaned: false,
                    }
                } else if let Ok(value) = serde_json::from_slice(&bytes) {
                    value
                } else {
                    tracing::warn!("Retired account marker is unreadable; restore remains barred");
                    continue;
                };
                match &parsed {
                    LogoutStore::Legacy { cleaned: true, .. }
                    | LogoutStore::Managed { cleaned: true, .. } => {
                        completed.insert(entry.path());
                    }
                    _ => markers.push((entry.path(), parsed)),
                }
            }
        }
        pending.retain(|id| !completed.contains(&self.logout_marker_path(id)));
        if !markers.is_empty() {
            pending.extend(self.recover_legacy_logout_markers(markers, candidates)?);
        }
        for owner in pending {
            let (credentials, store) = self.remove_session_persistence(&owner);
            if credentials != LogoutLocalCleanup::Complete || store != LogoutLocalCleanup::Complete
            {
                tracing::warn!("Retired account cleanup is pending");
            }
        }
        Ok(())
    }

    fn recover_legacy_logout_markers(
        &self,
        markers: Vec<(PathBuf, LogoutStore)>,
        mut candidates: HashMap<PathBuf, String>,
    ) -> Result<Vec<String>> {
        let mut owners = Vec::new();
        let stored = self.read_sessions_checked()?;
        let mut ids = self.search.stored_account_ids()?;
        if let Some(emoji) = &self.emoji_healing {
            ids.extend(emoji.stored_account_ids());
        }
        ids.extend(stored.iter().map(|s| s.client_id.clone()));
        for id in ids {
            candidates.insert(self.logout_marker_path(&id), id);
        }
        for (path, mut marker) in markers {
            if let Some(owner) = marker
                .pending()
                .take()
                .or_else(|| candidates.get(&path).cloned())
            {
                if self.logout_marker_path(&owner) != path {
                    continue;
                }
                // A corrupt/stale managed locator never authorizes deletion of
                // another account's live store.
                if let LogoutStore::Managed { store_id, .. } = &marker
                    && stored.iter().any(|s| {
                        s.store_id.as_ref() == Some(store_id)
                            && self.logout_marker_path(&s.client_id) != path
                    })
                {
                    tracing::warn!("Retired store locator belongs to another saved account");
                    continue;
                }
                owners.push(owner);
            } else {
                if let LogoutStore::Managed { store_id, .. } = &marker {
                    if stored.iter().any(|s| s.store_id.as_ref() == Some(store_id)) {
                        continue;
                    }
                    let target = super::store::managed_store_path(&self.data_dir, store_id);
                    remove_store_dir(&target)?;
                }
                self.clear_legacy_blobs()?;
                marker.mark_cleaned();
                crate::private_storage::atomic_write(&path, &serde_json::to_vec(&marker)?)?;
            }
        }
        Ok(owners)
    }

    fn finish_cleanup_marker(&self, client_id: &str) -> Result<()> {
        let marker = self.logout_marker_path(client_id);
        if let Some(record) = self.retirement(client_id)? {
            // A genuine hard revocation may have lost the original .logout write.
            self.persist_retirement(&record)?;
            if !marker.is_file() {
                return Ok(());
            }
        }
        let bytes = fs::read(&marker)?;
        let mut target = if bytes.is_empty() {
            LogoutStore::Legacy {
                pending: None,
                cleaned: false,
            }
        } else {
            serde_json::from_slice(&bytes)?
        };
        target.mark_cleaned();
        crate::private_storage::atomic_write(&marker, &serde_json::to_vec(&target)?)?;
        Ok(())
    }

    fn store_for_cleanup(&self, client_id: &str) -> Result<std::path::PathBuf> {
        let store_id = if let Some(record) = self.retirement(client_id)? {
            record.store_id
        } else {
            match fs::read(self.logout_marker_path(client_id)) {
                // Empty pre-locator markers refer to the legacy account directory.
                Ok(bytes) if bytes.is_empty() => None,
                Ok(bytes) => match serde_json::from_slice::<LogoutStore>(&bytes)? {
                    LogoutStore::Legacy { .. } => None,
                    LogoutStore::Managed { store_id, .. } => Some(store_id),
                },
                Err(error)
                    if error.kind() == std::io::ErrorKind::NotFound
                        && metadata_if_present(&self.logout_marker_path(client_id))?.is_none() =>
                {
                    let id = self.stored_store_id(client_id)?;
                    // Keep the target durable even if deleting credentials succeeds
                    // and deleting the store fails, including hard invalidation.
                    self.mark_explicitly_logged_out(client_id, id.as_ref())?;
                    id
                }
                Err(error) => return Err(error.into()),
            }
        };
        if let Some(id) = &store_id {
            let _guard = self.session_persistence.lock();
            match self.read_sessions_checked() {
                Ok(records)
                    if records
                        .iter()
                        .any(|s| s.client_id != client_id && s.store_id.as_ref() == Some(id)) =>
                {
                    return Err(CoreError::msg(
                        "Retired store locator belongs to another saved account",
                    ));
                }
                Err(error) if !self.revocations.read().contains_key(client_id) => {
                    return Err(error);
                }
                _ => {}
            }
        }
        session_store_path(&self.data_dir, client_id, store_id.as_ref())
    }

    fn finish_remove_session_persistence(
        &self,
        client_id: &str,
        caches: Result<()>,
        credentials: LogoutLocalCleanup,
        store: LogoutLocalCleanup,
    ) -> (LogoutLocalCleanup, LogoutLocalCleanup) {
        if caches.is_err() || store != LogoutLocalCleanup::Complete {
            return (credentials, LogoutLocalCleanup::Incomplete);
        }
        if credentials == LogoutLocalCleanup::Complete
            && self.finish_cleanup_marker(client_id).is_err()
        {
            return (credentials, LogoutLocalCleanup::Incomplete);
        }
        (credentials, store)
    }

    fn remove_session_persistence_at(
        &self,
        client_id: &str,
        store_path: &Path,
    ) -> (LogoutLocalCleanup, LogoutLocalCleanup) {
        let caches = self.clear_local_account_data(client_id);
        let credentials = self.remove_stored_session(client_id);
        let store = match remove_store_dir(store_path) {
            Ok(()) => LogoutLocalCleanup::Complete,
            Err(_) => {
                tracing::warn!(client_id, "Local device store cleanup incomplete");
                LogoutLocalCleanup::Incomplete
            }
        };
        self.finish_remove_session_persistence(client_id, caches, credentials, store)
    }

    async fn remove_session_persistence_at_async(
        &self,
        client_id: &str,
        store_path: &Path,
    ) -> (LogoutLocalCleanup, LogoutLocalCleanup) {
        let caches = self.clear_local_account_data(client_id);
        let credentials = self.remove_stored_session(client_id);
        let store = match remove_store_dir_async(store_path).await {
            Ok(()) => LogoutLocalCleanup::Complete,
            Err(_) => {
                tracing::warn!(client_id, "Local device store cleanup incomplete");
                LogoutLocalCleanup::Incomplete
            }
        };
        self.finish_remove_session_persistence(client_id, caches, credentials, store)
    }

    pub(super) fn remove_session_persistence(
        &self,
        client_id: &str,
    ) -> (LogoutLocalCleanup, LogoutLocalCleanup) {
        let store_path = match self.store_for_cleanup(client_id) {
            Ok(path) => path,
            Err(_) => {
                tracing::warn!(client_id, "Local device store cleanup target unavailable");
                return (
                    LogoutLocalCleanup::Incomplete,
                    LogoutLocalCleanup::Incomplete,
                );
            }
        };
        self.remove_session_persistence_at(client_id, &store_path)
    }

    pub(super) async fn remove_session_persistence_async(
        &self,
        client_id: &str,
    ) -> (LogoutLocalCleanup, LogoutLocalCleanup) {
        let store_path = match self.store_for_cleanup(client_id) {
            Ok(path) => path,
            Err(_) => {
                tracing::warn!(client_id, "Local device store cleanup target unavailable");
                return (
                    LogoutLocalCleanup::Incomplete,
                    LogoutLocalCleanup::Incomplete,
                );
            }
        };
        self.remove_session_persistence_at_async(client_id, &store_path)
            .await
    }

    fn clear_local_account_data(&self, client_id: &str) -> Result<()> {
        let search = self.search.retire_account(client_id);
        let emoji = self
            .emoji_healing
            .as_ref()
            .map(|store| store.forget_account(client_id))
            .transpose();
        let prefs = self
            .preferences
            .as_ref()
            .map(|store| store.forget_account(client_id))
            .transpose();
        let blobs = self.clear_legacy_blobs();
        search
            .and(emoji.map(|_| ()))
            .and(prefs.map(|_| ()))
            .and(blobs)
    }

    fn clear_legacy_blobs(&self) -> Result<()> {
        // Historical content-addressed cache entries contain no account
        // identity. Discard these rebuildable blobs for every local account.
        for directory in ["emoji", "media"] {
            let path = self.data_dir.join("cache").join(directory);
            match fs::read_dir(path) {
                Ok(entries) => {
                    for entry in entries {
                        let entry = entry?;
                        if entry.file_type()?.is_file() {
                            remove_file_if_present(&entry.path())?;
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }

    fn prepare_explicit_login_targets(
        &self,
        client_id: &str,
    ) -> Result<Option<ExplicitLoginCleanupTarget>> {
        if !self.is_explicitly_logged_out(client_id) {
            return Ok(None);
        }
        let retirement = self.retirement(client_id)?;
        let receipt = retirement
            .as_ref()
            .map(|record| self.verify_cleanup_receipt(record))
            .transpose()?;
        let store_path = self.store_for_cleanup(client_id).map_err(|_| {
            tracing::warn!(client_id, "Local device store cleanup target unavailable");
            CoreError::msg("Previous logout cleanup must finish before signing in again")
        })?;
        Ok(Some(ExplicitLoginCleanupTarget {
            retirement,
            receipt,
            store_path,
        }))
    }

    /// Phase 1 of explicit-login barrier clearance: verify retirement receipts
    /// and remove persisted local state without clearing the durable logout
    /// barrier yet.
    ///
    /// Must be called under the account transition lock, before building a client.
    #[cfg(test)]
    pub(in crate::auth) fn prepare_explicit_login_cleanup(
        &self,
        client_id: &str,
    ) -> Result<Option<ExplicitLoginClearance>> {
        let Some(target) = self.prepare_explicit_login_targets(client_id)? else {
            return Ok(None);
        };
        let (credentials, store) =
            self.remove_session_persistence_at(client_id, &target.store_path);
        if credentials != LogoutLocalCleanup::Complete || store != LogoutLocalCleanup::Complete {
            return Err(CoreError::msg(
                "Previous logout cleanup must finish before signing in again",
            ));
        }
        Ok(Some(ExplicitLoginClearance {
            client_id: client_id.to_owned(),
            retirement: target.retirement,
            receipt: target.receipt,
            store_path: target.store_path,
        }))
    }

    /// Async phase 1 of explicit-login barrier clearance: verify retirement
    /// receipts and remove persisted local state off Tokio worker threads
    /// without clearing the durable logout barrier yet.
    ///
    /// Must be called under the account transition lock, before building a client.
    pub(in crate::auth) async fn prepare_explicit_login_cleanup_async(
        &self,
        client_id: &str,
    ) -> Result<Option<ExplicitLoginClearance>> {
        let Some(target) = self.prepare_explicit_login_targets(client_id)? else {
            return Ok(None);
        };
        let (credentials, store) = self
            .remove_session_persistence_at_async(client_id, &target.store_path)
            .await;
        if credentials != LogoutLocalCleanup::Complete || store != LogoutLocalCleanup::Complete {
            return Err(CoreError::msg(
                "Previous logout cleanup must finish before signing in again",
            ));
        }
        Ok(Some(ExplicitLoginClearance {
            client_id: client_id.to_owned(),
            retirement: target.retirement,
            receipt: target.receipt,
            store_path: target.store_path,
        }))
    }

    /// Phase 2 of explicit-login barrier clearance: fail-closed re-verification
    /// with zero sleep, generation witness update, and durable barrier removal.
    ///
    /// Must be called under the account transition lock after
    /// [`Self::prepare_explicit_login_cleanup_async`] completes, while holding
    /// any attempt cancellation guard so cancelled attempts never clear a
    /// logout barrier.
    pub(in crate::auth) fn commit_explicit_login_clearance(
        &self,
        client_id: &str,
        clearance: ExplicitLoginClearance,
    ) -> Result<()> {
        if clearance.client_id != client_id {
            return Err(CoreError::msg(
                "Explicit login clearance does not match account",
            ));
        }
        if metadata_if_present(&clearance.store_path)?.is_some() {
            return Err(CoreError::msg(
                "Previous logout cleanup must finish before signing in again",
            ));
        }
        // Electron profiles can share this native store while keeping separate
        // draft/download directories. A returning profile must know which
        // retirement its own files have survived, even after re-adoption.
        let hash = Sha256::digest(client_id.as_bytes());
        let generation = clearance
            .retirement
            .as_ref()
            .map_or_else(uuid::Uuid::new_v4, |record| record.generation);
        crate::private_storage::atomic_write(
            &self.data_dir.join(format!(".last-retirement-{hash:x}")),
            generation.to_string().as_bytes(),
        )?;
        self.search.allow_account(client_id)?;
        remove_file_if_present(&self.logout_marker_path(client_id))?;
        if let Some(receipt) = clearance.receipt {
            remove_file_if_present(&self.retirement_path(client_id))?;
            sync_directory(&self.data_dir)?;
            remove_file_if_present(&receipt)?;
            self.revocations.write().remove(client_id);
        }
        sync_directory(&self.data_dir)?;
        Ok(())
    }

    /// Must be called under the account transition lock, before building a client.
    #[cfg(test)]
    pub(in crate::auth) fn prepare_explicit_login(&self, client_id: &str) -> Result<()> {
        if let Some(clearance) = self.prepare_explicit_login_cleanup(client_id)? {
            self.commit_explicit_login_clearance(client_id, clearance)?;
        }
        Ok(())
    }

    /// Async counterpart to explicit-login preparation. Must be called under
    /// the account transition lock, before building a client.
    pub(in crate::auth) async fn prepare_explicit_login_async(
        &self,
        client_id: &str,
    ) -> Result<()> {
        if let Some(clearance) = self.prepare_explicit_login_cleanup_async(client_id).await? {
            self.commit_explicit_login_clearance(client_id, clearance)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod preference_retirement_tests {
    use crate::App;
    use crate::config::{self, PreferenceValue};

    #[test]
    fn clear_local_account_data_erases_retired_account_preferences_from_disk() {
        let dir = tempfile::tempdir().expect("tempdir");
        let app = App::new(dir.path().to_path_buf()).expect("open app");
        let alice = "@alice:example.org";
        let bob = "@bob:example.org";

        app.preferences().set(
            &format!("accounts.{alice}.rooms.!secret:example.org.notifications.sound.message"),
            PreferenceValue::String("custom:550e8400-e29b-41d4-a716-446655440000.ogg".to_owned()),
        );
        app.preferences().set(
            &format!("accounts.{alice}.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://gifs.example.org".to_owned()),
        );
        app.preferences().set(
            &format!("accounts.{bob}.privacy.mark_read"),
            PreferenceValue::Bool(true),
        );
        app.preferences().set(
            config::keys::THEME,
            PreferenceValue::String("dark".to_owned()),
        );

        app.clients()
            .clear_local_account_data(alice)
            .expect("clear local account data");

        let disk = std::fs::read_to_string(dir.path().join("preferences.json"))
            .expect("read preferences.json");
        assert!(!disk.contains(alice));
        assert!(!disk.contains("!secret:example.org"));
        assert!(disk.contains(bob));
        assert!(disk.contains(config::keys::THEME));
    }
}
