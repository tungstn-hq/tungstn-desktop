//! Stable store identities for authentication flows that learn the account late.
//!
//! The identity is checkpointed with credentials, never in a separate pointer.
//! Legacy sessions keep their account directory; an opaque ID names a directory
//! below the managed store root without moving a live SQLite connection.

use std::{
    io,
    path::{Component, Path, PathBuf},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{CoreError, Result};

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub(crate) struct SessionStoreId(String);

impl From<Uuid> for SessionStoreId {
    fn from(id: Uuid) -> Self {
        Self(id.to_string())
    }
}

impl From<SessionStoreId> for String {
    fn from(id: SessionStoreId) -> Self {
        id.0
    }
}

impl TryFrom<String> for SessionStoreId {
    type Error = &'static str;

    fn try_from(value: String) -> std::result::Result<Self, Self::Error> {
        let id = Uuid::parse_str(&value).map_err(|_| "Invalid session store identity")?;
        if id.to_string() != value {
            return Err("Invalid session store identity");
        }
        Ok(Self(value))
    }
}

pub(crate) fn session_store_path(
    data_dir: &Path,
    client_id: &str,
    store_id: Option<&SessionStoreId>,
) -> Result<PathBuf> {
    // Validate legacy names on every platform, including credentials written on
    // another OS. A corrupt record must not redirect restore or logout cleanup.
    let mut components = Path::new(client_id).components();
    let directory_name = client_id.trim_end_matches([' ', '.']);
    if !matches!(components.next(), Some(Component::Normal(_)))
        || components.next().is_some()
        || client_id.contains(['/', '\\', ':', '\0'])
        || [".session-stores", "search"]
            .iter()
            .any(|reserved| directory_name.eq_ignore_ascii_case(reserved))
    {
        return Err(CoreError::msg("Invalid account store identity"));
    }
    Ok(match store_id {
        Some(id) => managed_store_path(data_dir, id),
        None => data_dir.join(client_id),
    })
}

pub(in crate::auth) fn managed_store_path(data_dir: &Path, id: &SessionStoreId) -> PathBuf {
    data_dir.join(".session-stores").join(&id.0)
}

#[cfg(any(windows, test))]
const WINDOWS_ERROR_ACCESS_DENIED: i32 = 5;
#[cfg(any(windows, test))]
const WINDOWS_ERROR_SHARING_VIOLATION: i32 = 32;
#[cfg(any(windows, test))]
const WINDOWS_ERROR_LOCK_VIOLATION: i32 = 33;
#[cfg(any(windows, test))]
const WINDOWS_ERROR_DIR_NOT_EMPTY: i32 = 145;
#[cfg(any(windows, test))]
const WINDOWS_ERROR_DELETE_PENDING: i32 = 303;

/// Progressive retry delays totaling ~2 seconds for transient store-removal races.
const REMOVE_STORE_BACKOFF_MS: &[u64] = &[
    5, 10, 20, 40, 80, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100,
    100, 100, 100, 100,
];

/// Removes a local SDK store directory, treating a confirmed-absent directory as
/// success.
///
/// Acts as defense-in-depth against transient Windows file-handle races (for
/// example external scanners/indexers, unpaused drops, or lingering background
/// SQLite closes) where an immediate `std::fs::remove_dir_all` can fail
/// transiently on NTFS with sharing, lock, access-denied (delete-pending),
/// delete-pending, or directory-not-empty errors.
///
/// On Windows, only those transient OS errors are retried with bounded
/// progressive backoff; non-transient errors (such as a regular file at `path`,
/// which fails with `ERROR_DIRECTORY`) fail immediately. On all platforms, a
/// `NotFound` error from `remove_dir_all` is verified via `symlink_metadata`:
/// if `path` still exists (for example, a transient mid-traversal `-wal`/`-shm`
/// disappearance), removal retries with bounded backoff and fails closed if
/// `path` remains present.
pub(in crate::auth) fn remove_store_dir(path: &Path) -> io::Result<()> {
    remove_store_dir_with(
        || std::fs::remove_dir_all(path),
        || std::fs::symlink_metadata(path).map(|_| ()),
        std::thread::sleep,
        is_transient_store_removal_error,
    )
}

/// Async counterpart to [`remove_store_dir`] that offloads blocking directory
/// removal, metadata verification, and retry sleeps off Tokio worker threads.
pub(in crate::auth) async fn remove_store_dir_async(path: &Path) -> io::Result<()> {
    let path = path.to_path_buf();
    remove_store_dir_async_with(
        || {
            let path = path.clone();
            async move {
                tokio::task::spawn_blocking(move || std::fs::remove_dir_all(path))
                    .await
                    .map_err(|_| io::Error::other("store removal blocking task failed"))?
            }
        },
        || {
            let path = path.clone();
            async move {
                tokio::task::spawn_blocking(move || std::fs::symlink_metadata(path).map(|_| ()))
                    .await
                    .map_err(|_| io::Error::other("store metadata blocking task failed"))?
            }
        },
        tokio::time::sleep,
        is_transient_store_removal_error,
    )
    .await
}

fn is_transient_store_removal_error(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        is_transient_windows_store_removal_error(error)
    }
    #[cfg(not(windows))]
    {
        let _ = error;
        false
    }
}

