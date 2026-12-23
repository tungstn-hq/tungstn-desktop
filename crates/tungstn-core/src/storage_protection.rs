//! Disk encryption for the desktop sidecar. Install before creating SDK pools.
#![allow(
    unsafe_code,
    reason = "rusqlite requires an FFI entry point for connection initialization"
)]

use std::{
    ffi::{c_char, c_int},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};

use aws_lc_rs::{
    aead, hkdf,
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{Connection, auto_extension, ffi};
use zeroize::Zeroizing;

use crate::error::{CoreError, Result, StorageProtectionError};

const SESSION_MAGIC: &[u8] = b"TGSSESS1";
const SQLITE_HEADER: &[u8] = b"SQLite format 3\0";
const SDK_DATABASES: &[&str] = &[
    "matrix-sdk-state.sqlite3",
    "matrix-sdk-crypto.sqlite3",
    "matrix-sdk-event-cache.sqlite3",
    "matrix-sdk-media.sqlite3",
];

fn account_database(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let Some(parent) = relative.parent() else {
        return false;
    };
    let components = parent.components().count();
    let managed = parent.starts_with(".session-stores");
    ((components == 1 && !managed) || (components == 2 && managed))
        && relative
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| SDK_DATABASES.contains(&name))
}

static PROTECTION: OnceLock<StorageProtection> = OnceLock::new();

struct StorageProtection {
    _profile_lock: fs::File,
    root: PathBuf,
    key: Zeroizing<[u8; 32]>,
}

impl StorageProtection {
    fn derive(&self, label: &[u8], store: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
        let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, b"Tungstn desktop storage v1");
        let prk = salt.extract(self.key.as_ref());
        let info = [label, store];
        let output = prk
            .expand(&info, hkdf::HKDF_SHA256)
            .map_err(|_| CoreError::msg("Storage key derivation failed"))?;
        let mut key = Zeroizing::new([0u8; 32]);
        output
            .fill(key.as_mut())
            .map_err(|_| CoreError::msg("Storage key derivation failed"))?;
        Ok(key)
    }

    fn database_key(&self, path: &Path) -> Result<Zeroizing<String>> {
        use std::fmt::Write as _;
        let relative = path
            .strip_prefix(&self.root)
            .map_err(|_| CoreError::msg("Database outside profile"))?;
        let relative = relative
            .to_str()
            .ok_or_else(|| CoreError::msg("Invalid database path"))?
            .replace('\\', "/");
        let key = self.derive(b"SQLCipher pages:", relative.as_bytes())?;
        let mut raw = Zeroizing::new(String::with_capacity(67));
        raw.push_str("x'");
        for byte in key.iter() {
            write!(&mut *raw, "{byte:02x}").expect("string write");
        }
        raw.push('\'');
        Ok(raw)
    }

    fn sessions_cipher(&self) -> Result<aead::LessSafeKey> {
        let bytes = self.derive(b"sessions AEAD", b"")?;
        Ok(aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, bytes.as_ref())
                .map_err(|_| CoreError::msg("Invalid session cipher key"))?,
        ))
    }
    fn open_sessions<'a>(&self, bytes: &'a mut [u8]) -> Result<&'a [u8]> {
        let invalid = || CoreError::StorageProtection(StorageProtectionError::KeyMismatch);
        if !bytes.starts_with(SESSION_MAGIC) || bytes.len() < 20 {
            return Err(invalid());
        }
        let (prefix, ciphertext) = bytes.split_at_mut(20);
        let nonce = aead::Nonce::try_assume_unique_for_key(&prefix[8..]).map_err(|_| invalid())?;
        self.sessions_cipher()?
            .open_in_place(nonce, aead::Aad::from(SESSION_MAGIC), ciphertext)
            .map(|plain| &*plain)
            .map_err(|_| invalid())
    }
}

pub(crate) fn protect_sessions(mut bytes: Zeroizing<Vec<u8>>) -> Result<Zeroizing<Vec<u8>>> {
    let Some(protection) = PROTECTION.get() else {
        return Ok(bytes);
    };
    let mut nonce = [0; 12];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| CoreError::msg("Storage entropy unavailable"))?;
    protection
        .sessions_cipher()?
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(SESSION_MAGIC),
            &mut *bytes,
        )
        .map_err(|_| CoreError::msg("Session encryption failed"))?;
    let mut output = Zeroizing::new(Vec::with_capacity(20 + bytes.len()));
    output.extend_from_slice(SESSION_MAGIC);
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&bytes);
    Ok(output)
}

pub(crate) fn unprotect_sessions(bytes: &mut [u8]) -> Result<&[u8]> {
    let Some(protection) = PROTECTION.get() else {
        return Ok(bytes);
    };
    protection.open_sessions(bytes)
}

