//! Disk encryption for the desktop sidecar. Install before creating SDK pools.
#![allow(
    unsafe_code,
    reason = "rusqlite requires an FFI entry point for connection initialization"
)]

use std::{
    ffi::{c_char, c_int},
    fs,
    io::Read,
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

const SESSION_MAGIC: &[u8; 8] = b"TGSSESS1";
const GIF_CREDENTIALS_MAGIC: &[u8; 8] = b"TGSGIFK1";
const AEAD_NONCE_LEN: usize = 12;
const AEAD_PREFIX_LEN: usize = 8 + AEAD_NONCE_LEN;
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

fn derive_key(master: &[u8; 32], label: &[u8], store: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, b"Tungstn desktop storage v1");
    let prk = salt.extract(master);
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

fn gif_credentials_cipher_from_master(master: &[u8; 32]) -> Result<aead::LessSafeKey> {
    let bytes = derive_key(master, b"gif search credentials AEAD", b"")?;
    Ok(aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, bytes.as_ref())
            .map_err(|_| CoreError::msg("Invalid GIF credential cipher key"))?,
    ))
}

fn seal_aead(
    cipher: &aead::LessSafeKey,
    magic: &[u8; 8],
    bytes: &mut Zeroizing<Vec<u8>>,
    failure_message: &'static str,
) -> Result<Zeroizing<Vec<u8>>> {
    let mut nonce = [0u8; AEAD_NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| CoreError::msg("Storage entropy unavailable"))?;
    let mut sealed = Zeroizing::new(Vec::with_capacity(
        bytes.len() + aead::AES_256_GCM.tag_len(),
    ));
    sealed.extend_from_slice(bytes);
    cipher
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(magic.as_slice()),
            &mut *sealed,
        )
        .map_err(|_| CoreError::msg(failure_message))?;
    let mut output = Zeroizing::new(Vec::with_capacity(AEAD_PREFIX_LEN + sealed.len()));
    output.extend_from_slice(magic);
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&sealed);
    Ok(output)
}

fn open_aead<'a>(
    cipher: &aead::LessSafeKey,
    magic: &[u8; 8],
    bytes: &'a mut [u8],
) -> Result<&'a [u8]> {
    let invalid = || CoreError::StorageProtection(StorageProtectionError::KeyMismatch);
    if !bytes.starts_with(magic) || bytes.len() < AEAD_PREFIX_LEN {
        return Err(invalid());
    }
    let (prefix, ciphertext) = bytes.split_at_mut(AEAD_PREFIX_LEN);
    let nonce = aead::Nonce::try_assume_unique_for_key(&prefix[8..]).map_err(|_| invalid())?;
    cipher
        .open_in_place(nonce, aead::Aad::from(magic.as_slice()), ciphertext)
        .map(|plain| &*plain)
        .map_err(|_| invalid())
}

impl StorageProtection {
    fn derive(&self, label: &[u8], store: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
        derive_key(&self.key, label, store)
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
        open_aead(&self.sessions_cipher()?, SESSION_MAGIC, bytes)
    }

    fn gif_credentials_cipher(&self) -> Result<aead::LessSafeKey> {
        gif_credentials_cipher_from_master(&self.key)
    }

    fn open_gif_credentials<'a>(&self, bytes: &'a mut [u8]) -> Result<&'a [u8]> {
        open_aead(
            &self.gif_credentials_cipher()?,
            GIF_CREDENTIALS_MAGIC,
            bytes,
        )
    }
}

pub(crate) fn protect_sessions(mut bytes: Zeroizing<Vec<u8>>) -> Result<Zeroizing<Vec<u8>>> {
    let Some(protection) = PROTECTION.get() else {
        return Ok(bytes);
    };
    seal_aead(
        &protection.sessions_cipher()?,
        SESSION_MAGIC,
        &mut bytes,
        "Session encryption failed",
    )
}

pub(crate) fn unprotect_sessions(bytes: &mut [u8]) -> Result<&[u8]> {
    let Some(protection) = PROTECTION.get() else {
        return Ok(bytes);
    };
    protection.open_sessions(bytes)
}

