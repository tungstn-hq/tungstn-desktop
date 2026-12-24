//! Filesystem permissions for application-owned data, including legacy files.
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

#[cfg(windows)]
mod windows;

/// Apply before starting SDK/database workers, including those creating WAL,
/// temporary files or account directories internally.
pub fn restrict_sidecar_file_creation() {
    #[cfg(unix)]
    rustix::process::umask(rustix::fs::Mode::RWXG | rustix::fs::Mode::RWXO);
}

pub(crate) fn atomic_write(path: &Path, data: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing storage directory"))?;
    fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(data)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

/// Only invoke on dedicated application directories. Apply permissions to the
/// directory first so databases and cache files created later inherit privacy.
pub fn protect_directory(root: &Path) -> io::Result<()> {
    ensure_directory(root)?;
    protect_contents(root, false)
}

/// Chromium owns active lockfiles and symlinks directly inside these roots.
pub fn protect_desktop_profile(user_data: &Path, session_data: &Path) -> io::Result<()> {
    ensure_directory(user_data)?;
    if user_data != session_data {
        ensure_directory(session_data)?;
    }
    let local_storage = session_data.join("Local Storage");
    ensure_directory(&local_storage)?;
    protect_contents(&local_storage, true)
}

fn ensure_directory(root: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.recursive(true).create(root)?;
    protect_entry(root, true)
}

/// Electron may choose the same OS application-support directory as the SDK.
/// Its live Chromium caches and lockfiles are managed by Chromium itself.
pub(crate) fn lock_core_directory(root: &Path) -> io::Result<fs::File> {
    ensure_directory(root)?;
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let lock = options.open(root.join(".core-profile.lock"))?;
    if !lock.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Invalid profile lock file",
        ));
    }
    lock.try_lock().map_err(io::Error::from)?;

    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if matches!(
            name.as_ref(),
            ".session-stores" | "clients" | "search" | "cache" | "stores"
        ) || (entry.file_type()?.is_dir() && name.contains('@'))
        {
            protect_directory(&entry.path())?;
        } else if matches!(
            name.as_ref(),
            "sessions.json"
                | "sessions.json.tmp"
                | "gif-search-credentials.enc"
                | "gif-search-credentials.enc.tmp"
                | "emoji-healing.json"
                | "preferences.json"
        ) || name.starts_with(".refresh-")
            || name.starts_with(".logout-")
            || name.starts_with(".retirement-")
            || name.starts_with(".last-retirement-")
            || name.starts_with(".account-runtime-")
            || name.starts_with(".desktop-clean-")
        {
            protect_entry(&entry.path(), false)?;
        }
    }
    Ok(lock)
}

fn protect_contents(root: &Path, chromium_storage: bool) -> io::Result<()> {
    // On Windows, revisit files previously marked before SID and link checks.
    let marker = root.join(if cfg!(windows) {
        ".private-permissions-v2"
    } else {
        ".private-permissions-v1"
    });
    if fs::symlink_metadata(&marker).is_ok_and(|metadata| metadata.is_file()) {
        return Ok(());
    }
    let mut directories = vec![root.to_path_buf()];
    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            if chromium_storage && entry.file_name() == "LOCK" {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_file() || kind.is_dir() {
                protect_entry(&entry.path(), kind.is_dir())?;
                if kind.is_dir() {
                    directories.push(entry.path());
                }
            }
        }
    }
    atomic_write(&marker, b"1")?;
    Ok(())
}

#[cfg(unix)]
fn protect_entry(path: &Path, directory: bool) -> io::Result<()> {
    use rustix::fs::{FileType, Mode, OFlags, fchmod, fstat, open};
    let file = open(
        path,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let stat = fstat(&file)?;
    let expected = if directory {
        FileType::Directory
    } else {
        FileType::RegularFile
    };
    if FileType::from_raw_mode(stat.st_mode) != expected
        || stat.st_uid != rustix::process::geteuid().as_raw()
        || (!directory && stat.st_nlink != 1)
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Unexpected profile file type, owner or link",
        ));
    }
    let mode = if directory { 0o700 } else { 0o600 };
    if stat.st_mode & 0o7777 != mode {
        fchmod(file, Mode::from_raw_mode(mode))?;
    }
    Ok(())
}

#[cfg(windows)]
use windows::protect_entry;

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn profile_can_be_reopened_only_after_the_owner_releases_it() -> io::Result<()> {
        let temporary = tempfile::tempdir()?;
        let first = lock_core_directory(temporary.path())?;
        assert!(lock_core_directory(temporary.path()).is_err());
        drop(first);
        let _second = lock_core_directory(temporary.path())?;
        Ok(())
    }

    #[test]
    fn desktop_roots_and_legacy_local_storage_are_private() -> io::Result<()> {
        let temporary = tempfile::tempdir()?;
        let user = temporary.path().join("user");
        let session = temporary.path().join("session");
        let local = session.join("Local Storage");
        let db = local.join("leveldb");
        fs::create_dir_all(&db)?;
        fs::create_dir(&user)?;
        let log = db.join("000003.log");
        fs::write(&log, b"existing")?;
        fs::set_permissions(&log, fs::Permissions::from_mode(0o644))?;
        let singleton = user.join("SingletonLock");
        symlink("chromium-lock", &singleton)?;
        protect_desktop_profile(&user, &session)?;
        for path in [&user, &session, &local, &db] {
            assert_eq!(fs::metadata(path)?.permissions().mode() & 0o777, 0o700);
        }
        assert_eq!(fs::metadata(log)?.permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read_link(singleton)?, Path::new("chromium-lock"));
        Ok(())
    }

    #[test]
    fn migrations_protect_all_retirement_markers() -> io::Result<()> {
        let profile = tempfile::tempdir()?;
        let markers = [
            "gif-search-credentials.enc",
            "gif-search-credentials.enc.tmp",
            ".retirement-id",
            ".last-retirement-id",
            ".account-runtime-id",
            ".desktop-clean-id",
        ];
        for name in markers {
            let path = profile.path().join(name);
            fs::write(&path, b"existing")?;
            fs::set_permissions(path, fs::Permissions::from_mode(0o644))?;
        }
        let _lock = lock_core_directory(profile.path())?;
        for name in markers {
            assert_eq!(
                fs::metadata(profile.path().join(name))?
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        Ok(())
    }

    #[test]
    fn migrates_private_modes_without_following_user_links() -> io::Result<()> {
        let temporary = tempfile::tempdir()?;
        let root = temporary.path().join("profile");
        let account = root.join("account");
        fs::create_dir_all(&account)?;
        let session = account.join("sessions");
        fs::write(&session, "existing")?;
        fs::set_permissions(&session, fs::Permissions::from_mode(0o644))?;
        let outside = temporary.path().join("outside");
        fs::write(&outside, "other")?;
        fs::set_permissions(&outside, fs::Permissions::from_mode(0o644))?;
        symlink(&outside, root.join("link"))?;
        protect_directory(&root)?;
        atomic_write(&account.join("new"), b"new")?;
        for (path, mode) in [
            (&root, 0o700),
            (&account, 0o700),
            (&session, 0o600),
            (&account.join("new"), 0o600),
            (&outside, 0o644),
        ] {
            assert_eq!(fs::metadata(path)?.permissions().mode() & 0o777, mode);
        }
        assert_eq!(fs::read(session)?, b"existing");
        Ok(())
    }
}
