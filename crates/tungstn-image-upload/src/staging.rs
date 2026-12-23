use crate::{PreparationError as Error, Result};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};

const MARKER: &[u8] = b"tungstn-image-upload-v1\n";
static SWEPT: OnceLock<()> = OnceLock::new();

pub(crate) struct Staging {
    // Close the lock before TempDir attempts deletion (also on Windows).
    _lock: File,
    directory: tempfile::TempDir,
}

impl Staging {
    pub(crate) fn new() -> Result<Self> {
        let directory = if let Some(root) = std::env::var_os("TUNGSTN_IMAGE_STAGING_DIR") {
            let root = PathBuf::from(root);
            if !root.is_absolute() {
                return Err(Error::Failed);
            }
            fs::create_dir_all(&root).map_err(|_| Error::Failed)?;
            if fs::symlink_metadata(&root)
                .map_err(|_| Error::Failed)?
                .file_type()
                .is_symlink()
            {
                return Err(Error::Failed);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&root, fs::Permissions::from_mode(0o700))
                    .map_err(|_| Error::Failed)?;
            }
            SWEPT.get_or_init(|| sweep(&root));
            tempfile::Builder::new().prefix("job-").tempdir_in(root)
        } else {
            // Native library tests/development do not require an application data directory.
            tempfile::Builder::new().prefix("tungstn-image-").tempdir()
        }
        .map_err(|_| Error::Failed)?;
        let mut lock =
            File::create(directory.path().join("owner.lock")).map_err(|_| Error::Failed)?;
        lock.write_all(MARKER).map_err(|_| Error::Failed)?;
        lock.try_lock().map_err(|_| Error::Failed)?;
        Ok(Self {
            _lock: lock,
            directory,
        })
    }

    pub(crate) fn path(&self) -> &Path {
        self.directory.path()
    }
}

/// Immediately removes unlocked owned `job-*` staging directories left behind by a prior crash.
///
/// Active jobs hold an exclusive advisory lock on `owner.lock`, and foreign directories without
/// the `tungstn-image-upload-v1` marker are never touched.
pub fn sweep(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with("job-") {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let Ok(mut lock) = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(entry.path().join("owner.lock"))
        else {
            continue;
        };
        if lock.try_lock().is_err() {
            continue;
        }
        let mut marker = Vec::new();
        if (&mut lock).take(64).read_to_end(&mut marker).is_err() || marker != MARKER {
            continue;
        }
        let _ = fs::remove_dir_all(entry.path());
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn crash_cleanup_immediately_removes_owned_unlocked_jobs_while_preserving_active_and_foreign() {
        let root = tempfile::tempdir().expect("root");
        let make = |name, marker| {
            let path = root.path().join(name);
            fs::create_dir(&path).expect("job");
            let mut lock = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(path.join("owner.lock"))
                .expect("marker");
            lock.write_all(marker).expect("marker contents");
            (path, lock)
        };
        let (fresh_orphan, fresh_lock) = make("job-fresh-orphan", MARKER);
        drop(fresh_lock);
        let (active, active_lock) = make("job-active", MARKER);
        active_lock.try_lock().expect("active job lock");
        let (foreign, foreign_lock) = make("job-foreign", b"another application");
        drop(foreign_lock);
        sweep(root.path());
        assert!(!fresh_orphan.exists());
        assert!(active.exists());
        assert!(foreign.exists());
    }
}