/// Encrypt GIF search credentials under a domain-separated AES-256-GCM key.
///
/// Fails closed if storage protection has not been initialized; never falls back to plaintext.
pub(crate) fn protect_gif_credentials(mut bytes: Zeroizing<Vec<u8>>) -> Result<Zeroizing<Vec<u8>>> {
    let Some(protection) = PROTECTION.get() else {
        return Err(CoreError::StorageProtection(
            StorageProtectionError::Unavailable,
        ));
    };
    seal_aead(
        &protection.gif_credentials_cipher()?,
        GIF_CREDENTIALS_MAGIC,
        &mut bytes,
        "GIF credential encryption failed",
    )
}

/// Decrypt and authenticate GIF search credentials under the domain-separated AES-256-GCM key.
///
/// Fails closed if storage protection has not been initialized.
pub(crate) fn unprotect_gif_credentials(bytes: &mut [u8]) -> Result<&[u8]> {
    let Some(protection) = PROTECTION.get() else {
        return Err(CoreError::StorageProtection(
            StorageProtectionError::Unavailable,
        ));
    };
    protection.open_gif_credentials(bytes)
}

#[cfg(test)]
pub(crate) fn protect_gif_credentials_with_master_for_test(
    master: &[u8; 32],
    mut bytes: Zeroizing<Vec<u8>>,
) -> Result<Zeroizing<Vec<u8>>> {
    let cipher = gif_credentials_cipher_from_master(master)?;
    seal_aead(
        &cipher,
        GIF_CREDENTIALS_MAGIC,
        &mut bytes,
        "GIF credential encryption failed",
    )
}

