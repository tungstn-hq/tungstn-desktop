//! Encrypted, on-demand persisted storage for per-account GIF search API keys.
//!
//! Plaintext API keys are never cached in memory across calls. Every read, update,
//! or deletion decrypts `gif-search-credentials.enc` under a mutex into a zeroizing
//! buffer, extracts or mutates only the needed entry, and immediately drops and
//! zeroizes all sensitive buffers.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::PathBuf;

use parking_lot::Mutex;
use zeroize::{Zeroize as _, Zeroizing};

use crate::error::{CoreError, StorageProtectionError};

use super::GifSearchError;

pub(crate) const MAX_API_KEY_BYTES: usize = 512;
const CREDENTIALS_SCHEMA_VERSION: u32 = 1;

/// Validated, redacted, zeroizing GIF search API key.
///
/// Intentionally does not implement `Display`, `Serialize`, or `Deserialize`.
#[cfg_attr(test, derive(PartialEq, Eq))]
pub(crate) struct GifSearchApiKey(Zeroizing<String>);

impl GifSearchApiKey {
    /// Validate that `raw` is 1..=512 bytes of printable non-whitespace ASCII (`0x21..=0x7e`).
    pub(crate) fn parse(raw: Zeroizing<String>) -> std::result::Result<Self, GifSearchError> {
        if raw.is_empty()
            || raw.len() > MAX_API_KEY_BYTES
            || !raw.bytes().all(|b| (0x21..=0x7e).contains(&b))
        {
            return Err(GifSearchError::InvalidApiKey);
        }
        Ok(Self(raw))
    }

    pub(crate) fn as_str(&self) -> &str {
        self.0.as_str()
    }

    fn into_inner(self) -> Zeroizing<String> {
        self.0
    }
}

impl std::fmt::Debug for GifSearchApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GifSearchApiKey([REDACTED])")
    }
}

enum CipherBackend {
    StorageProtection,
    #[cfg(test)]
    TestKey(Zeroizing<[u8; 32]>),
}

impl CipherBackend {
    fn protect(&self, bytes: Zeroizing<Vec<u8>>) -> crate::error::Result<Zeroizing<Vec<u8>>> {
        match self {
            Self::StorageProtection => crate::storage_protection::protect_gif_credentials(bytes),
            #[cfg(test)]
            Self::TestKey(master) => {
                crate::storage_protection::protect_gif_credentials_with_master_for_test(
                    master, bytes,
                )
            }
        }
    }

    fn unprotect<'a>(&self, bytes: &'a mut [u8]) -> crate::error::Result<&'a [u8]> {
        match self {
            Self::StorageProtection => crate::storage_protection::unprotect_gif_credentials(bytes),
            #[cfg(test)]
            Self::TestKey(master) => {
                crate::storage_protection::unprotect_gif_credentials_with_master_for_test(
                    master, bytes,
                )
            }
        }
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredApiKeyEntry {
    bound_api_base_url: String,
    api_key: String,
}

impl Drop for StoredApiKeyEntry {
    fn drop(&mut self) {
        self.api_key.zeroize();
        self.bound_api_base_url.zeroize();
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredCredentialsFile {
    version: u32,
    accounts: HashMap<String, StoredApiKeyEntry>,
}

impl Default for StoredCredentialsFile {
    fn default() -> Self {
        Self {
            version: CREDENTIALS_SCHEMA_VERSION,
            accounts: HashMap::new(),
        }
    }
}

impl Drop for StoredCredentialsFile {
    fn drop(&mut self) {
        self.accounts.clear();
    }
}

fn map_store_error(err: CoreError) -> GifSearchError {
    match err {
        CoreError::StorageProtection(StorageProtectionError::Unavailable) => {
            GifSearchError::StorageProtectionUnavailable
        }
        _ => GifSearchError::CredentialStoreFailed,
    }
}

/// Encrypted, on-demand disk store for per-account GIF search API keys.
pub struct GifSearchCredentialStore {
    path: PathBuf,
    lock: Mutex<()>,
    cipher: CipherBackend,
}

impl GifSearchCredentialStore {
    /// Create a credential store backed by the process-wide `storage_protection` AEAD key.
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
            cipher: CipherBackend::StorageProtection,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_test_key(path: PathBuf, master_key: Zeroizing<[u8; 32]>) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
            cipher: CipherBackend::TestKey(master_key),
        }
    }

