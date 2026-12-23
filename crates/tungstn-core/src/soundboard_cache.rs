//! Account-scoped verified disk LRU cache and MSC3916 fetcher for soundboard clips.
//!
//! Blobs live under `<account_store>/soundboard-cache/<key_hex>` so account logout and
//! store retirement erase every cached clip with the account's private storage directory.

use std::{
    collections::HashMap,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::sync::{Semaphore, watch};

use crate::{
    error::{CoreError, Result, SoundboardErrorCode},
    media::validated_mxc,
    soundboard::{
        MAX_SOUNDBOARD_RECEIVE_BYTES, format_sha256_digest, parse_sha256_digest,
        sha256_digest_to_hex, verify_sha256_digest,
    },
    soundboard_audio_bounds::{SoundboardAudioBoundsError, validate_soundboard_audio_container},
};

/// Maximum allowed size of one cached/downloaded soundboard clip (1 MiB, MSC4577).
pub const MAX_SOUND_BYTES: usize = MAX_SOUNDBOARD_RECEIVE_BYTES;
/// Default maximum number of cached soundboard files per account.
pub const MAX_ACCOUNT_SOUNDS: usize = 512;
/// Default maximum total size of cached soundboard files per account (128 MiB).
pub const MAX_ACCOUNT_SOUND_BYTES: u64 = 128 * 1024 * 1024;
const SOUNDBOARD_CACHE_DIR: &str = "soundboard-cache";
const READ_LIMITED_ERR_MSG: &str = "Endpoint response exceeds the size limit";

static LIVE_DOWNLOADS: Semaphore = Semaphore::const_new(4);
static PREFETCH_DOWNLOADS: Semaphore = Semaphore::const_new(2);

/// Concurrency lane for soundboard media downloads so background prefetches cannot starve live
/// playback triggers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SoundboardDownloadPriority {
    /// Interactive playback or user-triggered clip read (bounded to 4 concurrent downloads).
    Live,
    /// Opportunistic background pack prefetch (bounded to 2 concurrent downloads).
    Prefetch,
}

/// Verified audio clip read from disk cache or fetched via MSC3916.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedSoundboardAudio {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
    pub sha256: String,
}

/// Account-scoped verified disk LRU cache for soundboard clips.
#[derive(Debug, Clone)]
pub struct SoundboardCache {
    dir: PathBuf,
    max_sounds: usize,
    max_bytes: u64,
}

impl SoundboardCache {
    /// Open the soundboard cache inside `<account_store>/soundboard-cache` with default quotas.
    pub fn new(account_store: &Path) -> Self {
        Self::with_quotas(account_store, MAX_ACCOUNT_SOUNDS, MAX_ACCOUNT_SOUND_BYTES)
    }

    /// Open the soundboard cache with explicit count and byte quotas.
    pub fn with_quotas(account_store: &Path, max_sounds: usize, max_bytes: u64) -> Self {
        Self {
            dir: account_store.join(SOUNDBOARD_CACHE_DIR),
            max_sounds,
            max_bytes,
        }
    }

    /// Directory where this account's cached clips are persisted.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Compute the flat 64-hex cache key bound to BOTH `mxc_uri` and `expected_sha256` (when
    /// present) so a cached blob downloaded from one MXC can never satisfy a lookup for a
    /// different MXC URI.
    pub fn cache_key_hex(mxc_uri: &str, expected_sha256: Option<&str>) -> Result<String> {
        let mut hasher = Sha256::new();
        hasher.update(mxc_uri.as_bytes());
        if let Some(expected) = expected_sha256 {
            let digest = parse_sha256_digest(expected).ok_or_else(|| {
                CoreError::soundboard(
                    SoundboardErrorCode::HashMismatch,
                    "Invalid soundboard SHA-256 digest",
                )
            })?;
            hasher.update([0u8]);
            hasher.update(digest);
        }
        let key: [u8; 32] = hasher.finalize().into();
        Ok(sha256_digest_to_hex(&key))
    }

    fn path_for_key(&self, key_hex: &str) -> PathBuf {
        self.dir.join(key_hex)
    }