pub(crate) fn is_protected_sessions(bytes: &[u8]) -> bool {
    bytes.starts_with(SESSION_MAGIC)
}

// The SDK owns its connection pool. SQLite invokes this hook for EVERY new
// connection, including pool reopen after suspend or session restoration.
//
// WARNING: `matrix-sdk-sqlite` 0.21+ implements `optimize()` and
// `SqliteStoreConfig::convert_to_incremental_auto_vacuum(true)` via
// `VACUUM INTO <db>.compacted` followed by reopening `<db>.compacted`.
// SQLCipher `VACUUM INTO` does not inherit the source connection's key, and
// this hook only keys exact `SDK_DATABASES` filenames (not `*.compacted`).
// Do NOT call `Client::optimize_stores()` / store `optimize()` or enable
// `convert_to_incremental_auto_vacuum(true)` without adding SQLCipher-aware
// compaction keying first.
unsafe extern "C" fn set_database_key(
    db: *mut ffi::sqlite3,
    message: *mut *mut c_char,
    _: *const ffi::sqlite3_api_routines,
) -> c_int {
    // SAFETY: SQLite owns db and message for this call. The callback never opens
    // another connection, closes the borrowed handle, or alters the extension list.
    unsafe {
        auto_extension::init_auto_extension(db, message, |conn| {
            let protection = PROTECTION.get().ok_or(rusqlite::Error::InvalidQuery)?;
            let Some(filename) = conn.path().filter(|p| !p.is_empty()) else {
                return Ok(());
            };
            let path = Path::new(filename)
                .canonicalize()
                .map_err(|_| rusqlite::Error::InvalidPath(PathBuf::from(filename)))?;
            if !account_database(&protection.root, &path)
                && path != protection.root.join("search/search-index.sqlite3")
            {
                if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| {
                        SDK_DATABASES.contains(&name) || name == "search-index.sqlite3"
                    })
                {
                    return Err(rusqlite::Error::InvalidPath(path));
                }
                return Ok(());
            }
            let key = protection
                .database_key(&path)
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            conn.pragma_update(None, "key", key.as_str())?;
            Ok(())
        })
    }
}

pub(crate) fn protects(root: &Path) -> bool {
    PROTECTION
        .get()
        .is_some_and(|p| root.canonicalize().is_ok_and(|r| r == p.root))
}

pub(crate) fn initialize(root: &Path, master: Zeroizing<[u8; 32]>) -> Result<()> {
    let profile_lock =
        crate::private_storage::lock_core_directory(root).map_err(|err| match err.kind() {
            std::io::ErrorKind::WouldBlock => {
                CoreError::StorageProtection(StorageProtectionError::ProfileLocked)
            }
            std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem => {
                CoreError::StorageProtection(StorageProtectionError::InvalidProfilePermissions)
            }
            _ => CoreError::Io(err),
        })?;
    let root = root.canonicalize()?;
    let protection = StorageProtection {
        root: root.clone(),
        key: master,
        _profile_lock: profile_lock,
    };
    match fs::read(root.join("sessions.json")) {
        Ok(bytes) => {
            let mut bytes = Zeroizing::new(bytes);
            if is_protected_sessions(&bytes) {
                protection.open_sessions(&mut bytes)?;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    migrate_databases(&root, &protection)?;
    PROTECTION
        .set(protection)
        .map_err(|_| CoreError::msg("Storage protection already initialized"))?;
    // SAFETY: Installed once before application startup. All future connections
    // share the immutable profile key for the lifetime of the sidecar.
    unsafe {
        auto_extension::register_auto_extension(set_database_key)?;
    }
    Ok(())
}

fn map_auth_sqlite_error(err: rusqlite::Error) -> CoreError {
    if matches!(
        err,
        rusqlite::Error::SqliteFailure(sqlite_err, _)
            if sqlite_err.code == rusqlite::ErrorCode::NotADatabase
    ) {
        return CoreError::StorageProtection(StorageProtectionError::KeyMismatch);
    }
    CoreError::Storage(err)
}

fn immutable_sqlite_uri_from_str(raw: &str, windows: bool) -> String {
    let normalized = if windows {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            format!("//{unc}")
        } else if let Some(local) = raw.strip_prefix(r"\\?\") {
            format!("/{local}")
        } else if raw.starts_with(r"\\") {
            raw.to_string()
        } else {
            format!("/{raw}")
        }
        .replace('\\', "/")
    } else {
        raw.to_string()
    };
    let mut uri = String::with_capacity(normalized.len() + 24);
    uri.push_str("file:");
    for ch in normalized.chars() {
        match ch {
            '%' => uri.push_str("%25"),
            '?' => uri.push_str("%3F"),
            '#' => uri.push_str("%23"),
            _ => uri.push(ch),
        }
    }
    uri.push_str("?immutable=1");
    uri
}

fn immutable_sqlite_uri(path: &Path) -> Result<String> {
    let raw = path
        .to_str()
        .ok_or_else(|| CoreError::msg("Invalid database path"))?;
    Ok(immutable_sqlite_uri_from_str(raw, cfg!(windows)))
}

fn readonly_sqlite_error(extended_code: c_int) -> CoreError {
    CoreError::Storage(rusqlite::Error::SqliteFailure(
        ffi::Error {
            code: rusqlite::ErrorCode::ReadOnly,
            extended_code,
        },
        None,
    ))
}

fn companion_path(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn has_nonempty_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() > 0)
}

fn check_file_writable(path: &Path, required: bool, extended_code: c_int) -> Result<()> {
    match fs::OpenOptions::new().read(true).write(true).open(path) {
        Ok(_) => Ok(()),
        Err(err) if !required && err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err)
            if matches!(
                err.kind(),
                std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem
            ) =>
        {
            Err(readonly_sqlite_error(extended_code))
        }
        Err(err) => Err(err.into()),
    }
}