    #[cfg(test)]
    pub(crate) fn path(&self) -> &std::path::Path {
        &self.path
    }

    fn read_locked(&self) -> crate::error::Result<Option<StoredCredentialsFile>> {
        let mut raw = match fs::read(&self.path) {
            Ok(bytes) => Zeroizing::new(bytes),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                match fs::symlink_metadata(&self.path) {
                    Err(meta_err) if meta_err.kind() == io::ErrorKind::NotFound => {
                        return Ok(None);
                    }
                    Err(meta_err) => return Err(meta_err.into()),
                    Ok(_) => return Err(err.into()),
                }
            }
            Err(err) => return Err(err.into()),
        };

        let plaintext = self.cipher.unprotect(&mut raw)?;
        let parsed: StoredCredentialsFile = serde_json::from_slice(plaintext)?;
        drop(raw);
        if parsed.version != CREDENTIALS_SCHEMA_VERSION {
            return Err(CoreError::StorageProtection(
                StorageProtectionError::KeyMismatch,
            ));
        }
        Ok(Some(parsed))
    }

    fn write_locked(&self, file: &StoredCredentialsFile) -> crate::error::Result<()> {
        let serialized = Zeroizing::new(serde_json::to_vec(file)?);
        let ciphertext = self.cipher.protect(serialized)?;
        crate::private_storage::atomic_write(&self.path, &ciphertext)?;
        Ok(())
    }

    fn delete_file_locked(&self) -> crate::error::Result<()> {
        match fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err.into()),
        }
        #[cfg(unix)]
        if let Some(parent) = self.path.parent() {
            fs::File::open(parent)?.sync_all()?;
        }
        Ok(())
    }

    /// Persist an API key bound to `bound_api_base_url` for `client_id`.
    pub(crate) fn set(
        &self,
        client_id: &str,
        bound_api_base_url: String,
        api_key: GifSearchApiKey,
    ) -> std::result::Result<(), GifSearchError> {
        let _guard = self.lock.lock();
        let mut file = self
            .read_locked()
            .map_err(map_store_error)?
            .unwrap_or_default();
        let mut key_buf = api_key.into_inner();
        let api_key_plain = std::mem::take(&mut *key_buf);
        file.accounts.insert(
            client_id.to_owned(),
            StoredApiKeyEntry {
                bound_api_base_url,
                api_key: api_key_plain,
            },
        );
        self.write_locked(&file).map_err(map_store_error)
    }

    /// Remove any saved API key for `client_id`, deleting the backing file when empty.
    ///
    /// Propagates decryption and I/O errors so account retirement cleanup retries cleanly.
    pub fn forget_account(&self, client_id: &str) -> crate::error::Result<()> {
        let _guard = self.lock.lock();
        let Some(mut file) = self.read_locked()? else {
            return Ok(());
        };
        let removed = file.accounts.remove(client_id).is_some();
        if file.accounts.is_empty() {
            return self.delete_file_locked();
        }
        if removed {
            self.write_locked(&file)?;
        }
        Ok(())
    }

    /// Remove any saved API key for `client_id`, mapped to a privacy-safe [`GifSearchError`].
    pub(crate) fn clear(&self, client_id: &str) -> std::result::Result<(), GifSearchError> {
        self.forget_account(client_id).map_err(map_store_error)
    }

    /// Decrypt on demand and return the API key for `client_id` ONLY when its bound
    /// API v2 base URL matches `expected_api_base_url` exactly.
    pub(crate) fn load_for_base_url(
        &self,
        client_id: &str,
        expected_api_base_url: &str,
    ) -> std::result::Result<Option<GifSearchApiKey>, GifSearchError> {
        let _guard = self.lock.lock();
        let Some(mut file) = self.read_locked().map_err(map_store_error)? else {
            return Ok(None);
        };
        let Some(mut entry) = file.accounts.remove(client_id) else {
            return Ok(None);
        };
        if entry.bound_api_base_url != expected_api_base_url {
            return Ok(None);
        }
        let raw_key = Zeroizing::new(std::mem::take(&mut entry.api_key));
        GifSearchApiKey::parse(raw_key).map(Some)
    }

    /// Decrypt on demand and return only the non-secret bound API base URL for `client_id`.
    pub(crate) fn bound_base_url(
        &self,
        client_id: &str,
    ) -> std::result::Result<Option<String>, GifSearchError> {
        let _guard = self.lock.lock();
        let Some(mut file) = self.read_locked().map_err(map_store_error)? else {
            return Ok(None);
        };
        Ok(file
            .accounts
            .remove(client_id)
            .map(|mut entry| std::mem::take(&mut entry.bound_api_base_url)))
    }

    /// Return all account IDs present in the encrypted credential store (non-secret).
    pub(crate) fn stored_account_ids(&self) -> crate::error::Result<Vec<String>> {
        let _guard = self.lock.lock();
        let Some(file) = self.read_locked()? else {
            return Ok(Vec::new());
        };
        Ok(file.accounts.keys().cloned().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(value: &str) -> GifSearchApiKey {
        GifSearchApiKey::parse(Zeroizing::new(value.to_owned())).expect("valid test api key")
    }

    #[test]
    fn api_key_validation_and_redacted_debug() {
        let valid = key("klipy_test_KEY-123!~");
        let debug = format!("{valid:?}");
        assert_eq!(debug, "GifSearchApiKey([REDACTED])");
        assert!(!debug.contains("klipy_test_KEY"));

        // 1 byte and 512 bytes are valid.
        assert!(GifSearchApiKey::parse(Zeroizing::new("a".to_owned())).is_ok());
        assert!(GifSearchApiKey::parse(Zeroizing::new("k".repeat(MAX_API_KEY_BYTES))).is_ok());

        // Empty, oversized, whitespace, control chars, and non-ASCII are rejected.
        for bad in [
            String::new(),
            "k".repeat(MAX_API_KEY_BYTES + 1),
            " ".to_owned(),
            " key".to_owned(),
            "key ".to_owned(),
            "my key".to_owned(),
            "key\n".to_owned(),
            "key\r".to_owned(),
            "key\t".to_owned(),
            "key\u{0000}".to_owned(),
            "key\u{007f}".to_owned(),
            "kéy".to_owned(),
        ] {
            assert_eq!(
                GifSearchApiKey::parse(Zeroizing::new(bad)),
                Err(GifSearchError::InvalidApiKey)
            );
        }
    }

    #[test]
    fn encrypted_store_round_trips_isolates_accounts_and_deletes_when_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("gif-search-credentials.enc");
        let master = Zeroizing::new([0x55u8; 32]);
        let store = GifSearchCredentialStore::with_test_key(path.clone(), master);

        // Absent file returns None/Ok cleanly.
        assert_eq!(store.bound_base_url("alice").expect("absent bound"), None);
        assert_eq!(
            store
                .load_for_base_url("alice", "https://api.klipy.com/v2")
                .expect("absent load"),
            None
        );
        store.clear("alice").expect("clear absent is ok");
        assert!(!path.exists());

        // Persist keys for two accounts.
        store
            .set(
                "alice",
                "https://api.klipy.com/v2".to_owned(),
                key("alice-secret-klipy-key"),
            )
            .expect("set alice");
        store
            .set(
                "bob",
                "https://proxy.example/api/v2".to_owned(),
                key("bob-secret-proxy-key"),
            )
            .expect("set bob");

        // Ciphertext on disk must not contain plaintext keys or URLs.
        let disk_bytes = fs::read(&path).expect("read encrypted file");
        assert!(disk_bytes.starts_with(b"TGSGIFK1"));
        for secret in [
            "alice-secret-klipy-key",
            "bob-secret-proxy-key",
            "api.klipy.com",
        ] {
            assert!(
                !disk_bytes
                    .windows(secret.len())
                    .any(|w| w == secret.as_bytes()),
                "encrypted file leaked {secret}"
            );
        }

        // Exact URL binding & multi-account isolation.
        assert_eq!(
            store
                .load_for_base_url("alice", "https://api.klipy.com/v2")
                .expect("load alice")
                .as_ref()
                .map(GifSearchApiKey::as_str),
            Some("alice-secret-klipy-key")
        );
        assert_eq!(
            store
                .load_for_base_url("alice", "https://other.example/api/v2")
                .expect("mismatched url"),
            None
        );
        assert_eq!(
            store
                .load_for_base_url("bob", "https://api.klipy.com/v2")
                .expect("bob wrong url"),
            None
        );
        assert_eq!(
            store
                .load_for_base_url("bob", "https://proxy.example/api/v2")
                .expect("load bob")
                .as_ref()
                .map(GifSearchApiKey::as_str),
            Some("bob-secret-proxy-key")
        );
        assert_eq!(
            store.bound_base_url("alice").expect("alice bound"),
            Some("https://api.klipy.com/v2".to_owned())
        );

        // Clearing alice preserves bob.
        store.forget_account("alice").expect("forget alice");
        assert!(path.exists());
        assert_eq!(store.bound_base_url("alice").expect("alice cleared"), None);
        assert_eq!(
            store
                .load_for_base_url("bob", "https://proxy.example/api/v2")
                .expect("bob still present")
                .as_ref()
                .map(GifSearchApiKey::as_str),
            Some("bob-secret-proxy-key")
        );

        // Clearing the last account deletes the backing file completely.
        store.forget_account("bob").expect("forget bob");
        assert!(!path.exists());

        // Reopening with wrong key rejects tampered/wrong-key file.
        store
            .set(
                "alice",
                "https://api.klipy.com/v2".to_owned(),
                key("alice-secret-2"),
            )
            .expect("re-seed alice");
        let wrong_key_store =
            GifSearchCredentialStore::with_test_key(path.clone(), Zeroizing::new([0x99u8; 32]));
        assert_eq!(
            wrong_key_store.bound_base_url("alice"),
            Err(GifSearchError::CredentialStoreFailed)
        );
        assert_eq!(
            wrong_key_store.load_for_base_url("alice", "https://api.klipy.com/v2"),
            Err(GifSearchError::CredentialStoreFailed)
        );
        assert!(wrong_key_store.forget_account("alice").is_err());

        // Tampering with ciphertext is rejected.
        let mut raw = fs::read(&path).expect("read ciphertext");
        let last = raw.len() - 1;
        raw[last] ^= 0xff;
        fs::write(&path, raw).expect("write tampered ciphertext");
        assert_eq!(
            store.load_for_base_url("alice", "https://api.klipy.com/v2"),
            Err(GifSearchError::CredentialStoreFailed)
        );
    }

    #[test]
    fn storage_protection_backend_fails_closed_when_uninitialized_but_allows_absent_reads() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("gif-search-credentials.enc");
        let store = GifSearchCredentialStore::new(path.clone());

        // When no file exists yet, read/clear return cleanly without touching PROTECTION.
        assert_eq!(store.bound_base_url("alice").expect("absent bound"), None);
        assert_eq!(
            store
                .load_for_base_url("alice", "https://api.klipy.com/v2")
                .expect("absent load"),
            None
        );
        store.clear("alice").expect("absent clear");
        store.forget_account("alice").expect("absent forget");

        // Writing MUST fail closed when PROTECTION is uninitialized (never writes plaintext).
        assert_eq!(
            store.set(
                "alice",
                "https://api.klipy.com/v2".to_owned(),
                key("secret-never-plaintext"),
            ),
            Err(GifSearchError::StorageProtectionUnavailable)
        );
        assert!(!path.exists());

        // Reading or forgetting an existing file when PROTECTION is uninitialized MUST fail closed.
        fs::write(&path, b"TGSGIFK1123456789012stubciphertext").expect("write stub file");
        assert_eq!(
            store.bound_base_url("alice"),
            Err(GifSearchError::StorageProtectionUnavailable)
        );
        assert_eq!(
            store.load_for_base_url("alice", "https://api.klipy.com/v2"),
            Err(GifSearchError::StorageProtectionUnavailable)
        );
        assert_eq!(
            store.clear("alice"),
            Err(GifSearchError::StorageProtectionUnavailable)
        );
        assert!(store.forget_account("alice").is_err());
    }

    #[test]
    fn forget_account_propagates_io_errors_when_path_is_unreadable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("gif-search-credentials.enc");
        // Make the path a directory so fs::read fails with an I/O error.
        fs::create_dir(&path).expect("create blocking dir");
        let store = GifSearchCredentialStore::with_test_key(path, Zeroizing::new([0x77u8; 32]));
        assert!(store.forget_account("alice").is_err());
    }
}