    /// Fast presence check for an existing regular cache file within the 1 MiB ceiling.
    pub fn has(&self, mxc_uri: &str, expected_sha256: Option<&str>) -> bool {
        Self::cache_key_hex(mxc_uri, expected_sha256).is_ok_and(|key| {
            fs::symlink_metadata(self.path_for_key(&key))
                .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_SOUND_BYTES as u64)
        })
    }

    /// Read and verify a cached audio clip, touching `mtime` for LRU recency on hit.
    ///
    /// Corrupt, non-audio, oversized, or digest-mismatched cache files are deleted so a
    /// subsequent fetch can recover cleanly.
    pub fn get_cached(
        &self,
        mxc_uri: &str,
        expected_sha256: Option<&str>,
    ) -> Result<Option<CachedSoundboardAudio>> {
        let key_hex = Self::cache_key_hex(mxc_uri, expected_sha256)?;
        let path = self.path_for_key(&key_hex);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() && meta.len() <= MAX_SOUND_BYTES as u64 => {}
            Ok(_) => {
                let _ = fs::remove_file(&path);
                return Ok(None);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }

        let file = match fs::File::open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };

        let mut bytes = Vec::new();
        file.take((MAX_SOUND_BYTES + 1) as u64)
            .read_to_end(&mut bytes)?;

        let Some(content_type) = validate_audio_bytes(&bytes, expected_sha256).ok() else {
            let _ = fs::remove_file(&path);
            return Ok(None);
        };

        touch_mtime(&path);

        let sha256 = format_sha256_digest(&bytes);
        Ok(Some(CachedSoundboardAudio {
            bytes,
            content_type,
            sha256,
        }))
    }

    /// Verify and atomically persist an audio clip, then evict least-recently-used entries
    /// until count and byte quotas are satisfied.
    pub fn put_cached(
        &self,
        mxc_uri: &str,
        expected_sha256: Option<&str>,
        data: &[u8],
    ) -> Result<CachedSoundboardAudio> {
        let content_type = validate_audio_bytes(data, expected_sha256)?;
        let key_hex = Self::cache_key_hex(mxc_uri, expected_sha256)?;
        let path = self.path_for_key(&key_hex);

        crate::private_storage::atomic_write(&path, data)?;
        self.evict_lru(&key_hex)?;

        Ok(CachedSoundboardAudio {
            bytes: data.to_vec(),
            content_type,
            sha256: format_sha256_digest(data),
        })
    }

    fn evict_lru(&self, keep_key_hex: &str) -> io::Result<()> {
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };

        let mut files = Vec::new();
        let mut total_bytes: u64 = 0;

        for entry in entries {
            let entry = entry?;
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let file_name = entry.file_name().to_string_lossy().into_owned();
            // Skip temporary atomic-write siblings.
            if !is_cache_key_filename(&file_name) {
                continue;
            }
            let len = meta.len();
            let modified = meta.modified().unwrap_or(UNIX_EPOCH);
            total_bytes = total_bytes.saturating_add(len);
            files.push((modified, file_name, entry.path(), len));
        }

        let mut total_count = files.len();
        if total_count <= self.max_sounds && total_bytes <= self.max_bytes {
            return Ok(());
        }

        files.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));

        for (_, file_name, path, len) in files {
            if total_count <= self.max_sounds && total_bytes <= self.max_bytes {
                break;
            }
            if file_name == keep_key_hex {
                continue;
            }
            match fs::remove_file(&path) {
                Ok(()) => {
                    total_count = total_count.saturating_sub(1);
                    total_bytes = total_bytes.saturating_sub(len);
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    total_count = total_count.saturating_sub(1);
                    total_bytes = total_bytes.saturating_sub(len);
                }
                Err(_) => {}
            }
        }

        Ok(())
    }
}

fn is_cache_key_filename(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn touch_mtime(path: &Path) {
    let _ = fs::OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|file| file.set_modified(SystemTime::now()));
}

fn validate_audio_bytes(bytes: &[u8], expected_sha256: Option<&str>) -> Result<&'static str> {
    if bytes.len() > MAX_SOUND_BYTES {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            format!("Soundboard clip exceeds the {MAX_SOUND_BYTES}-byte limit"),
        ));
    }
    match validate_soundboard_audio_container(bytes) {
        Ok(content_type) => {
            if let Some(expected) = expected_sha256
                && !verify_sha256_digest(bytes, expected)
            {
                return Err(CoreError::soundboard(
                    SoundboardErrorCode::HashMismatch,
                    "Soundboard clip SHA-256 digest does not match",
                ));
            }
            Ok(content_type)
        }
        Err(SoundboardAudioBoundsError::UnsupportedContainer(msg)) => Err(CoreError::soundboard(
            SoundboardErrorCode::UnsupportedAudio,
            msg,
        )),
        Err(SoundboardAudioBoundsError::ExceedsBounds(msg)) => {
            if let Some(expected) = expected_sha256
                && !verify_sha256_digest(bytes, expected)
            {
                return Err(CoreError::soundboard(
                    SoundboardErrorCode::HashMismatch,
                    "Soundboard clip SHA-256 digest does not match",
                ));
            }
            Err(CoreError::soundboard(
                SoundboardErrorCode::PayloadTooLarge,
                msg,
            ))
        }
    }
}