#[cfg(any(windows, test))]
fn is_transient_windows_store_removal_error(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(
            WINDOWS_ERROR_ACCESS_DENIED
                | WINDOWS_ERROR_SHARING_VIOLATION
                | WINDOWS_ERROR_LOCK_VIOLATION
                | WINDOWS_ERROR_DIR_NOT_EMPTY
                | WINDOWS_ERROR_DELETE_PENDING
        )
    )
}

fn remove_store_dir_with(
    mut remove: impl FnMut() -> io::Result<()>,
    mut symlink_metadata: impl FnMut() -> io::Result<()>,
    mut sleep: impl FnMut(Duration),
    is_transient: impl Fn(&io::Error) -> bool,
) -> io::Result<()> {
    let mut delays = REMOVE_STORE_BACKOFF_MS.iter().copied();
    loop {
        let retry_error = match remove() {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => match symlink_metadata() {
                Err(meta_err) if meta_err.kind() == io::ErrorKind::NotFound => return Ok(()),
                Ok(()) => {
                    io::Error::other("store directory still exists after removal reported NotFound")
                }
                Err(meta_err) if is_transient(&meta_err) => meta_err,
                Err(meta_err) => return Err(meta_err),
            },
            Err(error) if is_transient(&error) => error,
            Err(error) => return Err(error),
        };
        let Some(delay_ms) = delays.next() else {
            return Err(retry_error);
        };
        sleep(Duration::from_millis(delay_ms));
    }
}

async fn remove_store_dir_async_with<RemoveFut, MetaFut, SleepFut>(
    mut remove: impl FnMut() -> RemoveFut,
    mut symlink_metadata: impl FnMut() -> MetaFut,
    mut sleep: impl FnMut(Duration) -> SleepFut,
    is_transient: impl Fn(&io::Error) -> bool,
) -> io::Result<()>
where
    RemoveFut: std::future::Future<Output = io::Result<()>>,
    MetaFut: std::future::Future<Output = io::Result<()>>,
    SleepFut: std::future::Future<Output = ()>,
{
    let mut delays = REMOVE_STORE_BACKOFF_MS.iter().copied();
    loop {
        let retry_error = match remove().await {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                match symlink_metadata().await {
                    Err(meta_err) if meta_err.kind() == io::ErrorKind::NotFound => return Ok(()),
                    Ok(()) => io::Error::other(
                        "store directory still exists after removal reported NotFound",
                    ),
                    Err(meta_err) if is_transient(&meta_err) => meta_err,
                    Err(meta_err) => return Err(meta_err),
                }
            }
            Err(error) if is_transient(&error) => error,
            Err(error) => return Err(error),
        };
        let Some(delay_ms) = delays.next() else {
            return Err(retry_error);
        };
        sleep(Duration::from_millis(delay_ms)).await;
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod independent_tests;