#[cfg(test)]
pub(crate) fn unprotect_gif_credentials_with_master_for_test<'a>(
    master: &[u8; 32],
    bytes: &'a mut [u8],
) -> Result<&'a [u8]> {
    let cipher = gif_credentials_cipher_from_master(master)?;
    open_aead(&cipher, GIF_CREDENTIALS_MAGIC, bytes)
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
            protection.open_sessions(&mut bytes)?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    match fs::read(root.join("gif-search-credentials.enc")) {
        Ok(bytes) => {
            let mut bytes = Zeroizing::new(bytes);
            protection.open_gif_credentials(&mut bytes)?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    verify_and_recover_databases(&root, &protection)?;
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

fn verify_and_recover_databases(root: &Path, protection: &StorageProtection) -> Result<()> {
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
            return Err(CoreError::StorageProtection(
                StorageProtectionError::KeyMismatch,
            ));
        }
        if !header.is_empty() {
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

    // Open each authenticated encrypted store read-write so SQLite can recover
    // any hot rollback journal or uncheckpointed WAL, verify sqlite_master,
    // and ensure encrypted stores left in DELETE mode are switched back to WAL.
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

    Ok(())
}

#[cfg(test)]
mod tests {
    use zeroize::Zeroizing;

    use super::{
        GIF_CREDENTIALS_MAGIC, SESSION_MAGIC, derive_key, immutable_sqlite_uri_from_str, open_aead,
        protect_gif_credentials, protect_gif_credentials_with_master_for_test, seal_aead,
        unprotect_gif_credentials, unprotect_gif_credentials_with_master_for_test,
    };
    use crate::error::{CoreError, StorageProtectionError};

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

    #[test]
    fn gif_credentials_aead_round_trips_rejects_tampering_wrong_key_and_cross_domain() {
        let master_a = [0x41u8; 32];
        let master_b = [0x42u8; 32];
        let plaintext = br#"{"version":1,"accounts":{"alice":{"bound_api_base_url":"https://api.klipy.com/v2","api_key":"klipy-super-secret-key-999"}}}"#;

        let sealed = protect_gif_credentials_with_master_for_test(
            &master_a,
            Zeroizing::new(plaintext.to_vec()),
        )
        .expect("seal gif credentials");
        assert!(sealed.starts_with(GIF_CREDENTIALS_MAGIC));
        assert!(
            !sealed
                .windows("klipy-super-secret-key-999".len())
                .any(|w| w == b"klipy-super-secret-key-999"),
            "ciphertext must not contain plaintext API key"
        );

        // Fresh nonce on every seal.
        let sealed_again = protect_gif_credentials_with_master_for_test(
            &master_a,
            Zeroizing::new(plaintext.to_vec()),
        )
        .expect("seal gif credentials twice");
        assert_ne!(&sealed[8..20], &sealed_again[8..20]);

        // Round-trip decryption succeeds with matching key.
        let mut to_open = sealed.clone();
        let opened = unprotect_gif_credentials_with_master_for_test(&master_a, &mut to_open)
            .expect("open gif credentials");
        assert_eq!(opened, plaintext);

        // Wrong master key fails with KeyMismatch.
        let mut wrong_key_buf = sealed.clone();
        assert!(matches!(
            unprotect_gif_credentials_with_master_for_test(&master_b, &mut wrong_key_buf),
            Err(CoreError::StorageProtection(
                StorageProtectionError::KeyMismatch
            ))
        ));

        // Ciphertext tampering fails with KeyMismatch.
        let mut tampered = sealed.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        assert!(matches!(
            unprotect_gif_credentials_with_master_for_test(&master_a, &mut tampered),
            Err(CoreError::StorageProtection(
                StorageProtectionError::KeyMismatch
            ))
        ));

        // Header/magic tampering fails with KeyMismatch.
        let mut bad_magic = sealed.clone();
        bad_magic[0] ^= 0x01;
        assert!(matches!(
            unprotect_gif_credentials_with_master_for_test(&master_a, &mut bad_magic),
            Err(CoreError::StorageProtection(
                StorageProtectionError::KeyMismatch
            ))
        ));

        // Cross-domain rejection: payload sealed under `sessions AEAD` cannot open as GIF credentials.
        let sessions_key = derive_key(&master_a, b"sessions AEAD", b"").expect("derive sessions");
        let sessions_cipher = aws_lc_rs::aead::LessSafeKey::new(
            aws_lc_rs::aead::UnboundKey::new(&aws_lc_rs::aead::AES_256_GCM, sessions_key.as_ref())
                .expect("sessions cipher"),
        );
        let mut session_payload = Zeroizing::new(plaintext.to_vec());
        let mut session_sealed = seal_aead(
            &sessions_cipher,
            SESSION_MAGIC,
            &mut session_payload,
            "seal session",
        )
        .expect("seal session");
        assert!(matches!(
            unprotect_gif_credentials_with_master_for_test(&master_a, &mut session_sealed),
            Err(CoreError::StorageProtection(
                StorageProtectionError::KeyMismatch
            ))
        ));
        // Even if magic header were swapped to GIF_CREDENTIALS_MAGIC, HKDF domain separation rejects it.
        session_sealed[..8].copy_from_slice(GIF_CREDENTIALS_MAGIC);
        assert!(matches!(
            unprotect_gif_credentials_with_master_for_test(&master_a, &mut session_sealed),
            Err(CoreError::StorageProtection(
                StorageProtectionError::KeyMismatch
            ))
        ));
        // And GIF credentials ciphertext cannot open as sessions.
        let mut gif_as_session = sealed;
        assert!(matches!(
            open_aead(&sessions_cipher, SESSION_MAGIC, &mut gif_as_session),
            Err(CoreError::StorageProtection(
                StorageProtectionError::KeyMismatch
            ))
        ));
    }

    #[test]
    fn gif_credentials_storage_protection_fails_closed_when_uninitialized() {
        assert!(matches!(
            protect_gif_credentials(Zeroizing::new(b"{}".to_vec())),
            Err(CoreError::StorageProtection(
                StorageProtectionError::Unavailable
            ))
        ));
        let mut bytes = b"TGSGIFK1123456789012ciphertext".to_vec();
        assert!(matches!(
            unprotect_gif_credentials(&mut bytes),
            Err(CoreError::StorageProtection(
                StorageProtectionError::Unavailable
            ))
        ));
    }
}