fn soundboard_download_status_error(status: reqwest::StatusCode) -> CoreError {
    match status {
        reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE => CoreError::MatrixApi {
            kind: "M_NOT_FOUND".to_owned(),
            code: Some("404".to_owned()),
            msg: format!(
                "Soundboard audio not found on homeserver (HTTP {})",
                status.as_u16()
            ),
        },
        reqwest::StatusCode::PAYLOAD_TOO_LARGE => CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            format!("Soundboard clip exceeds the {MAX_SOUND_BYTES}-byte download limit"),
        ),
        other => CoreError::MatrixApi {
            kind: "M_UNKNOWN".to_owned(),
            code: Some(other.as_u16().to_string()),
            msg: format!("Soundboard download failed with status {}", other.as_u16()),
        },
    }
}

/// Fetch and verify a soundboard clip via MSC3916 authenticated media (with legacy v3 fallback),
/// using the live playback download lane (4 concurrent downloads) and streaming body size to 1 MiB.
pub async fn fetch_soundboard_audio(
    client: &matrix_sdk::Client,
    mxc_uri: &str,
    expected_sha256: Option<&str>,
) -> Result<CachedSoundboardAudio> {
    fetch_soundboard_audio_with_priority(
        client,
        mxc_uri,
        expected_sha256,
        SoundboardDownloadPriority::Live,
    )
    .await
}

/// Download raw soundboard bytes via MSC3916 authenticated media (with legacy v3 fallback),
/// bounding download concurrency per [`SoundboardDownloadPriority`] lane and streaming body size
/// to 1 MiB.
async fn download_soundboard_bytes(
    client: &matrix_sdk::Client,
    mxc_uri: &str,
    priority: SoundboardDownloadPriority,
) -> Result<Vec<u8>> {
    use matrix_sdk::ruma::MxcUri;
    use matrix_sdk::ruma::api::{
        Metadata, OutgoingRequestExt,
        auth_scheme::SendAccessToken,
        client::{authenticated_media::get_content, media},
    };

    let mxc = <&MxcUri>::from(
        validated_mxc(mxc_uri).ok_or_else(|| CoreError::msg("Invalid soundboard media URL"))?,
    );

    let semaphore = match priority {
        SoundboardDownloadPriority::Live => &LIVE_DOWNLOADS,
        SoundboardDownloadPriority::Prefetch => &PREFETCH_DOWNLOADS,
    };
    let _permit = semaphore.acquire().await.map_err(anyhow::Error::from)?;
    let versions = client.supported_versions().await?;
    let homeserver = client.homeserver();
    let request = if get_content::v1::Request::PATH_BUILDER.is_supported(&versions) {
        let token = client
            .access_token()
            .ok_or_else(|| CoreError::msg("Missing session"))?;
        get_content::v1::Request::from_uri(mxc)?.try_into_http_request::<Vec<u8>>(
            homeserver.as_str(),
            SendAccessToken::IfRequired(&token),
            std::borrow::Cow::Borrowed(&versions),
        )
    } else {
        #[allow(
            deprecated,
            reason = "Fallback to legacy unauthenticated media v3 endpoint when homeserver lacks authenticated media v1"
        )]
        media::get_content::v3::Request::from_url(mxc)?.try_into_http_request::<Vec<u8>>(
            homeserver.as_str(),
            SendAccessToken::None,
            std::borrow::Cow::Borrowed(&versions),
        )
    }
    .map_err(anyhow::Error::from)?;

    let response = client
        .http_client()
        .raw()
        .execute(request.try_into()?)
        .await?;
    let status = response.status();
    if !status.is_success() {
        return Err(soundboard_download_status_error(status));
    }

    crate::net::ssrf::read_limited(response, MAX_SOUND_BYTES)
        .await
        .map_err(|error| match error {
            CoreError::Network(message) if message == READ_LIMITED_ERR_MSG => {
                CoreError::soundboard(
                    SoundboardErrorCode::PayloadTooLarge,
                    format!("Soundboard clip exceeds the {MAX_SOUND_BYTES}-byte download limit"),
                )
            }
            other => other,
        })
}

/// Fetch and verify a soundboard clip via MSC3916 authenticated media (with legacy v3 fallback),
/// bounding download concurrency per [`SoundboardDownloadPriority`] lane and streaming body size
/// to 1 MiB.
pub async fn fetch_soundboard_audio_with_priority(
    client: &matrix_sdk::Client,
    mxc_uri: &str,
    expected_sha256: Option<&str>,
    priority: SoundboardDownloadPriority,
) -> Result<CachedSoundboardAudio> {
    if validated_mxc(mxc_uri).is_none() {
        return Err(CoreError::msg("Invalid soundboard media URL"));
    }
    if let Some(expected) = expected_sha256
        && parse_sha256_digest(expected).is_none()
    {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::HashMismatch,
            "Invalid soundboard SHA-256 digest",
        ));
    }

    let bytes = download_soundboard_bytes(client, mxc_uri, priority).await?;
    let content_type = validate_audio_bytes(&bytes, expected_sha256)?;
    let sha256 = format_sha256_digest(&bytes);
    Ok(CachedSoundboardAudio {
        bytes,
        content_type,
        sha256,
    })
}

