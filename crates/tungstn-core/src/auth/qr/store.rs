//! Non-secret reservations for stores that do not yet belong to an account.
//! Never use an account's logout marker to dispose of a candidate.

use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

use parking_lot::Mutex;
use uuid::Uuid;

#[cfg(test)]
use crate::auth::session::store::remove_store_dir;
use crate::{
    auth::{
        SessionStoreId,
        session::{
            persistence::sync_directory,
            store::{managed_store_path, remove_store_dir_async},
        },
    },
    client::ClientManager,
    error::{CoreError, Result},
};

#[derive(Default)]
pub(super) struct CandidateStores {
    active: Mutex<HashSet<SessionStoreId>>,
}

struct ClaimedAbandonedStores<'a> {
    active: &'a Mutex<HashSet<SessionStoreId>>,
    ids: Vec<SessionStoreId>,
}

impl Drop for ClaimedAbandonedStores<'_> {
    fn drop(&mut self) {
        let mut active = self.active.lock();
        for id in &self.ids {
            active.remove(id);
        }
    }
}

pub(super) struct Reservation {
    manager: Arc<ClientManager>,
    pub(super) id: SessionStoreId,
    pub(super) path: PathBuf,
    marker: PathBuf,
}

fn write_reservation_marker(data_dir: &Path, pending: &Path, marker: &Path) -> Result<()> {
    fs::create_dir_all(pending)?;
    // Reserve before the SDK can create SQLite files, including failed or
    // interrupted construction. No credential is persisted here.
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(marker)?;
    if let Err(error) = file.write_all(b"1\n").and_then(|()| file.sync_all()) {
        drop(file);
        // No SDK store can exist yet; remove the partial marker so a failed
        // write cannot leave a 0-byte file that permanently blocks cleanup.
        let _ = fs::remove_file(marker);
        return Err(error.into());
    }
    sync_directory(pending)?;
    sync_directory(&data_dir.join(".session-stores"))?;
    sync_directory(data_dir)?;
    Ok(())
}

fn read_pending_qr_reservations(
    pending: &Path,
    active: &HashSet<SessionStoreId>,
) -> Result<Option<Vec<(SessionStoreId, PathBuf)>>> {
    let entries = match fs::read_dir(pending) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    // Validate every non-active reservation before deleting anything. Unknown
    // formats, malformed names and unreadable credentials must never imply
    // orphaned. Active IDs are skipped after parsing their name because their
    // marker files may be mid-write (in `allocate_async`) or mid-unlink (in
    // `cleanup_async`, `adopted`, or another concurrent cleanup).
    let mut reservations = Vec::new();
    for entry in entries {
        let entry = entry?;
        let id = entry
            .file_name()
            .into_string()
            .map_err(|_| CoreError::msg("Invalid QR store reservation"))?;
        let id = SessionStoreId::try_from(id).map_err(CoreError::msg)?;
        if active.contains(&id) {
            continue;
        }
        if !entry.file_type()?.is_file() || fs::read(entry.path())? != b"1\n" {
            return Err(CoreError::msg("Invalid QR store reservation"));
        }
        reservations.push((id, entry.path()));
    }
    Ok(Some(reservations))
}

impl Reservation {
    pub(super) async fn allocate_async(manager: &Arc<ClientManager>) -> Result<Self> {
        manager.cleanup_abandoned_qr_stores_async().await?;
        let id: SessionStoreId = Uuid::new_v4().into();
        let path = managed_store_path(&manager.data_dir, &id);
        let pending = manager.qr_pending_directory();
        let marker = pending.join(String::from(id.clone()));
        // Claim `id` in `active` before creating the marker file so concurrent
        // abandoned-store cleanup never observes an in-flight allocation.
        let reservation = {
            let mut active = manager.qr_logins.stores.active.lock();
            active.insert(id.clone());
            Self {
                manager: manager.clone(),
                id,
                path,
                marker,
            }
        };
        tokio::task::spawn_blocking(move || -> Result<Self> {
            write_reservation_marker(&reservation.manager.data_dir, &pending, &reservation.marker)?;
            Ok(reservation)
        })
        .await
        .map_err(|_| CoreError::msg("QR store reservation task failed"))?
    }

    #[cfg(test)]
    pub(super) fn allocate(manager: &Arc<ClientManager>) -> Result<Self> {
        manager.cleanup_abandoned_qr_stores()?;
        let mut active = manager.qr_logins.stores.active.lock();
        let pending = manager.qr_pending_directory();
        let id: SessionStoreId = Uuid::new_v4().into();
        let path = managed_store_path(&manager.data_dir, &id);
        let marker = pending.join(String::from(id.clone()));
        write_reservation_marker(&manager.data_dir, &pending, &marker)?;
        active.insert(id.clone());
        Ok(Self {
            manager: manager.clone(),
            id,
            path,
            marker,
        })
    }

    pub(super) fn adopted(&self) {
        // A crash or failed unlink here is harmless: the atomic session record
        // is checked before abandoned reservations are ever deleted.
        if fs::remove_file(&self.marker).is_err() {
            tracing::warn!("Adopted QR store reservation cleanup remains pending");
        }
    }