fn ensure_database_writable(path: &Path) -> Result<()> {
    let journal = companion_path(path, "-journal");
    let wal = companion_path(path, "-wal");
    let extended_code = if has_nonempty_file(&journal) {
        ffi::SQLITE_READONLY_ROLLBACK
    } else if has_nonempty_file(&wal) {
        ffi::SQLITE_READONLY_RECOVERY
    } else {
        ffi::SQLITE_READONLY
    };
    check_file_writable(path, true, extended_code)?;
    check_file_writable(&journal, false, extended_code)?;
    check_file_writable(&wal, false, extended_code)?;
    check_file_writable(&companion_path(path, "-shm"), false, extended_code)?;
    Ok(())
}

fn verify_encrypted_immutable(path: &Path, key: &str) -> Result<()> {
    let uri = immutable_sqlite_uri(path)?;
    let check = Connection::open_with_flags(
        uri,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            | rusqlite::OpenFlags::SQLITE_OPEN_URI
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(map_auth_sqlite_error)?;
    check
        .pragma_update(None, "key", key)
        .map_err(map_auth_sqlite_error)?;
    let _schema_version: i64 = check
        .pragma_query_value(None, "schema_version", |row| row.get(0))
        .map_err(map_auth_sqlite_error)?;
    Ok(())
}

fn recover_and_verify_encrypted(path: &Path, key: &str) -> rusqlite::Result<String> {
    let check = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    if check.is_readonly(rusqlite::MAIN_DB)? {
        return Err(rusqlite::Error::SqliteFailure(
            ffi::Error {
                code: rusqlite::ErrorCode::ReadOnly,
                extended_code: ffi::SQLITE_READONLY,
            },
            None,
        ));
    }
    check.pragma_update(None, "key", key)?;
    check.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))?;
    check.query_row("PRAGMA journal_mode", [], |row| row.get(0))
}

fn enable_wal_mode(path: &Path, key: &str) -> Result<()> {
    let conn = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.pragma_update(None, "key", key)?;
    let journal: String = conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
    if !journal.eq_ignore_ascii_case("wal") {
        return Err(CoreError::msg(
            "Cannot enable WAL mode on encrypted database",
        ));
    }
    Ok(())
}

fn migrate_databases(root: &Path, protection: &StorageProtection) -> Result<()> {
    let mut paths = vec![root.join("search/search-index.sqlite3")];
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let path = entry.path();
        if entry.file_name() == ".session-stores" {
            for store in fs::read_dir(&path)? {
                let store = store?;
                if store.file_type()?.is_dir() {
                    paths.extend(SDK_DATABASES.iter().map(|name| store.path().join(name)));
                }
            }
        } else {
            paths.extend(SDK_DATABASES.iter().map(|name| path.join(name)));
        }
    }

    // Authenticate every existing encrypted store before modifying any store.
    // Using `immutable=1` verifies SQLCipher page-1 HMAC without triggering
    // journal playback, WAL recovery, or `-shm` creation on disk.
    let mut plain = Vec::new();
    let mut encrypted = Vec::new();
    for path in paths {
        match fs::symlink_metadata(&path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(metadata) if metadata.is_file() => {}
            Err(err) => return Err(err.into()),
            Ok(_) => {
                return Err(CoreError::StorageProtection(
                    StorageProtectionError::InvalidProfilePermissions,
                ));
            }
        }
        if path.canonicalize()? != path {
            return Err(CoreError::StorageProtection(
                StorageProtectionError::InvalidProfilePermissions,
            ));
        }
        let mut header = Vec::with_capacity(16);
        fs::File::open(&path)?.take(16).read_to_end(&mut header)?;
        if header == SQLITE_HEADER {
            plain.push(path);
        } else if !header.is_empty() {
            encrypted.push(path);
        }
    }

    for path in &encrypted {
        let key = protection.database_key(path)?;
        verify_encrypted_immutable(path, &key)?;
    }

    // Verify writability before opening read-write so genuinely read-only
    // database/journal/WAL files fail cleanly as DatabaseReadonly without
    // creating `-shm` files or silently falling back to read-only opens.
    for path in &encrypted {
        ensure_database_writable(path)?;
    }
    for path in &plain {
        ensure_database_writable(path)?;
    }

    // Open each authenticated encrypted store read-write so SQLite can recover
    // any hot rollback journal or uncheckpointed WAL, verify sqlite_master,
    // and upgrade already-migrated stores left in DELETE mode back to WAL.
    let mut needs_wal = Vec::new();
    for path in encrypted {
        let key = protection.database_key(&path)?;
        let journal_mode =
            recover_and_verify_encrypted(&path, &key).map_err(map_auth_sqlite_error)?;
        if !journal_mode.eq_ignore_ascii_case("wal") {
            needs_wal.push(path);
        }
    }

    for path in needs_wal {
        enable_wal_mode(&path, &protection.database_key(&path)?)?;
    }

    for path in plain {
        migrate_database(&path, &protection.database_key(&path)?)?;
    }
    Ok(())
}