/// Decrypt a bounded (`<= 1 MiB`) strict-E2EE soundboard ciphertext blob in RAM using Matrix
/// `AttachmentDecryptor` (verifying ciphertext `hashes.sha256`) and validate the resulting
/// plaintext against magic-byte audio sniffing and optional plaintext `expected_sha256`.
///
/// Decrypted plaintext MUST NOT be written to the unencrypted on-disk `SoundboardCache`.
pub fn decrypt_soundboard_audio_bytes(
    ciphertext: &[u8],
    encrypted_file: matrix_sdk::ruma::events::room::EncryptedFile,
    expected_sha256: Option<&str>,
) -> Result<CachedSoundboardAudio> {
    if ciphertext.len() > MAX_SOUND_BYTES {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            format!("Soundboard clip exceeds the {MAX_SOUND_BYTES}-byte limit"),
        ));
    }
    if let Some(expected) = expected_sha256
        && parse_sha256_digest(expected).is_none()
    {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::HashMismatch,
            "Invalid soundboard SHA-256 digest",
        ));
    }

    let mut cursor = io::Cursor::new(ciphertext);
    let decryptor =
        matrix_sdk_base::crypto::AttachmentDecryptor::new(&mut cursor, encrypted_file.into())
            .map_err(|error| {
                CoreError::Crypto(format!(
                    "Failed to initialize soundboard decryptor: {error}"
                ))
            })?;

    let mut plaintext = Vec::with_capacity(ciphertext.len());
    decryptor
        .take((MAX_SOUND_BYTES + 1) as u64)
        .read_to_end(&mut plaintext)
        .map_err(|error| {
            CoreError::soundboard(
                SoundboardErrorCode::HashMismatch,
                format!("Failed to decrypt soundboard audio: {error}"),
            )
        })?;

    let content_type = validate_audio_bytes(&plaintext, expected_sha256)?;
    let sha256 = format_sha256_digest(&plaintext);
    Ok(CachedSoundboardAudio {
        bytes: plaintext,
        content_type,
        sha256,
    })
}

/// Fetch a strict-E2EE soundboard clip via bounded (`<= 1 MiB`) MSC3916 HTTP download and
/// decrypt it in RAM without writing decrypted plaintext to disk.
pub async fn fetch_and_decrypt_soundboard_audio(
    client: &matrix_sdk::Client,
    encrypted_file: matrix_sdk::ruma::events::room::EncryptedFile,
    expected_sha256: Option<&str>,
) -> Result<CachedSoundboardAudio> {
    let mxc_uri = encrypted_file.url.as_str().to_owned();
    if validated_mxc(&mxc_uri).is_none() {
        return Err(CoreError::msg("Invalid soundboard media URL"));
    }
    if let Some(expected) = expected_sha256
        && parse_sha256_digest(expected).is_none()
    {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::HashMismatch,
            "Invalid soundboard SHA-256 digest",
        ));
    }

    let ciphertext =
        download_soundboard_bytes(client, &mxc_uri, SoundboardDownloadPriority::Live).await?;
    decrypt_soundboard_audio_bytes(&ciphertext, encrypted_file, expected_sha256)
}

type InFlightDownloadMap = Arc<Mutex<HashMap<(String, String), Arc<watch::Sender<bool>>>>>;

/// Coordinates concurrent downloads so identical `(client_id, cache_key_hex)` fetches
/// coalesce onto a single network request without lost wakeups.
#[derive(Default)]
pub(crate) struct SoundboardInFlightDownloads {
    inner: InFlightDownloadMap,
}

pub(crate) enum InFlightAcquire {
    Leader(InFlightDownloadGuard),
    Waiter(watch::Receiver<bool>),
}

pub(crate) struct InFlightDownloadGuard {
    inner: InFlightDownloadMap,
    key: (String, String),
    tx: Arc<watch::Sender<bool>>,
}

impl Drop for InFlightDownloadGuard {
    fn drop(&mut self) {
        let mut map = self.inner.lock();
        if map
            .get(&self.key)
            .is_some_and(|existing| Arc::ptr_eq(existing, &self.tx))
        {
            map.remove(&self.key);
        }
        drop(map);
        let _ = self.tx.send_replace(true);
    }
}