    fn is_referenced(&self) -> Result<bool> {
        let runtimes = self.manager.runtimes.read();
        let _persistence = self.manager.session_persistence.lock();
        let saved = self.manager.read_sessions_checked()?;
        Ok(runtimes
            .values()
            .any(|runtime| runtime.session().store_id.as_ref() == Some(&self.id))
            || saved
                .iter()
                .any(|session| session.store_id.as_ref() == Some(&self.id)))
    }

    /// Call only after SDK tasks and store owners are released. If a checkpoint
    /// partially committed, its saved store remains protected until logout.
    pub(super) async fn cleanup_async(&self) -> Result<()> {
        if self.is_referenced()? {
            // A failed checkpoint can leave credentials behind a refresh
            // barrier. Keep its locator so no later cleanup guesses a path.
            return Err(CoreError::msg(
                "QR store is still referenced by a saved session",
            ));
        }
        remove_store_dir_async(&self.path).await?;
        let marker = self.marker.clone();
        let pending = self.manager.qr_pending_directory();
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            fs::remove_file(&marker)?;
            sync_directory(&pending)?;
            Ok(())
        })
        .await
        .map_err(|_| CoreError::msg("QR store marker cleanup task failed"))??;
        Ok(())
    }

    /// Call only after SDK tasks and store owners are released. If a checkpoint
    /// partially committed, its saved store remains protected until logout.
    #[cfg(test)]
    pub(super) fn cleanup(&self) -> Result<()> {
        let _active = self.manager.qr_logins.stores.active.lock();
        if self.is_referenced()? {
            // A failed checkpoint can leave credentials behind a refresh
            // barrier. Keep its locator so no later cleanup guesses a path.
            return Err(CoreError::msg(
                "QR store is still referenced by a saved session",
            ));
        }
        remove_store_dir(&self.path)?;
        fs::remove_file(&self.marker)?;
        sync_directory(&self.manager.qr_pending_directory())?;
        Ok(())
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.manager.qr_logins.stores.active.lock().remove(&self.id);
    }
}

impl ClientManager {
    fn qr_pending_directory(&self) -> PathBuf {
        self.data_dir.join(".session-stores").join(".pending-qr")
    }

    fn classify_abandoned_qr_reservations(
        &self,
        active: &HashSet<SessionStoreId>,
        reservations: Vec<(SessionStoreId, PathBuf)>,
    ) -> Result<Vec<(SessionStoreId, PathBuf, bool)>> {
        let runtimes = self.runtimes.read();
        let _persistence = self.session_persistence.lock();
        let saved = self.read_sessions_checked()?;
        Ok(reservations
            .into_iter()
            .filter(|(id, _)| !active.contains(id))
            .map(|(id, marker)| {
                let referenced = saved
                    .iter()
                    .any(|session| session.store_id.as_ref() == Some(&id))
                    || runtimes
                        .values()
                        .any(|runtime| runtime.session().store_id.as_ref() == Some(&id));
                (id, marker, referenced)
            })
            .collect())
    }

    pub(in crate::auth) async fn cleanup_abandoned_qr_stores_async(&self) -> Result<()> {
        let pending = self.qr_pending_directory();
        let (actions, _claim) = {
            let mut active = self.qr_logins.stores.active.lock();
            let Some(reservations) = read_pending_qr_reservations(&pending, &active)? else {
                return Ok(());
            };
            let actions = self.classify_abandoned_qr_reservations(&active, reservations)?;
            let mut claimed_ids = Vec::with_capacity(actions.len());
            for (id, _, _) in &actions {
                if active.insert(id.clone()) {
                    claimed_ids.push(id.clone());
                }
            }
            (
                actions,
                ClaimedAbandonedStores {
                    active: &self.qr_logins.stores.active,
                    ids: claimed_ids,
                },
            )
        };
        for (id, marker, referenced) in actions {
            if !referenced {
                remove_store_dir_async(&managed_store_path(&self.data_dir, &id)).await?;
            }
            tokio::task::spawn_blocking(move || fs::remove_file(marker))
                .await
                .map_err(|_| CoreError::msg("QR store marker cleanup task failed"))??;
        }
        tokio::task::spawn_blocking(move || sync_directory(&pending))
            .await
            .map_err(|_| CoreError::msg("QR store directory sync task failed"))??;
        Ok(())
    }

    #[cfg(test)]
    pub(in crate::auth) fn cleanup_abandoned_qr_stores(&self) -> Result<()> {
        let active = self.qr_logins.stores.active.lock();
        let pending = self.qr_pending_directory();
        let Some(reservations) = read_pending_qr_reservations(&pending, &active)? else {
            return Ok(());
        };
        let actions = self.classify_abandoned_qr_reservations(&active, reservations)?;
        for (id, marker, referenced) in actions {
            if !referenced {
                remove_store_dir(&managed_store_path(&self.data_dir, &id))?;
            }
            fs::remove_file(marker)?;
        }
        sync_directory(&pending)?;
        Ok(())
    }
}