fn migrate_database(path: &Path, key: &str) -> Result<()> {
    // Never set an SDK value-level passphrase on an existing unencrypted
    // store. Doing so changes its lookup keys. Export every page, preserving
    // the device identity, ratchets, state indexes, and SQLite version.
    let source = Connection::open(path)?;
    let journal: String = source.query_row("PRAGMA journal_mode=DELETE", [], |row| row.get(0))?;
    if !journal.eq_ignore_ascii_case("delete") {
        return Err(CoreError::msg(
            "Cannot checkpoint legacy database before encryption",
        ));
    }
    let version: u32 = source.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let app_id: i32 = source.pragma_query_value(None, "application_id", |row| row.get(0))?;
    let parent = path
        .parent()
        .ok_or_else(|| CoreError::msg("Missing database directory"))?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    let target = temp
        .path()
        .to_str()
        .ok_or_else(|| CoreError::msg("Invalid database path"))?;
    source.execute("ATTACH DATABASE ?1 AS sealed KEY ?2", (target, key))?;
    source.execute_batch("BEGIN EXCLUSIVE")?;
    source.query_row("SELECT sqlcipher_export('sealed')", [], |_| Ok(()))?;
    // sqlcipher_export copies ordinary table columns but may compact hidden
    // rowids. FTS5's external-content index addresses indexed_events by rowid.
    if path
        .file_name()
        .is_some_and(|name| name == "search-index.sqlite3")
    {
        let exists: bool = source.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'indexed_events')",
            [],
            |row| row.get(0),
        )?;
        if exists {
            let columns: Vec<String> = source
                .prepare("SELECT name FROM pragma_table_info('indexed_events') ORDER BY cid")?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<_>>()?;
            let columns = columns
                .iter()
                .map(|name| format!("\"{}\"", name.replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(",");
            source.execute_batch(&format!("DELETE FROM sealed.indexed_events;
                INSERT INTO sealed.indexed_events(rowid,{columns}) SELECT rowid,{columns} FROM main.indexed_events;"))?;
        }
    }
    source.pragma_update(Some("sealed"), "user_version", version)?;
    source.pragma_update(Some("sealed"), "application_id", app_id)?;
    source.execute_batch("COMMIT; DETACH DATABASE sealed")?;
    let check = Connection::open(temp.path())?;
    check.pragma_update(None, "key", key)?;
    let integrity: String = check.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(CoreError::StorageProtection(
            StorageProtectionError::DatabaseIntegrityFailed,
        ));
    }
    let journal: String = check.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
    if !journal.eq_ignore_ascii_case("wal") {
        return Err(CoreError::msg(
            "Cannot enable WAL mode on encrypted database",
        ));
    }
    drop(check);
    drop(source);
    temp.flush()?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|err| err.error)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::immutable_sqlite_uri_from_str;

    #[test]
    fn formats_immutable_sqlite_uris_across_unix_and_windows_paths() {
        assert_eq!(
            immutable_sqlite_uri_from_str("/tmp/user #1/100%?db/store.sqlite3", false),
            "file:/tmp/user %231/100%25%3Fdb/store.sqlite3?immutable=1"
        );
        assert_eq!(
            immutable_sqlite_uri_from_str(r"\\?\C:\Users\alice #1\store.sqlite3", true),
            "file:/C:/Users/alice %231/store.sqlite3?immutable=1"
        );
        assert_eq!(
            immutable_sqlite_uri_from_str(r"\\?\UNC\server\share\db%1.sqlite3", true),
            "file://server/share/db%251.sqlite3?immutable=1"
        );
    }
}