impl SoundboardInFlightDownloads {
    pub(crate) fn acquire_or_wait(&self, client_id: &str, key_hex: &str) -> InFlightAcquire {
        let key = (client_id.to_owned(), key_hex.to_owned());
        let mut map = self.inner.lock();
        if let Some(tx) = map.get(&key) {
            return InFlightAcquire::Waiter(tx.subscribe());
        }
        let (tx, _rx) = watch::channel(false);
        let tx = Arc::new(tx);
        map.insert(key.clone(), tx.clone());
        InFlightAcquire::Leader(InFlightDownloadGuard {
            inner: self.inner.clone(),
            key,
            tx,
        })
    }

    pub(crate) fn is_in_flight(&self, client_id: &str, key_hex: &str) -> bool {
        self.inner
            .lock()
            .contains_key(&(client_id.to_owned(), key_hex.to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::{Duration, SystemTime};

    use super::{
        InFlightAcquire, MAX_SOUND_BYTES, SoundboardCache, SoundboardInFlightDownloads,
        fetch_soundboard_audio,
    };
    use crate::error::{CoreError, Result, SoundboardErrorCode};
    use crate::soundboard::format_sha256_digest;

    fn ogg_blob(tag: &str, total_len: usize) -> Vec<u8> {
        if total_len > MAX_SOUND_BYTES {
            let mut data =
                crate::soundboard_audio_bounds::test_fixtures::valid_ogg_opus_tagged(tag, 256);
            data.resize(total_len, 0x2A);
            return data;
        }
        crate::soundboard_audio_bounds::test_fixtures::valid_ogg_opus_tagged(tag, total_len)
    }

    #[test]
    fn enforces_size_audio_sniffing_hash_verification_and_account_store_lifecycle() -> Result<()> {
        let root = tempfile::tempdir()?;
        let account_store = root.path().join("account-alice");
        let cache = SoundboardCache::new(&account_store);

        let valid = ogg_blob("airhorn", 64);
        let expected_hash = format_sha256_digest(&valid);
        let stored = cache.put_cached("mxc://example.org/horn", Some(&expected_hash), &valid)?;
        assert_eq!(stored.content_type, "audio/ogg");
        assert_eq!(stored.sha256, expected_hash);
        assert!(cache.dir().ends_with("soundboard-cache"));
        assert!(cache.has("mxc://example.org/horn", Some(&expected_hash)));

        let hit = cache
            .get_cached("mxc://example.org/horn", Some(&expected_hash))?
            .expect("cached audio hit");
        assert_eq!(hit.bytes, valid);
        assert_eq!(hit.content_type, "audio/ogg");

        // Rejects oversized (> 1 MiB) clip
        let oversized = ogg_blob("huge", MAX_SOUND_BYTES + 1);
        let err = cache
            .put_cached("mxc://example.org/huge", None, &oversized)
            .expect_err("oversized clip must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::PayloadTooLarge,
                ..
            }
        ));

        // Rejects non-audio bytes (HTML / PNG / plain text)
        for bad in [&b"<html>nope</html>"[..], b"\x89PNG\r\n\x1a\npng", b"plain"] {
            let err = cache
                .put_cached("mxc://example.org/bad", None, bad)
                .expect_err("non-audio bytes must fail");
            assert!(matches!(
                err,
                CoreError::Soundboard {
                    code: SoundboardErrorCode::UnsupportedAudio,
                    ..
                }
            ));
        }

        // Rejects audio decompression bombs (e.g. FLAC claiming 1 hour of audio in < 1 KiB)
        let flac_bomb = crate::soundboard_audio_bounds::test_fixtures::build_flac(
            48_000,
            2,
            48_000 * 3600,
            1,
            0x0C,
        );
        let err = cache
            .put_cached("mxc://example.org/bomb", None, &flac_bomb)
            .expect_err("audio decompression bomb must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::PayloadTooLarge,
                ..
            }
        ));

        // Rejects SHA-256 mismatch
        let wrong_hash = format_sha256_digest(b"OggS-different");
        let err = cache
            .put_cached("mxc://example.org/horn", Some(&wrong_hash), &valid)
            .expect_err("hash mismatch must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::HashMismatch,
                ..
            }
        ));

        // Corrupt on-disk entry is automatically purged on read
        let key_hex =
            SoundboardCache::cache_key_hex("mxc://example.org/horn", Some(&expected_hash))?;
        let file_path = cache.dir().join(&key_hex);
        fs::write(&file_path, b"OggS-tampered-bytes")?;
        assert!(
            cache
                .get_cached("mxc://example.org/horn", Some(&expected_hash))?
                .is_none()
        );
        assert!(!file_path.exists(), "tampered cache file must be removed");

        // Account store retirement wipes soundboard-cache along with the account store
        cache.put_cached("mxc://example.org/horn", Some(&expected_hash), &valid)?;
        assert!(cache.dir().exists());
        fs::remove_dir_all(&account_store)?;
        assert!(!cache.dir().exists());
        assert!(
            cache
                .get_cached("mxc://example.org/horn", Some(&expected_hash))?
                .is_none()
        );

        Ok(())
    }

    #[test]
    fn lru_eviction_respects_count_and_byte_quotas_and_touch_on_read() -> Result<()> {
        let root = tempfile::tempdir()?;
        let cache = SoundboardCache::with_quotas(root.path(), 2, 512);

        let a = ogg_blob("a", 160);
        let b = ogg_blob("b", 160);
        let c = ogg_blob("c", 160);
        let d = ogg_blob("d", 220);

        cache.put_cached("mxc://example.org/a", None, &a)?;
        cache.put_cached("mxc://example.org/b", None, &b)?;

        // Backdate `a` and `b` so `a` is oldest, then read `a` to touch its mtime.
        let key_a = SoundboardCache::cache_key_hex("mxc://example.org/a", None)?;
        let key_b = SoundboardCache::cache_key_hex("mxc://example.org/b", None)?;
        let now = SystemTime::now();
        fs::OpenOptions::new()
            .write(true)
            .open(cache.dir().join(&key_a))?
            .set_modified(now - Duration::from_secs(120))?;
        fs::OpenOptions::new()
            .write(true)
            .open(cache.dir().join(&key_b))?
            .set_modified(now - Duration::from_secs(60))?;

        // Reading `a` refreshes its mtime to now, making `b` the LRU entry.
        assert!(cache.get_cached("mxc://example.org/a", None)?.is_some());

        // Adding `c` exceeds max_sounds (2): `b` must be evicted, `a` and `c` survive.
        cache.put_cached("mxc://example.org/c", None, &c)?;
        assert!(
            !cache.has("mxc://example.org/b", None),
            "LRU entry b must be evicted"
        );
        assert!(
            cache.has("mxc://example.org/a", None),
            "recently-read entry a must survive"
        );
        assert!(
            cache.has("mxc://example.org/c", None),
            "newly written entry c must survive"
        );

        // Now test byte quota eviction (max_bytes = 400; set a older than c, add d=220 so 160+160+220=540 > 400)
        let key_c = SoundboardCache::cache_key_hex("mxc://example.org/c", None)?;
        let cache_bytes = SoundboardCache::with_quotas(root.path(), 10, 400);
        fs::OpenOptions::new()
            .write(true)
            .open(cache_bytes.dir().join(&key_a))?
            .set_modified(now - Duration::from_secs(300))?;
        fs::OpenOptions::new()
            .write(true)
            .open(cache_bytes.dir().join(&key_c))?
            .set_modified(now - Duration::from_secs(10))?;

        cache_bytes.put_cached("mxc://example.org/d", None, &d)?;
        assert!(
            !cache_bytes.has("mxc://example.org/a", None),
            "oldest entry a must be evicted to satisfy byte quota"
        );
        assert!(cache_bytes.has("mxc://example.org/c", None));
        assert!(cache_bytes.has("mxc://example.org/d", None));

        Ok(())
    }

    #[test]
    fn cache_key_binds_mxc_and_sha256_preventing_cross_mxc_aliasing() -> Result<()> {
        let root = tempfile::tempdir()?;
        let cache = SoundboardCache::new(root.path());

        let external_blob = ogg_blob("external-secret-audio", 96);
        let shared_digest = format_sha256_digest(&external_blob);

        let external_mxc = "mxc://evil.example/external-clip";
        let room_mxc = "mxc://home.example/room-clip";

        assert_ne!(
            SoundboardCache::cache_key_hex(external_mxc, Some(&shared_digest))?,
            SoundboardCache::cache_key_hex(room_mxc, Some(&shared_digest))?,
            "cache keys must bind both MXC URI and expected sha256"
        );

        cache.put_cached(external_mxc, Some(&shared_digest), &external_blob)?;
        assert!(cache.has(external_mxc, Some(&shared_digest)));
        assert!(
            cache
                .get_cached(external_mxc, Some(&shared_digest))?
                .is_some()
        );

        // Looking up a different MXC with the attacker-supplied external digest must NOT hit.
        assert!(!cache.has(room_mxc, Some(&shared_digest)));
        assert!(cache.get_cached(room_mxc, Some(&shared_digest))?.is_none());

        Ok(())
    }

    #[tokio::test]
    async fn fetch_validates_mxc_and_digest_before_connecting() -> Result<()> {
        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server.client_builder().build().await;

        let err = fetch_soundboard_audio(&client, "https://example.org/evil.ogg", None)
            .await
            .expect_err("non-mxc URI must be rejected");
        assert_eq!(err.to_string(), "Invalid soundboard media URL");

        let err = fetch_soundboard_audio(&client, "mxc://example.org/ok", Some("base64:bad"))
            .await
            .expect_err("malformed sha256 must be rejected before connecting");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::HashMismatch,
                ..
            }
        ));
        Ok(())
    }

    #[tokio::test]
    async fn fetch_preserves_http_not_found_and_upstream_error_statuses() -> Result<()> {
        use serde_json::json;
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server.mock_versions().ok().mount().await;

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/missing",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "Not found"
            })))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/gone"))
            .respond_with(ResponseTemplate::new(410))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/too-big",
            ))
            .respond_with(ResponseTemplate::new(413))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/server-err",
            ))
            .respond_with(ResponseTemplate::new(500))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/unavailable",
            ))
            .respond_with(ResponseTemplate::new(503))
            .mount(server.server())
            .await;

        let not_found = fetch_soundboard_audio(&client, "mxc://example.org/missing", None)
            .await
            .expect_err("404 must fail");
        match not_found {
            CoreError::MatrixApi { kind, code, .. } => {
                assert_eq!(kind, "M_NOT_FOUND");
                assert_eq!(code.as_deref(), Some("404"));
            }
            other => panic!("expected MatrixApi 404, got {other:?}"),
        }

        let gone = fetch_soundboard_audio(&client, "mxc://example.org/gone", None)
            .await
            .expect_err("410 must fail");
        match gone {
            CoreError::MatrixApi { kind, code, .. } => {
                assert_eq!(kind, "M_NOT_FOUND");
                assert_eq!(code.as_deref(), Some("404"));
            }
            other => panic!("expected MatrixApi 404 for 410 Gone, got {other:?}"),
        }

        let too_large = fetch_soundboard_audio(&client, "mxc://example.org/too-big", None)
            .await
            .expect_err("413 must fail");
        assert!(matches!(
            too_large,
            CoreError::Soundboard {
                code: SoundboardErrorCode::PayloadTooLarge,
                ..
            }
        ));

        for (media_id, expected_status) in [("server-err", "500"), ("unavailable", "503")] {
            let err =
                fetch_soundboard_audio(&client, &format!("mxc://example.org/{media_id}"), None)
                    .await
                    .expect_err("5xx must fail");
            match err {
                CoreError::MatrixApi { kind, code, .. } => {
                    assert_eq!(kind, "M_UNKNOWN");
                    assert_eq!(code.as_deref(), Some(expected_status));
                }
                other => panic!("expected MatrixApi {expected_status}, got {other:?}"),
            }
        }

        Ok(())
    }

    #[tokio::test]
    async fn in_flight_download_deduper_wakes_waiters_on_leader_drop() {
        let deduper = SoundboardInFlightDownloads::default();
        let leader = match deduper.acquire_or_wait("alice", "deadbeef") {
            InFlightAcquire::Leader(guard) => guard,
            InFlightAcquire::Waiter(_) => panic!("first caller must be leader"),
        };
        assert!(deduper.is_in_flight("alice", "deadbeef"));

        let mut waiter = match deduper.acquire_or_wait("alice", "deadbeef") {
            InFlightAcquire::Waiter(rx) => rx,
            InFlightAcquire::Leader(_) => panic!("second caller must wait"),
        };
        let wait_task = tokio::spawn(async move {
            let _ = waiter.wait_for(|done| *done).await;
        });
        drop(leader);
        tokio::time::timeout(Duration::from_secs(1), wait_task)
            .await
            .expect("waiter should wake when leader drops")
            .expect("waiter task should not panic");

        assert!(!deduper.is_in_flight("alice", "deadbeef"));
        assert!(matches!(
            deduper.acquire_or_wait("alice", "deadbeef"),
            InFlightAcquire::Leader(_)
        ));
    }

    #[tokio::test]
    async fn in_flight_download_deduper_does_not_deadlock_when_leader_drops_before_wait() {
        let deduper = SoundboardInFlightDownloads::default();
        let leader = match deduper.acquire_or_wait("alice", "cafebabe") {
            InFlightAcquire::Leader(guard) => guard,
            InFlightAcquire::Waiter(_) => panic!("first caller must be leader"),
        };
        let mut waiter = match deduper.acquire_or_wait("alice", "cafebabe") {
            InFlightAcquire::Waiter(rx) => rx,
            InFlightAcquire::Leader(_) => panic!("second caller must wait"),
        };

        // Leader finishes and drops BEFORE the waiter begins awaiting the watch receiver.
        drop(leader);

        tokio::time::timeout(Duration::from_secs(1), waiter.wait_for(|done| *done))
            .await
            .expect("waiter must not deadlock when leader finishes before await")
            .expect("watch channel should observe done == true");
        assert!(!deduper.is_in_flight("alice", "cafebabe"));
    }

    #[tokio::test]
    async fn decrypt_and_fetch_strict_e2ee_soundboard_audio_enforces_integrity_magic_bytes_and_1mib_cap()
    -> Result<()> {
        use std::io::Read;

        use matrix_sdk::ruma::events::room::EncryptedFile;
        use matrix_sdk_base::crypto::AttachmentEncryptor;
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        use super::{decrypt_soundboard_audio_bytes, fetch_and_decrypt_soundboard_audio};

        fn encrypt_for_mxc(plaintext: &[u8], mxc: &str) -> (Vec<u8>, EncryptedFile) {
            let mut cursor = std::io::Cursor::new(plaintext);
            let mut encryptor = AttachmentEncryptor::new(&mut cursor);
            let mut ciphertext = Vec::new();
            encryptor
                .read_to_end(&mut ciphertext)
                .expect("encrypt attachment");
            let info = encryptor.finish();
            let mut file_json = serde_json::to_value(&info).expect("serialize EncryptedFileInfo");
            file_json
                .as_object_mut()
                .expect("object")
                .insert("url".to_owned(), serde_json::Value::String(mxc.to_owned()));
            let encrypted_file: EncryptedFile =
                serde_json::from_value(file_json).expect("valid EncryptedFile");
            (ciphertext, encrypted_file)
        }

        // 1. Valid encrypted OGG clip decrypts and verifies plaintext sha256 + magic bytes.
        let plaintext = ogg_blob("strict-e2ee-clip", 256);
        let plaintext_sha = format_sha256_digest(&plaintext);
        let (ciphertext, encrypted_file) = encrypt_for_mxc(&plaintext, "mxc://example.org/sec1");
        assert_ne!(ciphertext, plaintext);

        let decrypted = decrypt_soundboard_audio_bytes(
            &ciphertext,
            encrypted_file.clone(),
            Some(&plaintext_sha),
        )?;
        assert_eq!(decrypted.bytes, plaintext);
        assert_eq!(decrypted.content_type, "audio/ogg");
        assert_eq!(decrypted.sha256, plaintext_sha);

        // 2. Tampered ciphertext fails AttachmentDecryptor ciphertext SHA-256 verification.
        let mut tampered = ciphertext.clone();
        tampered[0] ^= 0xFF;
        let err =
            decrypt_soundboard_audio_bytes(&tampered, encrypted_file.clone(), Some(&plaintext_sha))
                .expect_err("tampered ciphertext must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::HashMismatch,
                ..
            }
        ));

        // 3. Wrong expected plaintext sha256 fails HashMismatch.
        let wrong_sha = format_sha256_digest(b"OggS-other");
        let err =
            decrypt_soundboard_audio_bytes(&ciphertext, encrypted_file.clone(), Some(&wrong_sha))
                .expect_err("wrong plaintext sha256 must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::HashMismatch,
                ..
            }
        ));

        // 4. Encrypted non-audio bytes (HTML) fail magic-byte check after decryption.
        let (html_ct, html_file) =
            encrypt_for_mxc(b"<html>not audio</html>", "mxc://example.org/html");
        let err = decrypt_soundboard_audio_bytes(&html_ct, html_file, None)
            .expect_err("decrypted non-audio must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::UnsupportedAudio,
                ..
            }
        ));

        // 5. Oversized (> 1 MiB) ciphertext fails PayloadTooLarge immediately.
        let oversized = vec![0xAB; MAX_SOUND_BYTES + 1];
        let err = decrypt_soundboard_audio_bytes(&oversized, encrypted_file.clone(), None)
            .expect_err("ciphertext > 1 MiB must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::PayloadTooLarge,
                ..
            }
        ));

        // 6. End-to-end HTTP fetch + decrypt via MSC3916 path (bounded 1 MiB, RAM-only).
        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server.mock_versions().ok().mount().await;

        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/sec1"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(ciphertext))
            .mount(server.server())
            .await;

        let fetched =
            fetch_and_decrypt_soundboard_audio(&client, encrypted_file, Some(&plaintext_sha))
                .await?;
        assert_eq!(fetched.bytes, plaintext);
        assert_eq!(fetched.content_type, "audio/ogg");
        assert_eq!(fetched.sha256, plaintext_sha);

        // Oversized HTTP response (> 1 MiB) fails PayloadTooLarge before decrypting.
        let (_, big_file) = encrypt_for_mxc(&ogg_blob("small", 32), "mxc://example.org/sec-big");
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/sec-big",
            ))
            .respond_with(
                ResponseTemplate::new(200).set_body_bytes(vec![0u8; MAX_SOUND_BYTES + 16]),
            )
            .mount(server.server())
            .await;
        let err = fetch_and_decrypt_soundboard_audio(&client, big_file, None)
            .await
            .expect_err("oversized HTTP ciphertext must fail");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::PayloadTooLarge,
                ..
            }
        ));

        Ok(())
    }
}
