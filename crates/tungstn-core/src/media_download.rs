//! Streaming Matrix media downloads to private staging files.
//!
//! Supports both plain (`mxc://`) and V2 E2EE (`MediaSource::Encrypted`) downloads
//! of arbitrary size (>64 MiB) without buffering the payload in RAM or passing
//! media bytes across the JSON-RPC stdio pipe, plus resumable HTTP `Range`/`If-Range`
//! downloads with 1×-peak-disk single-pass V2 E2EE resume.

#[cfg(windows)]
mod disk_space_windows;

use std::{
    borrow::Cow,
    cmp::Reverse,
    collections::{BTreeSet, HashMap, VecDeque},
    fmt::Write as _,
    fs,
    io::{self, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use aes::{
    Aes256,
    cipher::{KeyIvInit, StreamCipher},
};
use bytes::Bytes;
use matrix_sdk::ruma::{
    MxcUri,
    api::{
        Metadata, OutgoingRequestExt,
        auth_scheme::SendAccessToken,
        client::{authenticated_media::get_content, media},
    },
    events::room::{
        EncryptedFile, EncryptedFileHash, EncryptedFileHashAlgorithm, EncryptedFileInfo,
        MediaSource,
    },
};
use parking_lot::Mutex;
use reqwest::{
    Method, StatusCode,
    header::{ETAG, IF_RANGE, LAST_MODIFIED, RANGE},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::{
    ResumableMediaDownloadInfo,
    events::{MediaDownloadErrorCode, MediaDownloadPhase},
};
use url::Url;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::error::CoreError;
use crate::net::ssrf::{
    self, FREE_DISK_RESERVE_BYTES, MAX_UNKNOWN_LENGTH_DOWNLOAD_BYTES, media_stream_client,
};

/// Maximum accepted `source_json` payload size in bytes (16 KiB).
pub const MAX_SOURCE_JSON_BYTES: usize = 16 * 1024;

/// Maximum active + queued streaming media downloads allowed simultaneously.
pub const MAX_TOTAL_DOWNLOADS: usize = 16;

/// Retention TTL for resumable partial downloads in staging (7 days).
pub const RESUME_PARTIAL_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1000;

const RESUME_META_VERSION: u32 = 1;
const RUNTIME_EXPIRED_SWEEP_INTERVAL_MS: u64 = 60 * 60 * 1000;
const MAX_META_JSON_BYTES: u64 = 16 * 1024;
const MAX_GLOBAL_ACTIVE_DOWNLOADS: usize = 4;
const MAX_ORIGIN_ACTIVE_DOWNLOADS: usize = 2;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const CHANNEL_CAPACITY: usize = 8;
pub(crate) const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
const DISK_SPACE_RECHECK_INTERVAL_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
const STALL_WINDOW: Duration = Duration::from_secs(60);
const MIN_THROUGHPUT_BYTES_PER_SEC: u64 = 1024;
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(100);
const PROGRESS_MIN_DELTA_BYTES: u64 = 64 * 1024;
const PROGRESS_FORCE_INTERVAL: Duration = Duration::from_millis(500);
const MAX_CONTENT_TYPE_LEN: usize = 255;
const MAX_HEADER_VALUE_LEN: usize = 512;

type Aes256Ctr = ctr::Ctr128BE<Aes256>;

/// Throttled progress callback invoked during streaming media downloads.
pub type DownloadProgressCallback = Arc<dyn Fn(MediaDownloadPhase, u64, Option<u64>) + Send + Sync>;

/// Parameters for streaming a Matrix media attachment to the private staging directory.
pub struct MediaDownloadRequest {
    pub download_id: Uuid,
    pub client_id: String,
    pub source_json: Zeroizing<String>,
    pub staging_dir: PathBuf,
    pub max_bytes: Option<u64>,
    pub resume_key: Option<String>,
    pub discard_partial: bool,
    pub cancel: CancellationToken,
    pub shutdown: CancellationToken,
    pub progress: Option<DownloadProgressCallback>,
}

/// Verified staged output returned upon successful download completion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletedMediaDownload {
    /// Strictly `<uuid>.verified`, never a full filesystem path.
    pub staged_filename: String,
    pub size: u64,
    /// Lowercase 64-character hex SHA-256 digest of the plaintext file.
    pub sha256: String,
    /// Advisory `Content-Type` reported by the homeserver, if valid.
    pub content_type: Option<String>,
}

/// Sanitized terminal failure projected across the sidecar wire contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaDownloadFailure {
    pub code: MediaDownloadErrorCode,
    pub message: String,
    pub retry_after_ms: Option<u64>,
    pub resumable: Option<bool>,
    pub bytes_received: Option<u64>,
    pub total_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DownloadFailureDetail {
    error: DownloadError,
    resumable_progress: Option<(u64, Option<u64>)>,
}

impl DownloadFailureDetail {
    fn non_resumable(error: DownloadError) -> Self {
        Self {
            error,
            resumable_progress: None,
        }
    }

    fn resumable(error: DownloadError, bytes_received: u64, total_bytes: Option<u64>) -> Self {
        Self {
            error,
            resumable_progress: Some((bytes_received, total_bytes)),
        }
    }
}

impl MediaDownloadFailure {
    fn from_detail(detail: DownloadFailureDetail) -> Self {
        let (resumable, bytes_received, total_bytes) = match detail.resumable_progress {
            Some((bytes, total)) => (Some(true), Some(bytes), total),
            None => (None, None, None),
        };
        let (code, message, retry_after_ms) = match detail.error {
            DownloadError::InvalidSource => (
                MediaDownloadErrorCode::InvalidSource,
                "Invalid media source.",
                None,
            ),
            DownloadError::NotFound => (
                MediaDownloadErrorCode::NotFound,
                "Media not found on server.",
                None,
            ),
            DownloadError::Forbidden => (
                MediaDownloadErrorCode::Forbidden,
                "Access to this media was denied.",
                None,
            ),
            DownloadError::SessionInvalidated => (
                MediaDownloadErrorCode::SessionInvalidated,
                "Session expired. Please sign in again.",
                None,
            ),
            DownloadError::RateLimited { retry_after_ms } => (
                MediaDownloadErrorCode::RateLimited,
                "Server rate-limited the download. Please retry.",
                retry_after_ms,
            ),
            DownloadError::TooLarge => (
                MediaDownloadErrorCode::TooLarge,
                "Media exceeds the maximum download size.",
                None,
            ),
            DownloadError::Stalled => (
                MediaDownloadErrorCode::Stalled,
                "Download timed out or stalled.",
                None,
            ),
            DownloadError::Network | DownloadError::ServerError => (
                MediaDownloadErrorCode::Network,
                "Network error while downloading media.",
                None,
            ),
            DownloadError::ShutdownInterrupted => (
                MediaDownloadErrorCode::Network,
                "Download interrupted during shutdown.",
                None,
            ),
            DownloadError::IntegrityMismatch => (
                MediaDownloadErrorCode::IntegrityMismatch,
                "Downloaded media failed integrity verification.",
                None,
            ),
            DownloadError::UnsupportedEncryption => (
                MediaDownloadErrorCode::UnsupportedEncryption,
                "Unsupported media encryption format.",
                None,
            ),
            DownloadError::DiskFull => (
                MediaDownloadErrorCode::DiskFull,
                "Not enough free disk space.",
                None,
            ),
            DownloadError::Cancelled => (
                MediaDownloadErrorCode::Cancelled,
                "Download cancelled.",
                None,
            ),
            DownloadError::Internal => (
                MediaDownloadErrorCode::Internal,
                "Internal download error.",
                None,
            ),
        };
        Self {
            code,
            message: message.to_owned(),
            retry_after_ms,
            resumable,
            bytes_received,
            total_bytes,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum DownloadError {
    InvalidSource,
    NotFound,
    Forbidden,
    SessionInvalidated,
    RateLimited { retry_after_ms: Option<u64> },
    TooLarge,
    Stalled,
    Network,
    ServerError,
    ShutdownInterrupted,
    IntegrityMismatch,
    UnsupportedEncryption,
    DiskFull,
    Cancelled,
    Internal,
}

fn is_recoverable_error(error: &DownloadError) -> bool {
    matches!(
        error,
        DownloadError::Network
            | DownloadError::ServerError
            | DownloadError::Stalled
            | DownloadError::RateLimited { .. }
            | DownloadError::DiskFull
            | DownloadError::ShutdownInterrupted
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CancelKind {
    None,
    Explicit,
    Shutdown,
}

#[derive(Clone)]
struct CancelSignals {
    merged: CancellationToken,
    user: CancellationToken,
    retired: CancellationToken,
    shutdown: CancellationToken,
}

impl CancelSignals {
    fn is_cancelled(&self) -> bool {
        self.merged.is_cancelled()
    }

    fn kind(&self) -> CancelKind {
        if self.user.is_cancelled() || self.retired.is_cancelled() {
            CancelKind::Explicit
        } else if self.shutdown.is_cancelled() {
            CancelKind::Shutdown
        } else {
            CancelKind::None
        }
    }
}

/// Returns `true` iff `value` is a canonical 64-character lowercase hexadecimal string.
pub fn is_canonical_resume_key(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn resumable_part_filename(resume_key: &str) -> String {
    format!("tungstn-res-{resume_key}.part")
}

fn resumable_meta_filename(resume_key: &str) -> String {
    format!("tungstn-res-{resume_key}.meta.json")
}

fn parse_resumable_part_filename(name: &str) -> Option<&str> {
    let key = name.strip_prefix("tungstn-res-")?.strip_suffix(".part")?;
    is_canonical_resume_key(key).then_some(key)
}

fn parse_resumable_meta_filename(name: &str) -> Option<&str> {
    let key = name
        .strip_prefix("tungstn-res-")?
        .strip_suffix(".meta.json")?;
    is_canonical_resume_key(key).then_some(key)
}

fn is_resumable_meta_temp_filename(name: &str) -> bool {
    let Some(rest) = name
        .strip_prefix("tungstn-res-")
        .and_then(|s| s.strip_suffix(".meta.tmp"))
    else {
        return false;
    };
    rest.get(..64).is_some_and(is_canonical_resume_key) && rest.as_bytes().get(64) == Some(&b'-')
}

/// Persisted metadata for a resumable partial download.
///
/// Security invariant: NEVER stores `source_json`, encryption keys, IVs, or MXC URLs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumablePartialMeta {
    version: u32,
    resume_key: String,
    client_id: String,
    source_hash: String,
    encrypted: bool,
    bytes_written: u64,
    total_bytes: Option<u64>,
    etag: Option<String>,
    last_modified: Option<String>,
    content_type: Option<String>,
    updated_at_ms: u64,
}

fn now_epoch_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(u64::MAX)
}

fn open_regular_nofollow_read(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "not a regular file",
        ));
    }
    Ok(file)
}

fn open_regular_nofollow_read_write(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "not a regular file",
        ));
    }
    Ok(file)
}

fn create_or_truncate_part_nofollow(path: &Path) -> io::Result<fs::File> {
    if let Ok(meta) = fs::symlink_metadata(path)
        && (meta.file_type().is_symlink() || !meta.file_type().is_file())
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "refusing to overwrite symlink or non-regular file",
        ));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(true);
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
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "not a regular file",
        ));
    }
    Ok(file)
}

fn is_symlink_or_non_file(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => meta.file_type().is_symlink() || !meta.file_type().is_file(),
        Err(_) => false,
    }
}

fn remove_regular_file_if_exists(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return false;
    }
    fs::remove_file(path).is_ok()
}

fn read_resumable_meta(meta_path: &Path) -> Option<ResumablePartialMeta> {
    let file = open_regular_nofollow_read(meta_path).ok()?;
    if file.metadata().ok()?.len() > MAX_META_JSON_BYTES {
        return None;
    }
    let mut limited = file.take(MAX_META_JSON_BYTES + 1);
    let mut bytes = Vec::new();
    limited.read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_META_JSON_BYTES {
        return None;
    }
    serde_json::from_slice::<ResumablePartialMeta>(&bytes).ok()
}

fn atomic_write_resumable_meta(
    staging_dir: &Path,
    meta_path: &Path,
    meta: &ResumablePartialMeta,
) -> io::Result<()> {
    if is_symlink_or_non_file(meta_path) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "refusing to overwrite symlink metadata file",
        ));
    }
    let encoded = serde_json::to_vec(meta)
        .map_err(|_| io::Error::other("failed to serialize partial metadata"))?;
    let mut temp = tempfile::Builder::new()
        .prefix(&format!("tungstn-res-{}-", meta.resume_key))
        .suffix(".meta.tmp")
        .tempfile_in(staging_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    temp.write_all(&encoded)?;
    temp.as_file().sync_all()?;
    temp.persist(meta_path).map_err(|err| err.error)?;
    #[cfg(unix)]
    {
        let _ = fs::File::open(staging_dir).and_then(|dir| dir.sync_all());
    }
    Ok(())
}

fn inspect_valid_resumable_pair(
    staging_dir: &Path,
    resume_key: &str,
    now_ms: u64,
) -> Option<ResumablePartialMeta> {
    if !is_canonical_resume_key(resume_key) {
        return None;
    }
    let part_path = staging_dir.join(resumable_part_filename(resume_key));
    let meta_path = staging_dir.join(resumable_meta_filename(resume_key));
    let part_meta = fs::symlink_metadata(&part_path).ok()?;
    if part_meta.file_type().is_symlink() || !part_meta.file_type().is_file() {
        return None;
    }
    let meta = read_resumable_meta(&meta_path)?;
    if meta.version != RESUME_META_VERSION
        || meta.resume_key != resume_key
        || meta.client_id.trim().is_empty()
        || meta.bytes_written == 0
        || part_meta.len() != meta.bytes_written
        || meta
            .total_bytes
            .is_some_and(|total| meta.bytes_written > total)
        || select_if_range_validator(meta.etag.as_deref(), meta.last_modified.as_deref()).is_none()
        || now_ms.saturating_sub(meta.updated_at_ms) > RESUME_PARTIAL_TTL_MS
    {
        return None;
    }
    Some(meta)
}

/// Acquire the global per-`resume_key` async mutex so discard/purge operations
/// never race with an in-flight download touching the same partial files.
pub async fn lock_resume_key(resume_key: &str) -> tokio::sync::OwnedMutexGuard<()> {
    MediaDownloadCoordinator::global()
        .resume_key_mutex(resume_key)
        .lock_owned()
        .await
}

/// List all valid, unexpired resumable partial downloads belonging to `client_id`.
///
/// Opportunistically removes strictly expired (`> 7 days` old) unlocked partial pairs
/// encountered in `staging_dir` without touching unexpired, locked, or symlinked files.
pub fn list_resumable_downloads(
    staging_dir: &Path,
    client_id: &str,
) -> crate::error::Result<Vec<ResumableMediaDownloadInfo>> {
    list_resumable_downloads_at(staging_dir, client_id, now_epoch_ms())
}

fn list_resumable_downloads_at(
    staging_dir: &Path,
    client_id: &str,
    now_ms: u64,
) -> crate::error::Result<Vec<ResumableMediaDownloadInfo>> {
    if client_id.trim().is_empty() {
        return Err(CoreError::InvalidInput("Client ID is required".to_owned()));
    }
    let root_meta = match fs::symlink_metadata(staging_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return Err(CoreError::Io(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Invalid download staging directory",
        )));
    }

    let mut results = Vec::new();
    for entry in fs::read_dir(staging_dir)?.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(resume_key) = parse_resumable_meta_filename(name_str) else {
            continue;
        };
        let Some(meta) = inspect_valid_resumable_pair(staging_dir, resume_key, now_ms) else {
            let _ = remove_if_expired_resumable_pair(staging_dir, resume_key, now_ms);
            continue;
        };
        if meta.client_id != client_id {
            continue;
        }
        results.push(ResumableMediaDownloadInfo {
            resume_key: meta.resume_key,
            bytes_received: meta.bytes_written,
            total_bytes: meta.total_bytes,
            updated_at_ms: meta.updated_at_ms,
        });
    }
    results.sort_by(|a, b| {
        Reverse(a.updated_at_ms)
            .cmp(&Reverse(b.updated_at_ms))
            .then_with(|| a.resume_key.cmp(&b.resume_key))
    });
    Ok(results)
}

/// Discard a single resumable partial download if and only if its metadata belongs to `client_id`.
pub fn discard_resumable_download(
    staging_dir: &Path,
    client_id: &str,
    resume_key: &str,
) -> crate::error::Result<bool> {
    if client_id.trim().is_empty() {
        return Err(CoreError::InvalidInput("Client ID is required".to_owned()));
    }
    if !is_canonical_resume_key(resume_key) {
        return Err(CoreError::InvalidInput("Invalid resume key".to_owned()));
    }
    let root_meta = match fs::symlink_metadata(staging_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return Err(CoreError::Io(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Invalid download staging directory",
        )));
    }

    let meta_path = staging_dir.join(resumable_meta_filename(resume_key));
    let Some(meta) = read_resumable_meta(&meta_path) else {
        return Ok(false);
    };
    if meta.client_id != client_id {
        return Ok(false);
    }

    let part_path = staging_dir.join(resumable_part_filename(resume_key));
    let removed_part = remove_regular_file_if_exists(&part_path);
    let removed_meta = remove_regular_file_if_exists(&meta_path);
    Ok(removed_part || removed_meta)
}

/// List all canonical `resume_key`s with metadata owned by `client_id` in `staging_dir`.
///
/// Includes expired or mismatched pairs as long as their `.meta.json` belongs to `client_id`
/// so account-scoped purge operations can acquire and hold every relevant per-key lock before
/// deleting files.
pub fn list_account_partial_resume_keys(
    staging_dir: &Path,
    client_id: &str,
) -> crate::error::Result<Vec<String>> {
    if client_id.trim().is_empty() {
        return Err(CoreError::InvalidInput("Client ID is required".to_owned()));
    }
    let root_meta = match fs::symlink_metadata(staging_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return Err(CoreError::Io(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Invalid download staging directory",
        )));
    }

    let mut keys = BTreeSet::new();
    for entry in fs::read_dir(staging_dir)?.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(resume_key) = parse_resumable_meta_filename(name_str) else {
            continue;
        };
        let meta_path = staging_dir.join(resumable_meta_filename(resume_key));
        let Some(meta) = read_resumable_meta(&meta_path) else {
            continue;
        };
        if meta.client_id == client_id {
            keys.insert(resume_key.to_owned());
        }
    }
    Ok(keys.into_iter().collect())
}

/// Purge all resumable partial downloads owned by `client_id`.
///
/// Returns the number of resumable download entries removed.
pub fn purge_account_download_partials(
    staging_dir: &Path,
    client_id: &str,
) -> crate::error::Result<u64> {
    if client_id.trim().is_empty() {
        return Err(CoreError::InvalidInput("Client ID is required".to_owned()));
    }
    let root_meta = match fs::symlink_metadata(staging_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return Err(CoreError::Io(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Invalid download staging directory",
        )));
    }

    let mut removed_count: u64 = 0;
    for entry in fs::read_dir(staging_dir)?.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(resume_key) = parse_resumable_meta_filename(name_str) else {
            continue;
        };
        let meta_path = staging_dir.join(resumable_meta_filename(resume_key));
        let Some(meta) = read_resumable_meta(&meta_path) else {
            continue;
        };
        if meta.client_id != client_id {
            continue;
        }
        let part_path = staging_dir.join(resumable_part_filename(resume_key));
        let removed_part = remove_regular_file_if_exists(&part_path);
        let removed_meta = remove_regular_file_if_exists(&meta_path);
        if removed_part || removed_meta {
            removed_count = removed_count.saturating_add(1);
        }
    }
    Ok(removed_count)
}

/// Sweep orphaned, corrupt, mismatched-length, or expired resumable partial files in `root`.
///
/// Retains valid unexpired `tungstn-res-<64-hex>.part` + `.meta.json` pairs (`<= 7 days` old,
/// regular non-symlink files, valid JSON, `part.len() == meta.bytes_written > 0`), and skips
/// all symlinks.
pub fn sweep_resumable_downloads_in(root: &Path) {
    sweep_resumable_downloads_in_at(root, now_epoch_ms());
}

/// Deterministic timestamp variant of [`sweep_resumable_downloads_in`] for startup sweep and tests.
pub fn sweep_resumable_downloads_in_at(root: &Path, now_ms: u64) {
    let Ok(root_meta) = fs::symlink_metadata(root) else {
        return;
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };

    let mut candidate_keys = BTreeSet::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if is_resumable_meta_temp_filename(name_str) {
            let _ = fs::remove_file(&path);
            continue;
        }
        if let Some(key) = parse_resumable_part_filename(name_str)
            .or_else(|| parse_resumable_meta_filename(name_str))
        {
            candidate_keys.insert(key.to_owned());
        }
    }

    for key in candidate_keys {
        if inspect_valid_resumable_pair(root, &key, now_ms).is_some() {
            continue;
        }
        remove_regular_file_if_exists(&root.join(resumable_part_filename(&key)));
        remove_regular_file_if_exists(&root.join(resumable_meta_filename(&key)));
    }
}

fn remove_if_expired_resumable_pair_with_coordinator(
    staging_dir: &Path,
    resume_key: &str,
    now_ms: u64,
    coordinator: &MediaDownloadCoordinator,
) -> bool {
    if !is_canonical_resume_key(resume_key) {
        return false;
    }
    let Ok(_guard) = coordinator.resume_key_mutex(resume_key).try_lock_owned() else {
        return false;
    };
    let meta_path = staging_dir.join(resumable_meta_filename(resume_key));
    let Ok(meta_file_meta) = fs::symlink_metadata(&meta_path) else {
        return false;
    };
    if meta_file_meta.file_type().is_symlink() || !meta_file_meta.file_type().is_file() {
        return false;
    }
    let Some(meta) = read_resumable_meta(&meta_path) else {
        return false;
    };
    if meta.version != RESUME_META_VERSION
        || meta.resume_key != resume_key
        || now_ms.saturating_sub(meta.updated_at_ms) <= RESUME_PARTIAL_TTL_MS
    {
        return false;
    }

    let part_path = staging_dir.join(resumable_part_filename(resume_key));
    let removed_part = remove_regular_file_if_exists(&part_path);
    let removed_meta = remove_regular_file_if_exists(&meta_path);
    removed_part || removed_meta
}

fn remove_if_expired_resumable_pair(staging_dir: &Path, resume_key: &str, now_ms: u64) -> bool {
    remove_if_expired_resumable_pair_with_coordinator(
        staging_dir,
        resume_key,
        now_ms,
        MediaDownloadCoordinator::global(),
    )
}

fn sweep_expired_resumable_downloads_in_at_with_coordinator(
    root: &Path,
    now_ms: u64,
    coordinator: &MediaDownloadCoordinator,
) -> u64 {
    let Ok(root_meta) = fs::symlink_metadata(root) else {
        return 0;
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return 0;
    };

    let mut removed_count: u64 = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(resume_key) = parse_resumable_meta_filename(name_str) else {
            continue;
        };
        if remove_if_expired_resumable_pair_with_coordinator(root, resume_key, now_ms, coordinator)
        {
            removed_count = removed_count.saturating_add(1);
        }
    }
    removed_count
}

/// Lock-aware runtime sweep that removes only strictly expired (`> 7 days` old)
/// resumable partial downloads in `root`.
///
/// Unlike [`sweep_resumable_downloads_in`], this is safe to invoke during normal runtime:
/// keys whose per-key mutex is held by an active download, discard, or purge are skipped
/// without blocking, and unexpired, corrupt, mismatched, temporary (`.meta.tmp`), or
/// symlinked files are never touched.
///
/// Returns the number of expired resumable entries removed.
pub fn sweep_expired_resumable_downloads_in(root: &Path) -> u64 {
    sweep_expired_resumable_downloads_in_at(root, now_epoch_ms())
}

/// Deterministic timestamp variant of [`sweep_expired_resumable_downloads_in`] for tests.
pub fn sweep_expired_resumable_downloads_in_at(root: &Path, now_ms: u64) -> u64 {
    sweep_expired_resumable_downloads_in_at_with_coordinator(
        root,
        now_ms,
        MediaDownloadCoordinator::global(),
    )
}

type DiskSpaceFn = Arc<dyn Fn(&Path) -> io::Result<u64> + Send + Sync>;

#[derive(Clone)]
struct DownloadConfig {
    free_disk_reserve_bytes: u64,
    unknown_length_limit_bytes: u64,
    disk_recheck_interval_bytes: u64,
    header_timeout: Duration,
    chunk_timeout: Duration,
    stall_window: Duration,
    min_throughput_bytes_per_sec: u64,
    disk_space_fn: DiskSpaceFn,
    #[cfg(test)]
    prefix_replay_delay: Duration,
}

impl Default for DownloadConfig {
    fn default() -> Self {
        Self {
            free_disk_reserve_bytes: FREE_DISK_RESERVE_BYTES,
            unknown_length_limit_bytes: MAX_UNKNOWN_LENGTH_DOWNLOAD_BYTES,
            disk_recheck_interval_bytes: DISK_SPACE_RECHECK_INTERVAL_BYTES,
            header_timeout: HEADER_TIMEOUT,
            chunk_timeout: CHUNK_TIMEOUT,
            stall_window: STALL_WINDOW,
            min_throughput_bytes_per_sec: MIN_THROUGHPUT_BYTES_PER_SEC,
            disk_space_fn: Arc::new(available_disk_space_bytes),
            #[cfg(test)]
            prefix_replay_delay: Duration::ZERO,
        }
    }
}

#[derive(Default)]
struct DiskReservationTracker {
    total_reserved: Mutex<u64>,
}

struct DiskReservationGuard {
    tracker: Arc<DiskReservationTracker>,
    remaining: u64,
}

impl DiskReservationGuard {
    fn consume(&mut self, written: u64) {
        let delta = written.min(self.remaining);
        if delta > 0 {
            self.remaining -= delta;
            let mut total = self.tracker.total_reserved.lock();
            *total = total.saturating_sub(delta);
        }
    }

    fn other_reserved_bytes(&self) -> u64 {
        let total = *self.tracker.total_reserved.lock();
        total.saturating_sub(self.remaining)
    }
}

impl Drop for DiskReservationGuard {
    fn drop(&mut self) {
        if self.remaining > 0 {
            let mut total = self.tracker.total_reserved.lock();
            *total = total.saturating_sub(self.remaining);
            self.remaining = 0;
        }
    }
}

impl DiskReservationTracker {
    fn check_preflight(
        &self,
        staging_dir: &Path,
        config: &DownloadConfig,
    ) -> Result<(), DownloadError> {
        let available = (config.disk_space_fn)(staging_dir).map_err(map_io_error)?;
        let other_reserved = *self.total_reserved.lock();
        if available
            < config
                .free_disk_reserve_bytes
                .saturating_add(other_reserved)
        {
            return Err(DownloadError::DiskFull);
        }
        Ok(())
    }

    fn reserve(
        self: &Arc<Self>,
        staging_dir: &Path,
        content_length: Option<u64>,
        config: &DownloadConfig,
    ) -> Result<DiskReservationGuard, DownloadError> {
        let available = (config.disk_space_fn)(staging_dir).map_err(map_io_error)?;
        let mut total = self.total_reserved.lock();
        let other_reserved = *total;
        let reserve_amount = content_length.unwrap_or(0);
        let required = reserve_amount
            .saturating_add(config.free_disk_reserve_bytes)
            .saturating_add(other_reserved);
        if available < required {
            return Err(DownloadError::DiskFull);
        }
        *total = other_reserved.saturating_add(reserve_amount);
        Ok(DiskReservationGuard {
            tracker: Arc::clone(self),
            remaining: reserve_amount,
        })
    }
}

struct MediaDownloadCoordinator {
    global_semaphore: Arc<Semaphore>,
    max_per_origin: usize,
    per_origin: Mutex<HashMap<String, Weak<Semaphore>>>,
    per_resume_key: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
    disk_reservations: Arc<DiskReservationTracker>,
    last_expired_sweep_ms: AtomicU64,
    config: DownloadConfig,
}

impl MediaDownloadCoordinator {
    fn new(config: DownloadConfig) -> Self {
        Self {
            global_semaphore: Arc::new(Semaphore::new(MAX_GLOBAL_ACTIVE_DOWNLOADS)),
            max_per_origin: MAX_ORIGIN_ACTIVE_DOWNLOADS,
            per_origin: Mutex::new(HashMap::new()),
            per_resume_key: Mutex::new(HashMap::new()),
            disk_reservations: Arc::new(DiskReservationTracker::default()),
            last_expired_sweep_ms: AtomicU64::new(0),
            config,
        }
    }

    fn try_claim_expired_sweep_slot(&self, now_ms: u64) -> bool {
        let mut prev = self.last_expired_sweep_ms.load(Ordering::Acquire);
        loop {
            if prev != 0 && now_ms.saturating_sub(prev) < RUNTIME_EXPIRED_SWEEP_INTERVAL_MS {
                return false;
            }
            let next = now_ms.max(1);
            match self.last_expired_sweep_ms.compare_exchange_weak(
                prev,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(observed) => prev = observed,
            }
        }
    }

    async fn maybe_sweep_expired_resumable_downloads_at(
        self: &Arc<Self>,
        staging_dir: &Path,
        now_ms: u64,
        cancel: &CancellationToken,
    ) -> Result<Option<u64>, DownloadError> {
        if cancel.is_cancelled() {
            return Err(DownloadError::Cancelled);
        }
        if !self.try_claim_expired_sweep_slot(now_ms) {
            return Ok(None);
        }
        let dir = staging_dir.to_path_buf();
        let coordinator = Arc::clone(self);
        let handle = tokio::task::spawn_blocking(move || {
            sweep_expired_resumable_downloads_in_at_with_coordinator(&dir, now_ms, &coordinator)
        });
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(DownloadError::Cancelled),
            res = handle => Ok(Some(res.unwrap_or(0))),
        }
    }

    fn global() -> &'static Arc<Self> {
        static GLOBAL: OnceLock<Arc<MediaDownloadCoordinator>> = OnceLock::new();
        GLOBAL.get_or_init(|| Arc::new(Self::new(DownloadConfig::default())))
    }

    fn origin_semaphore(&self, origin: &str) -> Arc<Semaphore> {
        let mut map = self.per_origin.lock();
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(origin).and_then(Weak::upgrade) {
            return existing;
        }
        let sem = Arc::new(Semaphore::new(self.max_per_origin));
        map.insert(origin.to_owned(), Arc::downgrade(&sem));
        sem
    }

    fn resume_key_mutex(&self, resume_key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self.per_resume_key.lock();
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(resume_key).and_then(Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        map.insert(resume_key.to_owned(), Arc::downgrade(&lock));
        lock
    }

    async fn acquire_resume_key_lock(
        &self,
        resume_key: &str,
        cancel: &CancellationToken,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, DownloadError> {
        let mutex = self.resume_key_mutex(resume_key);
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(DownloadError::Cancelled),
            guard = mutex.lock_owned() => Ok(guard),
        }
    }

    async fn acquire_permits(
        &self,
        origin_host: &str,
        cancel: &CancellationToken,
    ) -> Result<
        (
            tokio::sync::OwnedSemaphorePermit,
            tokio::sync::OwnedSemaphorePermit,
        ),
        DownloadError,
    > {
        // Always acquire per-origin before global to prevent head-of-line blocking
        // across origins and guarantee a strict lock order.
        let origin_sem = self.origin_semaphore(origin_host);
        let origin_permit = acquire_cancellable(origin_sem, cancel).await?;
        let global_permit = acquire_cancellable(Arc::clone(&self.global_semaphore), cancel).await?;
        Ok((origin_permit, global_permit))
    }
}

async fn acquire_cancellable(
    semaphore: Arc<Semaphore>,
    cancel: &CancellationToken,
) -> Result<tokio::sync::OwnedSemaphorePermit, DownloadError> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(DownloadError::Cancelled),
        permit = semaphore.acquire_owned() => permit.map_err(|_| DownloadError::Internal),
    }
}

struct CancelLinkGuard {
    task: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for CancelLinkGuard {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

fn link_cancellations(
    user: CancellationToken,
    retired: CancellationToken,
    shutdown: CancellationToken,
) -> (CancelSignals, CancelLinkGuard) {
    let merged = CancellationToken::new();
    if user.is_cancelled() || retired.is_cancelled() || shutdown.is_cancelled() {
        merged.cancel();
        return (
            CancelSignals {
                merged,
                user,
                retired,
                shutdown,
            },
            CancelLinkGuard { task: None },
        );
    }
    let signals = CancelSignals {
        merged: merged.clone(),
        user: user.clone(),
        retired: retired.clone(),
        shutdown: shutdown.clone(),
    };
    let task = tokio::spawn(async move {
        tokio::select! {
            () = user.cancelled() => merged.cancel(),
            () = retired.cancelled() => merged.cancel(),
            () = shutdown.cancelled() => merged.cancel(),
            () = merged.cancelled() => {}
        }
    });
    (signals, CancelLinkGuard { task: Some(task) })
}

#[derive(Clone)]
struct ProgressReporter {
    callback: Option<DownloadProgressCallback>,
    last: Arc<Mutex<Option<(MediaDownloadPhase, u64, Instant)>>>,
}

impl ProgressReporter {
    fn new(callback: Option<DownloadProgressCallback>) -> Self {
        Self {
            callback,
            last: Arc::new(Mutex::new(None)),
        }
    }

    fn report(&self, phase: MediaDownloadPhase, bytes_received: u64, total_bytes: Option<u64>) {
        let Some(callback) = &self.callback else {
            return;
        };
        let now = Instant::now();
        let should_emit = {
            let mut guard = self.last.lock();
            let boundary =
                bytes_received == 0 || total_bytes.is_some_and(|total| bytes_received >= total);
            let emit = match *guard {
                None => true,
                Some((last_phase, _, _)) if last_phase != phase => true,
                Some((_, last_bytes, last_time)) => {
                    let elapsed = now.duration_since(last_time);
                    let delta = bytes_received.saturating_sub(last_bytes);
                    boundary
                        || elapsed >= PROGRESS_FORCE_INTERVAL
                        || (elapsed >= PROGRESS_MIN_INTERVAL && delta >= PROGRESS_MIN_DELTA_BYTES)
                }
            };
            if emit {
                *guard = Some((phase, bytes_received, now));
            }
            emit
        };
        if should_emit {
            callback(phase, bytes_received, total_bytes);
        }
    }
}

pub(crate) struct ThroughputWindow {
    window: Duration,
    bucket_duration: Duration,
    min_window_bytes: u64,
    started_at: Option<Instant>,
    buckets: VecDeque<(Instant, u64)>,
    window_bytes: u64,
}

impl ThroughputWindow {
    pub(crate) fn new(window: Duration, min_bytes_per_sec: u64) -> Self {
        let bucket_duration = (window / 60).max(Duration::from_millis(10));
        let min_window_bytes =
            u64::try_from(u128::from(min_bytes_per_sec).saturating_mul(window.as_millis()) / 1000)
                .unwrap_or(u64::MAX);
        Self {
            window,
            bucket_duration,
            min_window_bytes,
            started_at: None,
            buckets: VecDeque::with_capacity(64),
            window_bytes: 0,
        }
    }

    pub(crate) fn record_within_floor(&mut self, bytes: u64, now: Instant) -> bool {
        if bytes == 0 {
            return true;
        }
        let started_at = match self.started_at {
            Some(ts) => ts,
            None => {
                self.started_at = Some(now);
                self.buckets.push_back((now, bytes));
                self.window_bytes = bytes;
                return true;
            }
        };
        if let Some(cutoff) = now.checked_sub(self.window) {
            while let Some(&(ts, count)) = self.buckets.front() {
                if ts < cutoff {
                    self.buckets.pop_front();
                    self.window_bytes = self.window_bytes.saturating_sub(count);
                } else {
                    break;
                }
            }
        }
        if let Some((last_ts, last_count)) = self.buckets.back_mut()
            && now.duration_since(*last_ts) < self.bucket_duration
        {
            *last_count = last_count.saturating_add(bytes);
        } else {
            self.buckets.push_back((now, bytes));
        }
        self.window_bytes = self.window_bytes.saturating_add(bytes);

        !(now.duration_since(started_at) >= self.window
            && self.window_bytes < self.min_window_bytes)
    }

    fn record(&mut self, bytes: u64, now: Instant) -> Result<(), DownloadError> {
        if self.record_within_floor(bytes, now) {
            Ok(())
        } else {
            Err(DownloadError::Stalled)
        }
    }
}

/// Parsed RFC 9110 `Content-Range` response header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ParsedContentRange {
    Range {
        start: u64,
        end: u64,
        total: Option<u64>,
    },
    Unsatisfied {
        total: u64,
    },
}

fn parse_strict_u64(raw: &str) -> Option<u64> {
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u64>().ok()
}

fn parse_content_range_str(raw: &str) -> Option<ParsedContentRange> {
    let (unit, rest) = raw.split_once(' ')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let rest = rest.trim();
    let (range_part, total_part) = rest.split_once('/')?;
    if range_part == "*" {
        let total = parse_strict_u64(total_part)?;
        return Some(ParsedContentRange::Unsatisfied { total });
    }
    let (start_str, end_str) = range_part.split_once('-')?;
    let start = parse_strict_u64(start_str)?;
    let end = parse_strict_u64(end_str)?;
    if end < start {
        return None;
    }
    let total = if total_part == "*" {
        None
    } else {
        let parsed = parse_strict_u64(total_part)?;
        if end >= parsed {
            return None;
        }
        Some(parsed)
    };
    Some(ParsedContentRange::Range { start, end, total })
}

pub(crate) fn parse_content_range_header(
    headers: &reqwest::header::HeaderMap,
) -> Result<Option<ParsedContentRange>, ()> {
    let mut iter = headers.get_all(reqwest::header::CONTENT_RANGE).iter();
    let Some(first) = iter.next() else {
        return Ok(None);
    };
    if iter.next().is_some() {
        return Err(());
    }
    let raw = first.to_str().map_err(|_| ())?.trim();
    parse_content_range_str(raw).map(Some).ok_or(())
}

pub(crate) fn parse_content_length_header(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let mut parsed: Option<u64> = None;
    for value in headers.get_all(reqwest::header::CONTENT_LENGTH) {
        let raw = value.to_str().ok()?.trim();
        let len = parse_strict_u64(raw)?;
        if let Some(prev) = parsed {
            if prev != len {
                return None;
            }
        } else {
            parsed = Some(len);
        }
    }
    parsed
}

pub(crate) fn has_valid_identity_content_encoding(headers: &reqwest::header::HeaderMap) -> bool {
    for value in headers.get_all(reqwest::header::CONTENT_ENCODING) {
        let Ok(raw) = value.to_str() else {
            return false;
        };
        if !raw.trim().eq_ignore_ascii_case("identity") {
            return false;
        }
    }
    true
}

pub(crate) fn extract_advisory_content_type(
    headers: &reqwest::header::HeaderMap,
) -> Option<String> {
    let raw = headers.get(reqwest::header::CONTENT_TYPE)?.to_str().ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_CONTENT_TYPE_LEN
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

pub(crate) fn extract_sanitized_header_value(
    headers: &reqwest::header::HeaderMap,
    name: reqwest::header::HeaderName,
) -> Option<String> {
    let raw = headers.get(name)?.to_str().ok()?;
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_HEADER_VALUE_LEN {
        return None;
    }
    Some(trimmed.to_owned())
}

pub(crate) fn sanitize_if_range_value(raw: &str) -> Option<reqwest::header::HeaderValue> {
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_HEADER_VALUE_LEN {
        return None;
    }
    reqwest::header::HeaderValue::from_str(trimmed).ok()
}

pub(crate) fn select_if_range_validator<'a>(
    etag: Option<&'a str>,
    last_modified: Option<&'a str>,
) -> Option<&'a str> {
    if let Some(tag) = etag
        && !tag.starts_with("W/")
        && !tag.starts_with("w/")
        && sanitize_if_range_value(tag).is_some()
    {
        return Some(tag);
    }
    if let Some(lm) = last_modified
        && sanitize_if_range_value(lm).is_some()
    {
        return Some(lm);
    }
    None
}

#[derive(Deserialize)]
struct EncryptedVersionProbe {
    v: Option<String>,
    hashes: Option<HashMap<String, serde::de::IgnoredAny>>,
}

#[derive(Deserialize)]
struct SourceShapeProbe {
    file: Option<EncryptedVersionProbe>,
    v: Option<String>,
    key: Option<serde::de::IgnoredAny>,
    iv: Option<serde::de::IgnoredAny>,
    hashes: Option<HashMap<String, serde::de::IgnoredAny>>,
}

struct ValidatedSource {
    mxc_uri: String,
    mxc_server: String,
    encrypted: Option<EncryptedFile>,
}

fn validate_source_json(source_json: &str) -> Result<ValidatedSource, DownloadError> {
    if source_json.len() > MAX_SOURCE_JSON_BYTES {
        return Err(DownloadError::InvalidSource);
    }

    // Accept bare JSON string form (e.g. Electron main's `JSON.stringify(mxcUrl)`).
    if source_json.trim_start().starts_with('"') {
        let uri: String =
            serde_json::from_str(source_json).map_err(|_| DownloadError::InvalidSource)?;
        let valid = crate::media::validated_mxc(&uri).ok_or(DownloadError::InvalidSource)?;
        let mxc_server = extract_mxc_server(valid).ok_or(DownloadError::InvalidSource)?;
        return Ok(ValidatedSource {
            mxc_uri: valid.to_owned(),
            mxc_server,
            encrypted: None,
        });
    }

    // Inspect object shape without retaining key material so malformed or unsupported
    // encrypted payloads never silently downgrade to `MediaSource::Plain`.
    let probe: SourceShapeProbe =
        serde_json::from_str(source_json).map_err(|_| DownloadError::InvalidSource)?;

    if let Some(file_probe) = probe.file {
        if file_probe
            .v
            .as_deref()
            .is_some_and(|version| version != "v2")
        {
            return Err(DownloadError::UnsupportedEncryption);
        }
        if file_probe
            .hashes
            .as_ref()
            .is_some_and(|hashes| !hashes.contains_key("sha256"))
        {
            return Err(DownloadError::UnsupportedEncryption);
        }
        let source: MediaSource =
            serde_json::from_str(source_json).map_err(|_| DownloadError::InvalidSource)?;
        let MediaSource::Encrypted(file) = source else {
            return Err(DownloadError::InvalidSource);
        };
        let valid =
            crate::media::validated_mxc(file.url.as_str()).ok_or(DownloadError::InvalidSource)?;
        let mxc_server = extract_mxc_server(valid).ok_or(DownloadError::InvalidSource)?;
        validate_encrypted_file(&file)?;
        return Ok(ValidatedSource {
            mxc_uri: valid.to_owned(),
            mxc_server,
            encrypted: Some(*file),
        });
    }

    if probe.v.is_some() || probe.key.is_some() || probe.iv.is_some() || probe.hashes.is_some() {
        if probe.v.as_deref().is_some_and(|version| version != "v2")
            || probe
                .hashes
                .as_ref()
                .is_some_and(|hashes| !hashes.contains_key("sha256"))
        {
            return Err(DownloadError::UnsupportedEncryption);
        }
        return Err(DownloadError::InvalidSource);
    }

    let source: MediaSource =
        serde_json::from_str(source_json).map_err(|_| DownloadError::InvalidSource)?;
    match source {
        MediaSource::Plain(uri) => {
            let valid =
                crate::media::validated_mxc(uri.as_str()).ok_or(DownloadError::InvalidSource)?;
            let mxc_server = extract_mxc_server(valid).ok_or(DownloadError::InvalidSource)?;
            Ok(ValidatedSource {
                mxc_uri: valid.to_owned(),
                mxc_server,
                encrypted: None,
            })
        }
        MediaSource::Encrypted(_) => Err(DownloadError::InvalidSource),
    }
}

pub(crate) fn extract_mxc_server(mxc_uri: &str) -> Option<String> {
    let rest = mxc_uri.strip_prefix("mxc://")?;
    let (server, _) = rest.split_once('/')?;
    (!server.is_empty()).then(|| server.to_ascii_lowercase())
}

fn validate_encrypted_file(file: &EncryptedFile) -> Result<(), DownloadError> {
    if !matches!(file.info, EncryptedFileInfo::V2(_)) {
        return Err(DownloadError::UnsupportedEncryption);
    }
    if !file
        .hashes
        .contains_key(&EncryptedFileHashAlgorithm::Sha256)
    {
        return Err(DownloadError::UnsupportedEncryption);
    }
    Ok(())
}

fn validate_staging_dir(staging_dir: &Path) -> Result<(), DownloadError> {
    if !staging_dir.is_absolute() {
        return Err(DownloadError::Internal);
    }
    let meta = fs::symlink_metadata(staging_dir).map_err(|_| DownloadError::Internal)?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Err(DownloadError::Internal);
    }
    Ok(())
}

fn verify_request_matches_homeserver(request_url: &Url, homeserver: &Url) -> bool {
    if request_url.origin() != homeserver.origin()
        || !request_url.username().is_empty()
        || request_url.password().is_some()
        || request_url.fragment().is_some()
    {
        return false;
    }
    let base_path = homeserver.path().trim_end_matches('/');
    if base_path.is_empty() {
        true
    } else {
        request_url
            .path()
            .strip_prefix(base_path)
            .is_some_and(|rest| rest.starts_with('/'))
    }
}

#[derive(Deserialize)]
pub(crate) struct MatrixErrorBody {
    pub(crate) errcode: Option<String>,
    pub(crate) retry_after_ms: Option<u64>,
}

pub(crate) fn parse_retry_after_header_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let raw = headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    raw.parse::<u64>()
        .ok()
        .map(|secs| secs.saturating_mul(1000))
}

fn validate_content_encoding(headers: &reqwest::header::HeaderMap) -> Result<(), DownloadError> {
    if has_valid_identity_content_encoding(headers) {
        Ok(())
    } else {
        Err(DownloadError::Network)
    }
}

#[cfg(unix)]
fn available_disk_space_bytes(path: &Path) -> io::Result<u64> {
    let stat = rustix::fs::statvfs(path)?;
    let block_size = if stat.f_frsize != 0 {
        stat.f_frsize
    } else {
        stat.f_bsize
    };
    Ok(stat.f_bavail.saturating_mul(block_size))
}

#[cfg(windows)]
fn available_disk_space_bytes(path: &Path) -> io::Result<u64> {
    disk_space_windows::available_disk_space_bytes(path)
}

fn is_disk_full_io_error(error: &io::Error) -> bool {
    if error.kind() == io::ErrorKind::StorageFull {
        return true;
    }
    #[cfg(unix)]
    if let Some(code) = error.raw_os_error()
        && (code == rustix::io::Errno::NOSPC.raw_os_error()
            || code == rustix::io::Errno::DQUOT.raw_os_error())
    {
        return true;
    }
    #[cfg(windows)]
    if let Some(code) = error.raw_os_error()
        && (code == windows_sys::Win32::Foundation::ERROR_DISK_FULL as i32
            || code == windows_sys::Win32::Foundation::ERROR_HANDLE_DISK_FULL as i32)
    {
        return true;
    }
    false
}

fn map_io_error(error: io::Error) -> DownloadError {
    if is_disk_full_io_error(&error) {
        DownloadError::DiskFull
    } else {
        DownloadError::Internal
    }
}

fn format_sha256_hex(digest: &[u8]) -> String {
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Single-pass V2 Matrix attachment stream decryptor matching
/// `matrix-sdk-crypto/src/file_encryption/attachments.rs` verbatim, with
/// 1×-peak-disk plaintext prefix replay for resumable downloads.
struct V2StreamDecryptor {
    expected_hash: [u8; 32],
    ciphertext_sha: Sha256,
    aes: Aes256Ctr,
}

impl V2StreamDecryptor {
    fn new(file: &EncryptedFile) -> Result<Self, DownloadError> {
        let EncryptedFileInfo::V2(info) = &file.info else {
            return Err(DownloadError::UnsupportedEncryption);
        };
        let Some(EncryptedFileHash::Sha256(hash)) =
            file.hashes.get(&EncryptedFileHashAlgorithm::Sha256)
        else {
            return Err(DownloadError::UnsupportedEncryption);
        };
        let expected_hash = hash.clone().into_inner();
        let key = info.k.as_inner();
        let iv = info.iv.as_inner();
        let aes = Aes256Ctr::new(key.into(), iv.into());
        Ok(Self {
            expected_hash,
            ciphertext_sha: Sha256::new(),
            aes,
        })
    }

    /// Replay decrypted `plaintext[0..N]` in-place (`P XOR K == C`) to recover exact
    /// ciphertext bytes for `ciphertext_sha` and advance the CTR stream to exact byte offset `N`.
    fn replay_plaintext_prefix(&mut self, buf: &mut [u8]) {
        self.aes.apply_keystream(buf);
        self.ciphertext_sha.update(&*buf);
    }

    /// Hash incoming ciphertext bytes and decrypt them in-place to plaintext.
    fn decrypt_ciphertext_in_place(&mut self, buf: &mut [u8]) {
        self.ciphertext_sha.update(&*buf);
        self.aes.apply_keystream(buf);
    }

    fn verify(self) -> Result<(), DownloadError> {
        let actual = self.ciphertext_sha.finalize();
        if actual.as_slice() == self.expected_hash.as_slice() {
            Ok(())
        } else {
            Err(DownloadError::IntegrityMismatch)
        }
    }
}

#[derive(Clone)]
struct ResumablePlan {
    resume_key: String,
    client_id: String,
    source_hash: String,
    encrypted: bool,
    part_path: PathBuf,
    meta_path: PathBuf,
}

impl ResumablePlan {
    fn cleanup_files(&self) {
        remove_regular_file_if_exists(&self.part_path);
        remove_regular_file_if_exists(&self.meta_path);
    }
}

#[derive(Clone)]
struct ExistingPartial {
    offset: u64,
    total_bytes: Option<u64>,
    validator: String,
    etag: Option<String>,
    last_modified: Option<String>,
    content_type: Option<String>,
}

#[derive(Clone)]
struct ResumableMetaSnapshot {
    plan: ResumablePlan,
    total_bytes: Option<u64>,
    etag: Option<String>,
    last_modified: Option<String>,
    content_type: Option<String>,
}

impl ResumableMetaSnapshot {
    fn has_validator(&self) -> bool {
        select_if_range_validator(self.etag.as_deref(), self.last_modified.as_deref()).is_some()
    }

    fn persist_metadata(&self, staging_dir: &Path, bytes_written: u64) -> io::Result<()> {
        let meta = ResumablePartialMeta {
            version: RESUME_META_VERSION,
            resume_key: self.plan.resume_key.clone(),
            client_id: self.plan.client_id.clone(),
            source_hash: self.plan.source_hash.clone(),
            encrypted: self.plan.encrypted,
            bytes_written,
            total_bytes: self.total_bytes,
            etag: self.etag.clone(),
            last_modified: self.last_modified.clone(),
            content_type: self.content_type.clone(),
            updated_at_ms: now_epoch_ms(),
        };
        atomic_write_resumable_meta(staging_dir, &self.plan.meta_path, &meta)
    }
}

enum SinkFile {
    Ephemeral(NamedTempFile),
    Resumable {
        file: fs::File,
        meta: Box<ResumableMetaSnapshot>,
    },
}

impl Write for SinkFile {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Self::Ephemeral(temp) => temp.write(buf),
            Self::Resumable { file, .. } => file.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Ephemeral(temp) => temp.flush(),
            Self::Resumable { file, .. } => file.flush(),
        }
    }
}

struct BlockingWriterArgs {
    download_id: Uuid,
    staging_dir: PathBuf,
    rx: mpsc::Receiver<Result<Bytes, DownloadError>>,
    ready_tx: oneshot::Sender<()>,
    signals: CancelSignals,
    network_error: Arc<Mutex<Option<DownloadError>>>,
    encrypted: Option<EncryptedFile>,
    reservation: DiskReservationGuard,
    config: DownloadConfig,
    content_type: Option<String>,
    resumable: Option<ResumableMetaSnapshot>,
    resume_offset: u64,
}

struct PlaintextSink {
    writer: BufWriter<SinkFile>,
    hasher: Sha256,
    written_bytes: u64,
    bytes_since_disk_check: u64,
    reservation: DiskReservationGuard,
    staging_dir: PathBuf,
    config: DownloadConfig,
}

impl PlaintextSink {
    fn open_fresh(
        download_id: Uuid,
        staging_dir: PathBuf,
        reservation: DiskReservationGuard,
        config: DownloadConfig,
        resumable: Option<ResumableMetaSnapshot>,
    ) -> Result<Self, DownloadError> {
        let sink_file = match resumable {
            Some(meta) => {
                // Remove any stale metadata before truncating the partial file so an abrupt
                // crash never leaves a stale `.meta.json` claiming a longer `bytes_written`.
                remove_regular_file_if_exists(&meta.plan.meta_path);
                let file =
                    create_or_truncate_part_nofollow(&meta.plan.part_path).map_err(map_io_error)?;
                SinkFile::Resumable {
                    file,
                    meta: Box::new(meta),
                }
            }
            None => {
                let temp_file = tempfile::Builder::new()
                    .prefix(&format!("tungstn-dl-{download_id}-"))
                    .suffix(".part")
                    .tempfile_in(&staging_dir)
                    .map_err(map_io_error)?;
                SinkFile::Ephemeral(temp_file)
            }
        };
        Ok(Self {
            writer: BufWriter::with_capacity(STREAM_CHUNK_BYTES, sink_file),
            hasher: Sha256::new(),
            written_bytes: 0,
            bytes_since_disk_check: 0,
            reservation,
            staging_dir,
            config,
        })
    }

    fn open_resumed(
        staging_dir: PathBuf,
        reservation: DiskReservationGuard,
        config: DownloadConfig,
        meta: ResumableMetaSnapshot,
        resume_offset: u64,
        decryptor: &mut Option<V2StreamDecryptor>,
        signals: &CancelSignals,
    ) -> Result<Self, DownloadError> {
        let mut file =
            open_regular_nofollow_read_write(&meta.plan.part_path).map_err(map_io_error)?;
        let actual_len = file.metadata().map_err(map_io_error)?.len();
        if actual_len != resume_offset {
            return Err(DownloadError::Internal);
        }
        let mut hasher = Sha256::new();
        replay_file_prefix(
            &mut file,
            resume_offset,
            &mut hasher,
            decryptor.as_mut(),
            signals,
        )?;
        #[cfg(test)]
        if !config.prefix_replay_delay.is_zero() {
            let deadline = std::time::Instant::now() + config.prefix_replay_delay;
            while std::time::Instant::now() < deadline {
                if signals.is_cancelled() {
                    return Err(match signals.kind() {
                        CancelKind::Shutdown => DownloadError::ShutdownInterrupted,
                        _ => DownloadError::Cancelled,
                    });
                }
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                std::thread::sleep(remaining.min(Duration::from_millis(10)));
            }
        }
        file.seek(SeekFrom::Start(resume_offset))
            .map_err(map_io_error)?;

        Ok(Self {
            writer: BufWriter::with_capacity(
                STREAM_CHUNK_BYTES,
                SinkFile::Resumable {
                    file,
                    meta: Box::new(meta),
                },
            ),
            hasher,
            written_bytes: resume_offset,
            bytes_since_disk_check: 0,
            reservation,
            staging_dir,
            config,
        })
    }

    fn maybe_recheck_disk_space(&mut self) -> Result<(), DownloadError> {
        if self.bytes_since_disk_check < self.config.disk_recheck_interval_bytes {
            return Ok(());
        }
        self.bytes_since_disk_check = 0;
        let available = (self.config.disk_space_fn)(&self.staging_dir).map_err(map_io_error)?;
        let other_reserved = self.reservation.other_reserved_bytes();
        if available
            < self
                .config
                .free_disk_reserve_bytes
                .saturating_add(other_reserved)
        {
            return Err(DownloadError::DiskFull);
        }
        Ok(())
    }

    fn write_chunk(&mut self, bytes: &[u8]) -> Result<(), DownloadError> {
        if bytes.is_empty() {
            return Ok(());
        }
        self.hasher.update(bytes);
        self.writer.write_all(bytes).map_err(map_io_error)?;
        let len = bytes.len() as u64;
        self.written_bytes = self
            .written_bytes
            .checked_add(len)
            .ok_or(DownloadError::TooLarge)?;
        self.bytes_since_disk_check = self.bytes_since_disk_check.saturating_add(len);
        self.reservation.consume(len);
        self.maybe_recheck_disk_space()
    }

    fn finalize(
        mut self,
        download_id: Uuid,
        signals: &CancelSignals,
        content_type: Option<String>,
    ) -> Result<CompletedMediaDownload, DownloadFailureDetail> {
        if signals.kind() == CancelKind::Explicit {
            self.discard_on_error();
            return Err(DownloadFailureDetail::non_resumable(
                DownloadError::Cancelled,
            ));
        }
        if let Err(err) = self.writer.flush().map_err(map_io_error) {
            return Err(self.handle_writer_failure(err, signals));
        }
        let sink_file = match self.writer.into_inner() {
            Ok(inner) => inner,
            Err(error) => {
                let err = map_io_error(error.into_error());
                return Err(DownloadFailureDetail::non_resumable(err));
            }
        };

        let staged_filename = format!("{download_id}.verified");
        let verified_path = self.staging_dir.join(&staged_filename);
        let sha256 = format_sha256_hex(&self.hasher.finalize());

        match sink_file {
            SinkFile::Ephemeral(temp_file) => {
                if let Err(err) = temp_file.as_file().sync_all().map_err(map_io_error) {
                    return Err(DownloadFailureDetail::non_resumable(err));
                }
                if signals.is_cancelled() {
                    return Err(DownloadFailureDetail::non_resumable(
                        DownloadError::Cancelled,
                    ));
                }
                temp_file.persist(&verified_path).map_err(|error| {
                    DownloadFailureDetail::non_resumable(map_io_error(error.error))
                })?;
            }
            SinkFile::Resumable { file, meta } => {
                if let Err(err) = file.sync_all().map_err(map_io_error) {
                    drop(file);
                    return Err(finalize_resumable_failure(
                        err,
                        &self.staging_dir,
                        &meta,
                        signals,
                    ));
                }
                if signals.kind() == CancelKind::Explicit {
                    drop(file);
                    meta.plan.cleanup_files();
                    return Err(DownloadFailureDetail::non_resumable(
                        DownloadError::Cancelled,
                    ));
                }
                // Drop open handle before atomic rename (required on Windows).
                drop(file);
                if let Err(err) =
                    fs::rename(&meta.plan.part_path, &verified_path).map_err(map_io_error)
                {
                    meta.plan.cleanup_files();
                    return Err(DownloadFailureDetail::non_resumable(err));
                }
                #[cfg(unix)]
                {
                    let _ = fs::File::open(&self.staging_dir).and_then(|dir| dir.sync_all());
                }
                remove_regular_file_if_exists(&meta.plan.meta_path);
            }
        }

        Ok(CompletedMediaDownload {
            staged_filename,
            size: self.written_bytes,
            sha256,
            content_type,
        })
    }

    fn discard_on_error(self) {
        if let Ok(SinkFile::Resumable { file, meta }) = self.writer.into_inner() {
            drop(file);
            meta.plan.cleanup_files();
        }
    }

    fn handle_writer_failure(
        mut self,
        error: DownloadError,
        signals: &CancelSignals,
    ) -> DownloadFailureDetail {
        let cancel_kind = signals.kind();
        let effective_error = match cancel_kind {
            CancelKind::Explicit => DownloadError::Cancelled,
            CancelKind::Shutdown
                if matches!(
                    error,
                    DownloadError::Cancelled | DownloadError::ShutdownInterrupted
                ) =>
            {
                DownloadError::ShutdownInterrupted
            }
            _ => error,
        };

        let _ = self.writer.flush();
        let sink_file = match self.writer.into_inner() {
            Ok(inner) => inner,
            Err(into_err) => into_err.into_parts().1.into_parts().0,
        };

        match sink_file {
            SinkFile::Ephemeral(temp_file) => {
                drop(temp_file);
                let final_err = if effective_error == DownloadError::ShutdownInterrupted {
                    DownloadError::Cancelled
                } else {
                    effective_error
                };
                DownloadFailureDetail::non_resumable(final_err)
            }
            SinkFile::Resumable { file, meta } => {
                let _ = file.sync_all();
                let actual_len = file.metadata().map(|m| m.len()).unwrap_or(0);
                drop(file);

                let retain = cancel_kind != CancelKind::Explicit
                    && is_recoverable_error(&effective_error)
                    && actual_len > 0
                    && meta.has_validator()
                    && meta.total_bytes.is_none_or(|total| actual_len <= total);

                if retain && meta.persist_metadata(&self.staging_dir, actual_len).is_ok() {
                    return DownloadFailureDetail::resumable(
                        effective_error,
                        actual_len,
                        meta.total_bytes,
                    );
                }

                meta.plan.cleanup_files();
                let final_err = if effective_error == DownloadError::ShutdownInterrupted {
                    DownloadError::Cancelled
                } else {
                    effective_error
                };
                DownloadFailureDetail::non_resumable(final_err)
            }
        }
    }
}

fn finalize_resumable_failure(
    error: DownloadError,
    staging_dir: &Path,
    meta: &ResumableMetaSnapshot,
    signals: &CancelSignals,
) -> DownloadFailureDetail {
    let cancel_kind = signals.kind();
    if cancel_kind == CancelKind::Explicit || !is_recoverable_error(&error) {
        meta.plan.cleanup_files();
        return DownloadFailureDetail::non_resumable(if cancel_kind == CancelKind::Explicit {
            DownloadError::Cancelled
        } else {
            error
        });
    }
    let actual_len = fs::symlink_metadata(&meta.plan.part_path)
        .ok()
        .filter(|m| !m.file_type().is_symlink() && m.file_type().is_file())
        .map_or(0, |m| m.len());
    if actual_len > 0
        && meta.has_validator()
        && meta.total_bytes.is_none_or(|total| actual_len <= total)
        && meta.persist_metadata(staging_dir, actual_len).is_ok()
    {
        return DownloadFailureDetail::resumable(error, actual_len, meta.total_bytes);
    }
    meta.plan.cleanup_files();
    DownloadFailureDetail::non_resumable(if error == DownloadError::ShutdownInterrupted {
        DownloadError::Cancelled
    } else {
        error
    })
}

fn replay_file_prefix(
    file: &mut fs::File,
    expected_len: u64,
    plaintext_sha: &mut Sha256,
    mut decryptor: Option<&mut V2StreamDecryptor>,
    signals: &CancelSignals,
) -> Result<(), DownloadError> {
    file.seek(SeekFrom::Start(0)).map_err(map_io_error)?;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut replayed: u64 = 0;
    let res = loop {
        if signals.is_cancelled() {
            break Err(match signals.kind() {
                CancelKind::Shutdown => DownloadError::ShutdownInterrupted,
                _ => DownloadError::Cancelled,
            });
        }
        let read = match file.read(&mut buf) {
            Ok(0) => break Ok(()),
            Ok(n) => n,
            Err(err) => break Err(map_io_error(err)),
        };
        let slice = &mut buf[..read];
        plaintext_sha.update(&*slice);
        if let Some(ref mut dec) = decryptor {
            dec.replay_plaintext_prefix(slice);
        }
        replayed = replayed.saturating_add(read as u64);
        if replayed > expected_len {
            break Err(DownloadError::Internal);
        }
    };
    buf.zeroize();
    res?;
    if replayed != expected_len {
        return Err(DownloadError::Internal);
    }
    Ok(())
}

fn run_blocking_writer(
    args: BlockingWriterArgs,
) -> Result<CompletedMediaDownload, DownloadFailureDetail> {
    let BlockingWriterArgs {
        download_id,
        staging_dir,
        mut rx,
        ready_tx,
        signals,
        network_error,
        encrypted,
        reservation,
        config,
        content_type,
        resumable,
        resume_offset,
    } = args;

    let mut decryptor = match encrypted {
        Some(ref file) => match V2StreamDecryptor::new(file) {
            Ok(dec) => Some(dec),
            Err(err) => {
                if let Some(meta) = resumable {
                    meta.plan.cleanup_files();
                }
                return Err(DownloadFailureDetail::non_resumable(err));
            }
        },
        None => None,
    };

    let mut sink = if resume_offset > 0 {
        let Some(meta) = resumable else {
            return Err(DownloadFailureDetail::non_resumable(
                DownloadError::Internal,
            ));
        };
        match PlaintextSink::open_resumed(
            staging_dir.clone(),
            reservation,
            config,
            meta.clone(),
            resume_offset,
            &mut decryptor,
            &signals,
        ) {
            Ok(sink) => sink,
            Err(err) => {
                return Err(finalize_resumable_failure(
                    err,
                    &staging_dir,
                    &meta,
                    &signals,
                ));
            }
        }
    } else {
        match PlaintextSink::open_fresh(download_id, staging_dir, reservation, config, resumable) {
            Ok(sink) => sink,
            Err(err) => return Err(DownloadFailureDetail::non_resumable(err)),
        }
    };

    // Signal the async network pump only after prefix replay / file setup has succeeded so
    // `ThroughputWindow` never ticks while replaying a large resumed partial.
    let _ = ready_tx.send(());

    let mut scratch = Vec::new();
    let stream_res: Result<(), DownloadError> = loop {
        if signals.is_cancelled() {
            break Err(match signals.kind() {
                CancelKind::Shutdown => DownloadError::ShutdownInterrupted,
                _ => DownloadError::Cancelled,
            });
        }
        match rx.blocking_recv() {
            Some(Ok(chunk)) => {
                if chunk.is_empty() {
                    continue;
                }
                let write_res = match decryptor.as_mut() {
                    None => sink.write_chunk(&chunk),
                    Some(dec) => {
                        scratch.clear();
                        scratch.extend_from_slice(&chunk);
                        dec.decrypt_ciphertext_in_place(&mut scratch);
                        let res = sink.write_chunk(&scratch);
                        scratch.zeroize();
                        res
                    }
                };
                if let Err(err) = write_res {
                    break Err(err);
                }
            }
            Some(Err(err)) => break Err(err),
            None => {
                if let Some(err) = network_error.lock().take() {
                    break Err(err);
                }
                if signals.is_cancelled() {
                    break Err(match signals.kind() {
                        CancelKind::Shutdown => DownloadError::ShutdownInterrupted,
                        _ => DownloadError::Cancelled,
                    });
                }
                break Ok(());
            }
        }
    };
    scratch.zeroize();

    if let Err(err) = stream_res {
        return Err(sink.handle_writer_failure(err, &signals));
    }

    if let Some(dec) = decryptor
        && let Err(err) = dec.verify()
    {
        return Err(sink.handle_writer_failure(err, &signals));
    }

    sink.finalize(download_id, &signals, content_type)
}

fn finalize_complete_partial_on_disk(
    download_id: Uuid,
    staging_dir: PathBuf,
    meta: ResumableMetaSnapshot,
    expected_len: u64,
    encrypted: Option<EncryptedFile>,
    signals: CancelSignals,
) -> Result<CompletedMediaDownload, DownloadFailureDetail> {
    let mut decryptor = match encrypted {
        Some(ref file) => match V2StreamDecryptor::new(file) {
            Ok(dec) => Some(dec),
            Err(err) => {
                meta.plan.cleanup_files();
                return Err(DownloadFailureDetail::non_resumable(err));
            }
        },
        None => None,
    };

    let mut file = match open_regular_nofollow_read(&meta.plan.part_path).map_err(map_io_error) {
        Ok(file) => file,
        Err(err) => {
            meta.plan.cleanup_files();
            return Err(DownloadFailureDetail::non_resumable(err));
        }
    };
    let actual_len = match file.metadata().map_err(map_io_error) {
        Ok(m) => m.len(),
        Err(err) => {
            drop(file);
            meta.plan.cleanup_files();
            return Err(DownloadFailureDetail::non_resumable(err));
        }
    };
    if actual_len != expected_len {
        drop(file);
        meta.plan.cleanup_files();
        return Err(DownloadFailureDetail::non_resumable(
            DownloadError::IntegrityMismatch,
        ));
    }

    let mut plaintext_sha = Sha256::new();
    if let Err(err) = replay_file_prefix(
        &mut file,
        expected_len,
        &mut plaintext_sha,
        decryptor.as_mut(),
        &signals,
    ) {
        drop(file);
        return Err(finalize_resumable_failure(
            err,
            &staging_dir,
            &meta,
            &signals,
        ));
    }

    if let Some(dec) = decryptor
        && let Err(err) = dec.verify()
    {
        drop(file);
        meta.plan.cleanup_files();
        return Err(DownloadFailureDetail::non_resumable(err));
    }

    if let Err(err) = file.sync_all().map_err(map_io_error) {
        drop(file);
        return Err(finalize_resumable_failure(
            err,
            &staging_dir,
            &meta,
            &signals,
        ));
    }
    drop(file);

    if signals.kind() == CancelKind::Explicit {
        meta.plan.cleanup_files();
        return Err(DownloadFailureDetail::non_resumable(
            DownloadError::Cancelled,
        ));
    }

    let staged_filename = format!("{download_id}.verified");
    let verified_path = staging_dir.join(&staged_filename);
    if let Err(err) = fs::rename(&meta.plan.part_path, &verified_path).map_err(map_io_error) {
        meta.plan.cleanup_files();
        return Err(DownloadFailureDetail::non_resumable(err));
    }
    #[cfg(unix)]
    {
        let _ = fs::File::open(&staging_dir).and_then(|dir| dir.sync_all());
    }
    remove_regular_file_if_exists(&meta.plan.meta_path);

    Ok(CompletedMediaDownload {
        staged_filename,
        size: expected_len,
        sha256: format_sha256_hex(&plaintext_sha.finalize()),
        content_type: meta.content_type,
    })
}

struct PumpResponseArgs<'a> {
    response: reqwest::Response,
    tx: mpsc::Sender<Result<Bytes, DownloadError>>,
    writer_ready_rx: oneshot::Receiver<()>,
    signals: CancelSignals,
    network_error: Arc<Mutex<Option<DownloadError>>>,
    start_offset: u64,
    expected_from_response: Option<u64>,
    reported_total_bytes: Option<u64>,
    effective_limit: Option<u64>,
    config: &'a DownloadConfig,
    reporter: &'a ProgressReporter,
}

async fn pump_response_to_channel(args: PumpResponseArgs<'_>) -> Result<(), DownloadError> {
    let PumpResponseArgs {
        mut response,
        tx,
        writer_ready_rx,
        signals,
        network_error,
        start_offset,
        expected_from_response,
        reported_total_bytes,
        effective_limit,
        config,
        reporter,
    } = args;

    if start_offset > 0 {
        reporter.report(
            MediaDownloadPhase::Verifying,
            start_offset,
            reported_total_bytes,
        );
    }

    let writer_ready = tokio::select! {
        biased;
        () = signals.merged.cancelled() => {
            let err = match signals.kind() {
                CancelKind::Shutdown => DownloadError::ShutdownInterrupted,
                _ => DownloadError::Cancelled,
            };
            let mut slot = network_error.lock();
            if slot.is_none() {
                *slot = Some(err.clone());
            }
            drop(tx);
            return Err(err);
        }
        res = writer_ready_rx => res,
    };
    if writer_ready.is_err() {
        // Blocking writer exited before signalling readiness (e.g. `open_resumed` failed);
        // return `Ok(())` so the caller surfaces the writer's error without deadlocking.
        drop(tx);
        return Ok(());
    }

    let mut bytes_from_response: u64 = 0;
    let mut throughput =
        ThroughputWindow::new(config.stall_window, config.min_throughput_bytes_per_sec);
    reporter.report(
        MediaDownloadPhase::Downloading,
        start_offset,
        reported_total_bytes,
    );

    let result: Result<(), DownloadError> = loop {
        let next = tokio::select! {
            biased;
            () = signals.merged.cancelled() => {
                break Err(match signals.kind() {
                    CancelKind::Shutdown => DownloadError::ShutdownInterrupted,
                    _ => DownloadError::Cancelled,
                });
            }
            chunk = tokio::time::timeout(config.chunk_timeout, response.chunk()) => chunk,
        };

        let chunk = match next {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => {
                if let Some(expected) = expected_from_response
                    && bytes_from_response != expected
                {
                    break Err(DownloadError::Network);
                }
                reporter.report(
                    MediaDownloadPhase::Verifying,
                    start_offset.saturating_add(bytes_from_response),
                    reported_total_bytes,
                );
                break Ok(());
            }
            Ok(Err(error)) => {
                if error.is_timeout() {
                    break Err(DownloadError::Stalled);
                }
                break Err(DownloadError::Network);
            }
            Err(_) => break Err(DownloadError::Stalled),
        };

        if chunk.is_empty() {
            continue;
        }

        let Some(next_from_response) = bytes_from_response.checked_add(chunk.len() as u64) else {
            break Err(DownloadError::TooLarge);
        };
        if let Some(expected) = expected_from_response
            && next_from_response > expected
        {
            break Err(DownloadError::Network);
        }
        let Some(next_total) = start_offset.checked_add(next_from_response) else {
            break Err(DownloadError::TooLarge);
        };
        if effective_limit.is_some_and(|limit| next_total > limit) {
            break Err(DownloadError::TooLarge);
        }
        if let Err(err) = throughput.record(chunk.len() as u64, Instant::now()) {
            break Err(err);
        }

        let mut remaining = chunk;
        while !remaining.is_empty() {
            let piece_len = remaining.len().min(STREAM_CHUNK_BYTES);
            let piece = remaining.split_to(piece_len);
            let send_outcome = tokio::select! {
                biased;
                () = signals.merged.cancelled() => Err(match signals.kind() {
                    CancelKind::Shutdown => DownloadError::ShutdownInterrupted,
                    _ => DownloadError::Cancelled,
                }),
                res = tx.send(Ok(piece)) => match res {
                    Ok(()) => Ok(()),
                    // Receiver was dropped by the writer (e.g. DiskFull); exit cleanly
                    // so the writer's error is surfaced after joining.
                    Err(_) => return Ok(()),
                },
            };
            if let Err(err) = send_outcome {
                let mut slot = network_error.lock();
                if slot.is_none() {
                    *slot = Some(err.clone());
                }
                return Err(err);
            }
        }

        bytes_from_response = next_from_response;
        reporter.report(
            MediaDownloadPhase::Downloading,
            next_total,
            reported_total_bytes,
        );
    };

    if let Err(ref err) = result {
        let mut slot = network_error.lock();
        if slot.is_none() {
            *slot = Some(err.clone());
        }
    }
    drop(tx);
    result
}

pub(crate) enum BuildMediaRequestError {
    InvalidSource,
    SessionInvalidated,
    Network,
    Stalled,
    Cancelled,
}

impl From<BuildMediaRequestError> for DownloadError {
    fn from(error: BuildMediaRequestError) -> Self {
        match error {
            BuildMediaRequestError::InvalidSource => Self::InvalidSource,
            BuildMediaRequestError::SessionInvalidated => Self::SessionInvalidated,
            BuildMediaRequestError::Network => Self::Network,
            BuildMediaRequestError::Stalled => Self::Stalled,
            BuildMediaRequestError::Cancelled => Self::Cancelled,
        }
    }
}

/// Build a Matrix MSC3916 (`v1`) or legacy (`v3`) media download HTTP request pinned
/// to `client.homeserver()` with `Accept-Encoding: identity`.
pub(crate) async fn build_media_http_request(
    client: &matrix_sdk::Client,
    mxc_uri: &str,
    method: Method,
    cancel: &CancellationToken,
    header_timeout: Duration,
) -> Result<(reqwest::Request, bool), BuildMediaRequestError> {
    let versions = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(BuildMediaRequestError::Cancelled),
        res = tokio::time::timeout(header_timeout, client.supported_versions()) => match res {
            Ok(Ok(versions)) => versions,
            Ok(Err(error)) => {
                return Err(match CoreError::from(error) {
                    CoreError::SessionInvalidated { .. } => BuildMediaRequestError::SessionInvalidated,
                    _ => BuildMediaRequestError::Network,
                });
            }
            Err(_) => return Err(BuildMediaRequestError::Stalled),
        },
    };

    let mxc = <&MxcUri>::from(mxc_uri);
    let homeserver = client.homeserver();
    let is_v1 = get_content::v1::Request::PATH_BUILDER.is_supported(&versions);

    let http_request = if is_v1 {
        let token = client
            .access_token()
            .ok_or(BuildMediaRequestError::SessionInvalidated)?;
        let req = get_content::v1::Request::from_uri(mxc)
            .map_err(|_| BuildMediaRequestError::InvalidSource)?;
        req.try_into_http_request::<Vec<u8>>(
            homeserver.as_str(),
            SendAccessToken::IfRequired(&token),
            Cow::Borrowed(&versions),
        )
        .map_err(|_| BuildMediaRequestError::InvalidSource)?
    } else {
        #[expect(
            deprecated,
            reason = "Fallback to legacy unauthenticated media v3 endpoint when homeserver lacks authenticated media v1"
        )]
        {
            let req = media::get_content::v3::Request::from_url(mxc)
                .map_err(|_| BuildMediaRequestError::InvalidSource)?;
            req.try_into_http_request::<Vec<u8>>(
                homeserver.as_str(),
                SendAccessToken::None,
                Cow::Borrowed(&versions),
            )
            .map_err(|_| BuildMediaRequestError::InvalidSource)?
        }
    };

    let mut request: reqwest::Request = http_request
        .try_into()
        .map_err(|_| BuildMediaRequestError::InvalidSource)?;
    if !verify_request_matches_homeserver(request.url(), &homeserver) {
        return Err(BuildMediaRequestError::InvalidSource);
    }
    *request.method_mut() = method;
    request.headers_mut().insert(
        reqwest::header::ACCEPT_ENCODING,
        reqwest::header::HeaderValue::from_static("identity"),
    );

    Ok((request, is_v1))
}

async fn map_non_success_response(
    client: &matrix_sdk::Client,
    response: reqwest::Response,
    is_v1: bool,
    attempt: u8,
    cancel: &CancellationToken,
    chunk_timeout: Duration,
) -> Result<bool, DownloadError> {
    let status = response.status();
    if status.is_redirection() {
        return Err(DownloadError::Network);
    }
    let header_retry_after = parse_retry_after_header_ms(response.headers());
    let body = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(DownloadError::Cancelled),
        res = tokio::time::timeout(
            chunk_timeout,
            ssrf::read_limited(response, MAX_ERROR_BODY_BYTES),
        ) => match res {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(_)) | Err(_) => Vec::new(),
        },
    };
    let parsed = serde_json::from_slice::<MatrixErrorBody>(&body).ok();
    let errcode = parsed.as_ref().and_then(|b| b.errcode.as_deref());

    if status == StatusCode::UNAUTHORIZED {
        if is_v1 && attempt == 0 && errcode == Some("M_UNKNOWN_TOKEN") {
            let refreshed = tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(DownloadError::Cancelled),
                res = client.refresh_access_token() => res,
            };
            if refreshed.is_ok() {
                return Ok(true);
            }
        }
        return Err(DownloadError::SessionInvalidated);
    }
    if status == StatusCode::NOT_FOUND {
        return Err(DownloadError::NotFound);
    }
    if status == StatusCode::FORBIDDEN {
        return Err(DownloadError::Forbidden);
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        let retry_after_ms = parsed
            .as_ref()
            .and_then(|b| b.retry_after_ms)
            .or(header_retry_after);
        return Err(DownloadError::RateLimited { retry_after_ms });
    }
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        return Err(DownloadError::TooLarge);
    }
    if status.is_server_error() {
        return Err(DownloadError::ServerError);
    }
    Err(DownloadError::Network)
}

async fn send_with_single_refresh(
    client: &matrix_sdk::Client,
    http_client: &reqwest::Client,
    mxc_uri: &str,
    range: Option<(u64, &str)>,
    cancel: &CancellationToken,
    config: &DownloadConfig,
) -> Result<reqwest::Response, DownloadError> {
    let range_headers = match range {
        Some((offset, validator)) => {
            let range_val = reqwest::header::HeaderValue::from_str(&format!("bytes={offset}-"))
                .map_err(|_| DownloadError::InvalidSource)?;
            let if_range_val =
                sanitize_if_range_value(validator).ok_or(DownloadError::InvalidSource)?;
            Some((range_val, if_range_val))
        }
        None => None,
    };

    for attempt in 0..2u8 {
        if cancel.is_cancelled() {
            return Err(DownloadError::Cancelled);
        }
        let (mut request, is_v1) =
            build_media_http_request(client, mxc_uri, Method::GET, cancel, config.header_timeout)
                .await
                .map_err(DownloadError::from)?;

        if let Some((ref range_val, ref if_range_val)) = range_headers {
            request.headers_mut().insert(RANGE, range_val.clone());
            request.headers_mut().insert(IF_RANGE, if_range_val.clone());
        }

        let response = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(DownloadError::Cancelled),
            res = tokio::time::timeout(config.header_timeout, http_client.execute(request)) => {
                match res {
                    Ok(Ok(response)) => response,
                    Ok(Err(error)) => {
                        if error.is_timeout() {
                            return Err(DownloadError::Stalled);
                        }
                        return Err(DownloadError::Network);
                    }
                    Err(_) => return Err(DownloadError::Stalled),
                }
            }
        };

        let status = response.status();
        if status.is_success()
            || (range_headers.is_some() && status == StatusCode::RANGE_NOT_SATISFIABLE)
        {
            return Ok(response);
        }

        let should_retry = map_non_success_response(
            client,
            response,
            is_v1,
            attempt,
            cancel,
            config.chunk_timeout,
        )
        .await?;
        if !should_retry {
            break;
        }
    }
    Err(DownloadError::SessionInvalidated)
}

fn prepare_resumable_plan(
    staging_dir: &Path,
    resume_key: &str,
    client_id: &str,
    source_hash: &str,
    encrypted: bool,
    discard_partial: bool,
    max_bytes: Option<u64>,
) -> Result<(Option<ResumablePlan>, Option<ExistingPartial>), DownloadError> {
    let part_path = staging_dir.join(resumable_part_filename(resume_key));
    let meta_path = staging_dir.join(resumable_meta_filename(resume_key));

    // Never follow or overwrite symlinks, and never clobber another account's partial.
    if is_symlink_or_non_file(&part_path) || is_symlink_or_non_file(&meta_path) {
        return Ok((None, None));
    }
    if let Some(existing_meta) = read_resumable_meta(&meta_path)
        && existing_meta.client_id != client_id
    {
        return Ok((None, None));
    }

    let plan = ResumablePlan {
        resume_key: resume_key.to_owned(),
        client_id: client_id.to_owned(),
        source_hash: source_hash.to_owned(),
        encrypted,
        part_path,
        meta_path,
    };

    if discard_partial {
        plan.cleanup_files();
        return Ok((Some(plan), None));
    }

    let now_ms = now_epoch_ms();
    if let Some(meta) = inspect_valid_resumable_pair(staging_dir, resume_key, now_ms)
        && meta.client_id == client_id
        && meta.source_hash == source_hash
        && meta.encrypted == encrypted
        && let Some(validator) =
            select_if_range_validator(meta.etag.as_deref(), meta.last_modified.as_deref())
                .map(str::to_owned)
    {
        if max_bytes.is_some_and(|limit| meta.bytes_written > limit) {
            plan.cleanup_files();
            return Err(DownloadError::TooLarge);
        }
        let existing = ExistingPartial {
            offset: meta.bytes_written,
            total_bytes: meta.total_bytes,
            validator,
            etag: meta.etag,
            last_modified: meta.last_modified,
            content_type: meta.content_type,
        };
        return Ok((Some(plan), Some(existing)));
    }

    plan.cleanup_files();
    Ok((Some(plan), None))
}

fn handle_pre_stream_error(
    error: DownloadError,
    plan: Option<&ResumablePlan>,
    existing: Option<&ExistingPartial>,
    signals: &CancelSignals,
) -> DownloadFailureDetail {
    let cancel_kind = signals.kind();
    if cancel_kind == CancelKind::Explicit {
        if let Some(plan) = plan {
            plan.cleanup_files();
        }
        return DownloadFailureDetail::non_resumable(DownloadError::Cancelled);
    }
    if cancel_kind == CancelKind::Shutdown {
        if let Some(existing) = existing {
            return DownloadFailureDetail::resumable(
                DownloadError::ShutdownInterrupted,
                existing.offset,
                existing.total_bytes,
            );
        }
        if let Some(plan) = plan {
            plan.cleanup_files();
        }
        return DownloadFailureDetail::non_resumable(DownloadError::Cancelled);
    }
    if is_recoverable_error(&error) {
        if let Some(existing) = existing {
            return DownloadFailureDetail::resumable(error, existing.offset, existing.total_bytes);
        }
        return DownloadFailureDetail::non_resumable(error);
    }
    if let Some(plan) = plan {
        plan.cleanup_files();
    }
    DownloadFailureDetail::non_resumable(error)
}

struct PreparedStreamPlan {
    response: reqwest::Response,
    start_offset: u64,
    expected_from_response: Option<u64>,
    reported_total_bytes: Option<u64>,
    effective_limit: Option<u64>,
    reservation: DiskReservationGuard,
    content_type: Option<String>,
    resumable_snapshot: Option<ResumableMetaSnapshot>,
}

struct Prepare206Error {
    error: DownloadError,
    existing_cleaned: bool,
}

impl Prepare206Error {
    fn keep_existing(error: DownloadError) -> Self {
        Self {
            error,
            existing_cleaned: false,
        }
    }

    fn cleaned(error: DownloadError) -> Self {
        Self {
            error,
            existing_cleaned: true,
        }
    }
}

fn prepare_stream_from_206(
    response: reqwest::Response,
    existing: &ExistingPartial,
    plan: &ResumablePlan,
    staging_dir: &Path,
    max_bytes: Option<u64>,
    coordinator: &Arc<MediaDownloadCoordinator>,
) -> Result<PreparedStreamPlan, Prepare206Error> {
    validate_content_encoding(response.headers()).map_err(Prepare206Error::keep_existing)?;
    let Ok(Some(ParsedContentRange::Range { start, end, total })) =
        parse_content_range_header(response.headers())
    else {
        return Err(Prepare206Error::keep_existing(DownloadError::Network));
    };
    if start != existing.offset {
        return Err(Prepare206Error::keep_existing(DownloadError::Network));
    }
    let remaining_len = end
        .checked_sub(start)
        .and_then(|diff| diff.checked_add(1))
        .ok_or_else(|| Prepare206Error::keep_existing(DownloadError::Network))?;
    if let Some(t) = total
        && end.checked_add(1) != Some(t)
    {
        return Err(Prepare206Error::keep_existing(DownloadError::Network));
    }
    if let Some(cl) = parse_content_length_header(response.headers())
        && cl != remaining_len
    {
        return Err(Prepare206Error::keep_existing(DownloadError::Network));
    }
    let total_bytes = total.or_else(|| start.checked_add(remaining_len));
    if let (Some(prev), Some(curr)) = (existing.total_bytes, total_bytes)
        && prev != curr
    {
        plan.cleanup_files();
        return Err(Prepare206Error::cleaned(DownloadError::Network));
    }
    if let (Some(limit), Some(total)) = (max_bytes, total_bytes)
        && total > limit
    {
        plan.cleanup_files();
        return Err(Prepare206Error::cleaned(DownloadError::TooLarge));
    }
    let effective_limit = max_bytes.or_else(|| {
        total_bytes
            .is_none()
            .then_some(coordinator.config.unknown_length_limit_bytes)
    });

    // Reserve ONLY the remaining `T - N` bytes on resume!
    let reservation = coordinator
        .disk_reservations
        .reserve(staging_dir, Some(remaining_len), &coordinator.config)
        .map_err(Prepare206Error::keep_existing)?;

    let etag =
        extract_sanitized_header_value(response.headers(), ETAG).or_else(|| existing.etag.clone());
    let last_modified = extract_sanitized_header_value(response.headers(), LAST_MODIFIED)
        .or_else(|| existing.last_modified.clone());
    let content_type =
        extract_advisory_content_type(response.headers()).or_else(|| existing.content_type.clone());
    let resumable_snapshot = Some(ResumableMetaSnapshot {
        plan: plan.clone(),
        total_bytes,
        etag,
        last_modified,
        content_type: content_type.clone(),
    });

    Ok(PreparedStreamPlan {
        response,
        start_offset: existing.offset,
        expected_from_response: Some(remaining_len),
        reported_total_bytes: total_bytes,
        effective_limit,
        reservation,
        content_type,
        resumable_snapshot,
    })
}

fn prepare_stream_from_200(
    response: reqwest::Response,
    plan: Option<&ResumablePlan>,
    staging_dir: &Path,
    max_bytes: Option<u64>,
    coordinator: &Arc<MediaDownloadCoordinator>,
) -> Result<PreparedStreamPlan, DownloadError> {
    validate_content_encoding(response.headers())?;
    let content_length =
        parse_content_length_header(response.headers()).or_else(|| response.content_length());
    if let (Some(limit), Some(len)) = (max_bytes, content_length)
        && len > limit
    {
        return Err(DownloadError::TooLarge);
    }
    let effective_limit = max_bytes.or_else(|| {
        content_length
            .is_none()
            .then_some(coordinator.config.unknown_length_limit_bytes)
    });

    let reservation =
        coordinator
            .disk_reservations
            .reserve(staging_dir, content_length, &coordinator.config)?;

    let etag = extract_sanitized_header_value(response.headers(), ETAG);
    let last_modified = extract_sanitized_header_value(response.headers(), LAST_MODIFIED);
    let content_type = extract_advisory_content_type(response.headers());
    let resumable_snapshot = plan.map(|p| ResumableMetaSnapshot {
        plan: p.clone(),
        total_bytes: content_length,
        etag,
        last_modified,
        content_type: content_type.clone(),
    });

    Ok(PreparedStreamPlan {
        response,
        start_offset: 0,
        expected_from_response: content_length,
        reported_total_bytes: content_length,
        effective_limit,
        reservation,
        content_type,
        resumable_snapshot,
    })
}

async fn download_with_coordinator_detail(
    client: &matrix_sdk::Client,
    retired: CancellationToken,
    request: MediaDownloadRequest,
    coordinator: &Arc<MediaDownloadCoordinator>,
) -> Result<CompletedMediaDownload, DownloadFailureDetail> {
    let (signals, _cancel_guard) = link_cancellations(request.cancel, retired, request.shutdown);
    if signals.is_cancelled() {
        return Err(DownloadFailureDetail::non_resumable(
            DownloadError::Cancelled,
        ));
    }

    if let Some(ref key) = request.resume_key
        && !is_canonical_resume_key(key)
    {
        return Err(DownloadFailureDetail::non_resumable(
            DownloadError::InvalidSource,
        ));
    }
    if let Err(err) = validate_staging_dir(&request.staging_dir) {
        return Err(DownloadFailureDetail::non_resumable(err));
    }

    let _resume_guard = match request.resume_key.as_deref() {
        Some(key) => match coordinator
            .acquire_resume_key_lock(key, &signals.merged)
            .await
        {
            Ok(guard) => Some(guard),
            Err(err) => return Err(DownloadFailureDetail::non_resumable(err)),
        },
        None => None,
    };

    let validated = match validate_source_json(&request.source_json) {
        Ok(valid) => valid,
        Err(err) => {
            if let Some(ref key) = request.resume_key {
                let _ = discard_resumable_download(&request.staging_dir, &request.client_id, key);
            }
            return Err(DownloadFailureDetail::non_resumable(err));
        }
    };
    let source_hash = format_sha256_hex(&Sha256::digest(request.source_json.as_bytes()));

    let (plan, mut existing) = match request.resume_key.as_deref() {
        Some(key) => match prepare_resumable_plan(
            &request.staging_dir,
            key,
            &request.client_id,
            &source_hash,
            validated.encrypted.is_some(),
            request.discard_partial,
            request.max_bytes,
        ) {
            Ok(pair) => pair,
            Err(err) => return Err(DownloadFailureDetail::non_resumable(err)),
        },
        None => (None, None),
    };

    if let Err(err) = coordinator
        .maybe_sweep_expired_resumable_downloads_at(
            &request.staging_dir,
            now_epoch_ms(),
            &signals.merged,
        )
        .await
    {
        return Err(handle_pre_stream_error(
            err,
            plan.as_ref(),
            existing.as_ref(),
            &signals,
        ));
    }

    if let Err(err) = coordinator
        .disk_reservations
        .check_preflight(&request.staging_dir, &coordinator.config)
    {
        return Err(handle_pre_stream_error(
            err,
            plan.as_ref(),
            existing.as_ref(),
            &signals,
        ));
    }

    let reporter = ProgressReporter::new(request.progress);
    reporter.report(
        MediaDownloadPhase::Queued,
        existing.as_ref().map_or(0, |e| e.offset),
        existing.as_ref().and_then(|e| e.total_bytes),
    );

    let (_origin_permit, _global_permit) = match coordinator
        .acquire_permits(&validated.mxc_server, &signals.merged)
        .await
    {
        Ok(permits) => permits,
        Err(err) => {
            return Err(handle_pre_stream_error(
                err,
                plan.as_ref(),
                existing.as_ref(),
                &signals,
            ));
        }
    };

    reporter.report(
        MediaDownloadPhase::Connecting,
        existing.as_ref().map_or(0, |e| e.offset),
        existing.as_ref().and_then(|e| e.total_bytes),
    );

    let homeserver = client.homeserver();
    let http_client = match media_stream_client(&homeserver) {
        Ok(c) => c,
        Err(_) => {
            return Err(handle_pre_stream_error(
                DownloadError::Network,
                plan.as_ref(),
                existing.as_ref(),
                &signals,
            ));
        }
    };

    let mut response = match send_with_single_refresh(
        client,
        &http_client,
        &validated.mxc_uri,
        existing.as_ref().map(|e| (e.offset, e.validator.as_str())),
        &signals.merged,
        &coordinator.config,
    )
    .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return Err(handle_pre_stream_error(
                err,
                plan.as_ref(),
                existing.as_ref(),
                &signals,
            ));
        }
    };

    if response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
        if let (Some(ex), Some(p)) = (existing.as_ref(), plan.as_ref())
            && let Ok(Some(ParsedContentRange::Unsatisfied { total })) =
                parse_content_range_header(response.headers())
            && total == ex.offset
            && if validated.encrypted.is_some() {
                ex.total_bytes.is_none_or(|prev| prev == total)
            } else {
                ex.total_bytes == Some(total)
            }
        {
            drop(response);
            reporter.report(MediaDownloadPhase::Verifying, ex.offset, Some(total));
            let snapshot = ResumableMetaSnapshot {
                plan: p.clone(),
                total_bytes: Some(total),
                etag: ex.etag.clone(),
                last_modified: ex.last_modified.clone(),
                content_type: ex.content_type.clone(),
            };
            let download_id = request.download_id;
            let staging_dir = request.staging_dir.clone();
            let encrypted = validated.encrypted;
            let signals_clone = signals.clone();
            let expected_len = ex.offset;
            return tokio::task::spawn_blocking(move || {
                finalize_complete_partial_on_disk(
                    download_id,
                    staging_dir,
                    snapshot,
                    expected_len,
                    encrypted,
                    signals_clone,
                )
            })
            .await
            .map_err(|_| DownloadFailureDetail::non_resumable(DownloadError::Internal))?;
        }

        // Unsatisfied range did not match complete length: truncate and restart cleanly from 0.
        drop(response);
        if let Some(ref p) = plan {
            p.cleanup_files();
        }
        existing = None;
        response = match send_with_single_refresh(
            client,
            &http_client,
            &validated.mxc_uri,
            None,
            &signals.merged,
            &coordinator.config,
        )
        .await
        {
            Ok(resp) => resp,
            Err(err) => {
                return Err(handle_pre_stream_error(err, plan.as_ref(), None, &signals));
            }
        };
    }

    let prepared = match response.status() {
        StatusCode::PARTIAL_CONTENT => {
            let (Some(ex), Some(p)) = (existing.as_ref(), plan.as_ref()) else {
                return Err(handle_pre_stream_error(
                    DownloadError::Network,
                    plan.as_ref(),
                    existing.as_ref(),
                    &signals,
                ));
            };
            match prepare_stream_from_206(
                response,
                ex,
                p,
                &request.staging_dir,
                request.max_bytes,
                coordinator,
            ) {
                Ok(prepared) => prepared,
                Err(err) => {
                    let preserved = if err.existing_cleaned {
                        None
                    } else {
                        existing.as_ref()
                    };
                    return Err(handle_pre_stream_error(
                        err.error,
                        plan.as_ref(),
                        preserved,
                        &signals,
                    ));
                }
            }
        }
        StatusCode::OK => {
            if existing.take().is_some()
                && let Some(ref p) = plan
            {
                p.cleanup_files();
            }
            match prepare_stream_from_200(
                response,
                plan.as_ref(),
                &request.staging_dir,
                request.max_bytes,
                coordinator,
            ) {
                Ok(prepared) => prepared,
                Err(err) => {
                    return Err(handle_pre_stream_error(err, plan.as_ref(), None, &signals));
                }
            }
        }
        _ => {
            return Err(handle_pre_stream_error(
                DownloadError::Network,
                plan.as_ref(),
                existing.as_ref(),
                &signals,
            ));
        }
    };

    let (tx, rx) = mpsc::channel::<Result<Bytes, DownloadError>>(CHANNEL_CAPACITY);
    let (ready_tx, writer_ready_rx) = oneshot::channel::<()>();
    let network_error = Arc::new(Mutex::new(None));

    let writer_handle = tokio::task::spawn_blocking({
        let download_id = request.download_id;
        let staging_dir = request.staging_dir.clone();
        let signals = signals.clone();
        let network_error = Arc::clone(&network_error);
        let config = coordinator.config.clone();
        let content_type = prepared.content_type;
        let resumable = prepared.resumable_snapshot;
        let resume_offset = prepared.start_offset;
        let reservation = prepared.reservation;
        move || {
            run_blocking_writer(BlockingWriterArgs {
                download_id,
                staging_dir,
                rx,
                ready_tx,
                signals,
                network_error,
                encrypted: validated.encrypted,
                reservation,
                config,
                content_type,
                resumable,
                resume_offset,
            })
        }
    });

    let net_fut = pump_response_to_channel(PumpResponseArgs {
        response: prepared.response,
        tx,
        writer_ready_rx,
        signals: signals.clone(),
        network_error: Arc::clone(&network_error),
        start_offset: prepared.start_offset,
        expected_from_response: prepared.expected_from_response,
        reported_total_bytes: prepared.reported_total_bytes,
        effective_limit: prepared.effective_limit,
        config: &coordinator.config,
        reporter: &reporter,
    });

    let (net_res, writer_join) = tokio::join!(net_fut, writer_handle);
    let writer_res =
        writer_join.map_err(|_| DownloadFailureDetail::non_resumable(DownloadError::Internal))?;

    match writer_res {
        Ok(completed) => {
            if signals.kind() == CancelKind::Explicit {
                let _ = fs::remove_file(request.staging_dir.join(&completed.staged_filename));
                return Err(DownloadFailureDetail::non_resumable(
                    DownloadError::Cancelled,
                ));
            }
            if let Err(err) = net_res {
                let _ = fs::remove_file(request.staging_dir.join(&completed.staged_filename));
                return Err(DownloadFailureDetail::non_resumable(err));
            }
            Ok(completed)
        }
        Err(writer_detail) => {
            if signals.kind() == CancelKind::Explicit {
                if let Some(ref p) = plan {
                    p.cleanup_files();
                }
                return Err(DownloadFailureDetail::non_resumable(
                    DownloadError::Cancelled,
                ));
            }
            match writer_detail.error {
                DownloadError::DiskFull
                | DownloadError::IntegrityMismatch
                | DownloadError::ShutdownInterrupted
                | DownloadError::Cancelled => Err(writer_detail),
                _ => match net_res {
                    Err(net_err) => Err(DownloadFailureDetail {
                        error: if net_err == DownloadError::ShutdownInterrupted
                            && writer_detail.resumable_progress.is_none()
                        {
                            DownloadError::Cancelled
                        } else {
                            net_err
                        },
                        resumable_progress: writer_detail.resumable_progress,
                    }),
                    Ok(()) => Err(writer_detail),
                },
            }
        }
    }
}

#[cfg(test)]
async fn download_with_coordinator(
    client: &matrix_sdk::Client,
    retired: CancellationToken,
    request: MediaDownloadRequest,
    coordinator: &Arc<MediaDownloadCoordinator>,
) -> Result<CompletedMediaDownload, DownloadError> {
    download_with_coordinator_detail(client, retired, request, coordinator)
        .await
        .map_err(|detail| detail.error)
}

/// Stream a Matrix media download (plain or V2 E2EE) to a verified file in `request.staging_dir`.
pub(crate) async fn download_to_staged_file(
    client: &matrix_sdk::Client,
    retired: CancellationToken,
    request: MediaDownloadRequest,
) -> Result<CompletedMediaDownload, MediaDownloadFailure> {
    download_with_coordinator_detail(client, retired, request, MediaDownloadCoordinator::global())
        .await
        .map_err(MediaDownloadFailure::from_detail)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use matrix_sdk::authentication::matrix::MatrixSession;
    use matrix_sdk::ruma::{DeviceId, UserId};
    use matrix_sdk::{Client, SessionMeta, SessionTokens};
    use matrix_sdk_base::crypto::AttachmentEncryptor;
    use serde_json::json;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio::time::timeout;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;

    async fn mock_client_for_url(homeserver_url: &str, refresh_token: Option<&str>) -> Client {
        let client = Client::builder()
            .homeserver_url(homeserver_url)
            .request_config(matrix_sdk::config::RequestConfig::new().disable_retry())
            .build()
            .await
            .expect("build mock client");
        client
            .matrix_auth()
            .restore_session(
                MatrixSession {
                    meta: SessionMeta {
                        user_id: UserId::parse("@alice:example.org").expect("user id"),
                        device_id: DeviceId::new(),
                    },
                    tokens: SessionTokens {
                        access_token: "initial-access-token".to_owned(),
                        refresh_token: refresh_token.map(str::to_owned),
                    },
                },
                matrix_sdk::store::RoomLoadSettings::default(),
            )
            .await
            .expect("restore mock session");
        client
    }

    async fn mock_v1_server_and_client(refresh_token: Option<&str>) -> (MockServer, Client) {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/versions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "versions": ["v1.11"]
            })))
            .mount(&server)
            .await;
        let url = crate::testing::loopback_fixture::endpoint(*server.address(), false);
        let client = mock_client_for_url(&url, refresh_token).await;
        (server, client)
    }

    fn encrypt_blob(plaintext: &[u8], mxc_url: &str) -> (Vec<u8>, String) {
        let mut cursor = io::Cursor::new(plaintext);
        let mut encryptor = AttachmentEncryptor::new(&mut cursor);
        let mut ciphertext = Vec::new();
        encryptor
            .read_to_end(&mut ciphertext)
            .expect("encrypt fixture");
        let info = encryptor.finish();
        let file = EncryptedFile::new(
            matrix_sdk::ruma::OwnedMxcUri::from(mxc_url),
            info.encryption_info,
            info.hashes,
        );
        let source_json =
            serde_json::to_string(&MediaSource::Encrypted(Box::new(file))).expect("serialize");
        (ciphertext, source_json)
    }

    fn test_coordinator_with_space(available_bytes: u64) -> Arc<MediaDownloadCoordinator> {
        Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            disk_space_fn: Arc::new(move |_| Ok(available_bytes)),
            ..DownloadConfig::default()
        }))
    }

    fn staging_entries(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .expect("read staging dir")
            .map(|entry| {
                entry
                    .expect("dir entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect()
    }

    #[tokio::test]
    async fn plain_download_over_64_mib_streams_to_verified_file_without_buffering_in_ram() {
        const TOTAL_BYTES: u64 = 65 * 1024 * 1024;
        const CHUNK_LEN: usize = 64 * 1024;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base_url, None).await;

        let expected_sha256 = {
            let mut hasher = Sha256::new();
            let block = vec![0x42u8; CHUNK_LEN];
            for _ in 0..(TOTAL_BYTES / CHUNK_LEN as u64) {
                hasher.update(&block);
            }
            format_sha256_hex(&hasher.finalize())
        };

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut peer, _) = listener.accept().await.expect("accept");
                let mut req_buf = [0u8; 2048];
                let n = peer.read(&mut req_buf).await.expect("read req");
                let req = String::from_utf8_lossy(&req_buf[..n]);
                if req.contains("/_matrix/client/versions") {
                    let body = r#"{"versions":["v1.11"]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    peer.write_all(resp.as_bytes())
                        .await
                        .expect("write versions");
                } else {
                    assert!(
                        req.to_ascii_lowercase()
                            .contains("accept-encoding: identity"),
                        "must send Accept-Encoding: identity"
                    );
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {TOTAL_BYTES}\r\nConnection: close\r\n\r\n"
                    );
                    peer.write_all(header.as_bytes())
                        .await
                        .expect("write header");
                    let block = vec![0x42u8; CHUNK_LEN];
                    for _ in 0..(TOTAL_BYTES / CHUNK_LEN as u64) {
                        peer.write_all(&block).await.expect("write chunk");
                    }
                    peer.shutdown().await.expect("shutdown");
                }
            }
        });

        let staging = tempfile::tempdir().expect("staging dir");
        let phases = Arc::new(Mutex::new(Vec::<MediaDownloadPhase>::new()));
        let phases_cb = Arc::clone(&phases);
        let download_id = Uuid::new_v4();
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        let completed = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id,
                source_json: Zeroizing::new("\"mxc://example.org/huge65mb\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: Some(Arc::new(move |phase, _, _| {
                    phases_cb.lock().push(phase);
                })),
            },
            &coordinator,
        )
        .await
        .expect("65 MiB plain download should succeed");

        assert_eq!(completed.staged_filename, format!("{download_id}.verified"));
        assert_eq!(completed.size, TOTAL_BYTES);
        assert_eq!(completed.sha256, expected_sha256);
        assert_eq!(completed.content_type.as_deref(), Some("video/mp4"));

        let verified_path = staging.path().join(&completed.staged_filename);
        assert_eq!(
            fs::metadata(&verified_path).expect("meta").len(),
            TOTAL_BYTES
        );
        assert_eq!(
            staging_entries(staging.path()),
            vec![completed.staged_filename]
        );

        let seen = phases.lock().clone();
        assert!(seen.contains(&MediaDownloadPhase::Queued));
        assert!(seen.contains(&MediaDownloadPhase::Connecting));
        assert!(seen.contains(&MediaDownloadPhase::Downloading));
        assert!(seen.contains(&MediaDownloadPhase::Verifying));

        server.await.expect("server join");
    }

    #[tokio::test]
    async fn e2ee_v2_single_pass_decrypt_end_to_end() {
        let plaintext: Vec<u8> = (0..(210 * 1024 + 13))
            .map(|i| ((i * 31) % 251) as u8)
            .collect();
        let expected_sha256 = format_sha256_hex(&Sha256::digest(&plaintext));
        let (ciphertext, source_json) = encrypt_blob(&plaintext, "mxc://example.org/enc1");

        // End-to-end V2 E2EE download through HTTP server.
        let (server, client) = mock_v1_server_and_client(None).await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/enc1"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(ciphertext))
            .expect(1)
            .mount(&server)
            .await;

        let staging = tempfile::tempdir().expect("staging");
        let download_id = Uuid::new_v4();
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);
        let completed = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id,
                source_json: Zeroizing::new(source_json),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("V2 E2EE download should succeed");

        assert_eq!(completed.size, plaintext.len() as u64);
        assert_eq!(completed.sha256, expected_sha256);
        assert_eq!(
            fs::read(staging.path().join(&completed.staged_filename)).expect("read decrypted"),
            plaintext
        );
        assert_eq!(
            staging_entries(staging.path()),
            vec![completed.staged_filename]
        );
    }

    #[tokio::test]
    async fn e2ee_writer_error_cancel_and_disk_full_exit_paths_leave_zero_residue() {
        let plaintext = vec![0xABu8; 256 * 1024];
        let (mut tampered_ct, source_json) = encrypt_blob(&plaintext, "mxc://example.org/tampered");
        tampered_ct[1024] ^= 0xFF;

        // Exit path 2: Ciphertext SHA-256 mismatch at EOF -> IntegrityMismatch, zero residue.
        let (server, client) = mock_v1_server_and_client(None).await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/tampered",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(tampered_ct))
            .expect(1)
            .mount(&server)
            .await;

        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);
        let err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new(source_json),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("tampered ciphertext must fail");
        assert_eq!(err, DownloadError::IntegrityMismatch);
        assert!(staging_entries(staging.path()).is_empty());

        // Exit path 3: Cancel while E2EE blocking writer is stalled on `blocking_recv()` mid-stream.
        let (ct_stall, stall_source_json) =
            encrypt_blob(&plaintext, "mxc://example.org/e2ee_stall");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let stall_base =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let stall_client = mock_client_for_url(&stall_base, None).await;
        let ct_len = ct_stall.len();
        let ct_prefix = ct_stall[..8192].to_vec();
        let stall_server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let mut req_buf = [0u8; 2048];
                let Ok(n) = peer.read(&mut req_buf).await else {
                    continue;
                };
                let req = String::from_utf8_lossy(&req_buf[..n]);
                if req.contains("/_matrix/client/versions") {
                    let body = r#"{"versions":["v1.11"]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = peer.write_all(resp.as_bytes()).await;
                } else {
                    let header = format!("HTTP/1.1 200 OK\r\nContent-Length: {ct_len}\r\n\r\n");
                    let _ = peer.write_all(header.as_bytes()).await;
                    let _ = peer.write_all(&ct_prefix).await;
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
            }
        });

        let cancel = CancellationToken::new();
        let (entered_dl_tx, entered_dl_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_dl_tx = Arc::new(Mutex::new(Some(entered_dl_tx)));
        let cancel_trigger = cancel.clone();
        tokio::spawn(async move {
            if entered_dl_rx.await.is_ok() {
                // Allow the first 8 KiB chunk to enter the writer so blocking_recv() is stalled.
                tokio::time::sleep(Duration::from_millis(50)).await;
                cancel_trigger.cancel();
            }
        });
        let err = timeout(
            Duration::from_secs(5),
            download_with_coordinator(
                &stall_client,
                CancellationToken::new(),
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    source_json: Zeroizing::new(stall_source_json),
                    staging_dir: staging.path().to_path_buf(),
                    client_id: "test-client".to_owned(),
                    max_bytes: None,
                    resume_key: None,
                    discard_partial: false,
                    shutdown: CancellationToken::new(),
                    cancel,
                    progress: Some(Arc::new(move |phase, _, _| {
                        if phase == MediaDownloadPhase::Downloading
                            && let Some(tx) = entered_dl_tx.lock().take()
                        {
                            let _ = tx.send(());
                        }
                    })),
                },
                &coordinator,
            ),
        )
        .await
        .expect("cancel must not deadlock")
        .expect_err("cancelled download must fail");
        assert_eq!(err, DownloadError::Cancelled);
        assert!(staging_entries(staging.path()).is_empty());
        stall_server.abort();

        // Exit path 4: Disk-full mid-stream inside spawn_blocking while mpsc(8) is flooded.
        let big_plain = vec![0x77u8; 2 * 1024 * 1024]; // 32 * 64 KiB chunks >> channel(8)
        let (big_ct, big_source_json) = encrypt_blob(&big_plain, "mxc://example.org/diskfull");
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/diskfull",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(big_ct))
            .expect(1)
            .mount(&server)
            .await;

        let calls = Arc::new(AtomicUsize::new(0));
        let calls_for_fn = Arc::clone(&calls);
        let disk_full_coordinator = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            free_disk_reserve_bytes: 1024 * 1024,
            disk_recheck_interval_bytes: 128 * 1024,
            disk_space_fn: Arc::new(move |_| {
                // First two calls are preflight + reserve; third call is first mid-stream recheck.
                if calls_for_fn.fetch_add(1, Ordering::AcqRel) < 2 {
                    Ok(10 * 1024 * 1024)
                } else {
                    Ok(512 * 1024) // below 1 MiB reserve
                }
            }),
            ..DownloadConfig::default()
        }));

        let err = timeout(
            Duration::from_secs(5),
            download_with_coordinator(
                &client,
                CancellationToken::new(),
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    source_json: Zeroizing::new(big_source_json),
                    staging_dir: staging.path().to_path_buf(),
                    client_id: "test-client".to_owned(),
                    max_bytes: None,
                    resume_key: None,
                    discard_partial: false,
                    shutdown: CancellationToken::new(),
                    cancel: CancellationToken::new(),
                    progress: None,
                },
                &disk_full_coordinator,
            ),
        )
        .await
        .expect("disk full must not deadlock when channel is full")
        .expect_err("mid-stream disk full must fail");
        assert_eq!(err, DownloadError::DiskFull);
        assert!(staging_entries(staging.path()).is_empty());
    }

    #[tokio::test]
    async fn preflight_rejects_oversized_source_json_non_mxc_and_unsupported_encryption() {
        let (server, client) = mock_v1_server_and_client(None).await;
        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        // > 16 KiB source_json.
        let huge_source = format!(
            "\"mxc://example.org/{}\"",
            "a".repeat(MAX_SOURCE_JSON_BYTES)
        );
        let err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new(huge_source),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err(">16 KiB sourceJson must fail");
        assert_eq!(err, DownloadError::InvalidSource);

        // Non-mxc:// URL.
        let err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"https://example.org/file.bin\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("non-mxc must fail");
        assert_eq!(err, DownloadError::InvalidSource);

        // Unsupported encryption version (v1) and missing sha256 hash (both wrapped and bare).
        let v1_source = json!({
            "file": {
                "url": "mxc://example.org/v1file",
                "key": {
                    "kty": "oct",
                    "key_ops": ["decrypt", "encrypt"],
                    "alg": "A256CTR",
                    "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                    "ext": true
                },
                "iv": "AAAAAAAAAAAAAAAAAAAAAA",
                "hashes": { "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
                "v": "v1"
            }
        })
        .to_string();
        let err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new(v1_source),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("v1 encryption must fail");
        assert_eq!(err, DownloadError::UnsupportedEncryption);

        let missing_sha256 = json!({
            "file": {
                "url": "mxc://example.org/nosha",
                "key": {
                    "kty": "oct",
                    "key_ops": ["decrypt", "encrypt"],
                    "alg": "A256CTR",
                    "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                    "ext": true
                },
                "iv": "AAAAAAAAAAAAAAAAAAAAAA",
                "hashes": {},
                "v": "v2"
            }
        })
        .to_string();
        let err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new(missing_sha256),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("missing sha256 must fail");
        assert_eq!(err, DownloadError::UnsupportedEncryption);

        // Bare encrypted-looking object must not downgrade to MediaSource::Plain.
        let bare_v1 = json!({
            "url": "mxc://example.org/bare_v1",
            "v": "v1",
            "hashes": {}
        })
        .to_string();
        let err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new(bare_v1),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("bare v1 object must not downgrade to plain");
        assert_eq!(err, DownloadError::UnsupportedEncryption);

        // Verify both plain formats (`{"url":"mxc://..."}` and `"mxc://..."`) validate identically.
        assert!(validate_source_json(r#"{"url":"mxc://example.org/plain_obj"}"#).is_ok());
        assert!(validate_source_json(r#""mxc://example.org/plain_str""#).is_ok());

        // Server received 0 HTTP requests during preflight rejections.
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );
    }

    #[tokio::test]
    async fn subpath_hosted_homeserver_and_content_encoding_and_unknown_length_cap() {
        // 1. Subpath-hosted homeserver `/matrix/`.
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/matrix/_matrix/client/versions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "versions": ["v1.11"]
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/matrix/_matrix/client/v1/media/download/example.org/subpath_ok",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"subpath-payload".to_vec()))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/matrix/_matrix/client/v1/media/download/example.org/gzipped",
            ))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-encoding", "gzip")
                    .set_body_bytes(b"not-identity".to_vec()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let base = crate::testing::loopback_fixture::endpoint(*server.address(), false);
        let client = mock_client_for_url(&format!("{base}/matrix/"), None).await;
        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        let ok = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"mxc://example.org/subpath_ok\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("subpath homeserver download should succeed");
        assert_eq!(ok.size, 15);
        let _ = fs::remove_file(staging.path().join(&ok.staged_filename));

        // 2. Content-Encoding: gzip rejected.
        let gzip_err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"mxc://example.org/gzipped\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("Content-Encoding: gzip must be rejected");
        assert_eq!(gzip_err, DownloadError::Network);
        assert!(staging_entries(staging.path()).is_empty());

        // 3. Unknown Content-Length (chunked) cap enforced.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let chunked_base =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let chunked_client = mock_client_for_url(&chunked_base, None).await;
        let chunked_server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let mut req_buf = [0u8; 2048];
                let Ok(n) = peer.read(&mut req_buf).await else {
                    continue;
                };
                let req = String::from_utf8_lossy(&req_buf[..n]);
                if req.contains("/_matrix/client/versions") {
                    let body = r#"{"versions":["v1.11"]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = peer.write_all(resp.as_bytes()).await;
                } else {
                    let _ = peer
                        .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                        .await;
                    let chunk = vec![b'x'; 32 * 1024];
                    let chunk_hdr = format!("{:x}\r\n", chunk.len());
                    for _ in 0..6 {
                        if peer.write_all(chunk_hdr.as_bytes()).await.is_err()
                            || peer.write_all(&chunk).await.is_err()
                            || peer.write_all(b"\r\n").await.is_err()
                        {
                            break;
                        }
                    }
                    let _ = peer.write_all(b"0\r\n\r\n").await;
                }
            }
        });

        let capped_coordinator = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            unknown_length_limit_bytes: 128 * 1024,
            disk_space_fn: Arc::new(|_| Ok(10 * 1024 * 1024 * 1024)),
            ..DownloadConfig::default()
        }));
        let err = download_with_coordinator(
            &chunked_client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"mxc://example.org/chunked\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &capped_coordinator,
        )
        .await
        .expect_err("chunked download exceeding unknown-length cap must fail");
        assert_eq!(err, DownloadError::TooLarge);
        assert!(staging_entries(staging.path()).is_empty());
        chunked_server.abort();
    }

    #[tokio::test]
    async fn concurrent_disk_reservation_prevents_overcommitting_free_space() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base, None).await;

        let (release_first_tx, release_first_rx) = tokio::sync::oneshot::channel::<()>();
        let release_first_rx = Arc::new(tokio::sync::Mutex::new(Some(release_first_rx)));
        let (first_reserved_tx, first_reserved_rx) = tokio::sync::oneshot::channel::<()>();
        let first_reserved_tx = Arc::new(Mutex::new(Some(first_reserved_tx)));

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let release_rx = Arc::clone(&release_first_rx);
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 2048];
                    let Ok(n) = peer.read(&mut req_buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    if req.contains("/_matrix/client/versions") {
                        let body = r#"{"versions":["v1.11"]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = peer.write_all(resp.as_bytes()).await;
                    } else if req.contains("/first") {
                        let hdr =
                            "HTTP/1.1 200 OK\r\nContent-Length: 61440\r\nConnection: close\r\n\r\n";
                        let _ = peer.write_all(hdr.as_bytes()).await;
                        // Hold body until second download has been rejected.
                        if let Some(rx) = release_rx.lock().await.take() {
                            let _ = rx.await;
                        }
                        let _ = peer.write_all(&vec![0x11u8; 61_440]).await;
                    } else {
                        let hdr =
                            "HTTP/1.1 200 OK\r\nContent-Length: 61440\r\nConnection: close\r\n\r\n";
                        let _ = peer.write_all(hdr.as_bytes()).await;
                        let _ = peer.write_all(&vec![0x22u8; 61_440]).await;
                    }
                });
            }
        });

        let staging = tempfile::tempdir().expect("staging");
        // Reserve = 1 MiB, available = 1 MiB + 100 KiB.
        // One 60 KiB file fits (60 KiB <= 100 KiB); two concurrent 60 KiB files do not (120 KiB > 100 KiB)!
        let reserve = 1024 * 1024;
        let available = reserve + 100 * 1024;
        let coordinator = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            free_disk_reserve_bytes: reserve,
            disk_space_fn: Arc::new(move |_| Ok(available)),
            ..DownloadConfig::default()
        }));

        let first_client = client.clone();
        let first_coord = Arc::clone(&coordinator);
        let first_staging = staging.path().to_path_buf();
        let first_task = tokio::spawn(async move {
            download_with_coordinator(
                &first_client,
                CancellationToken::new(),
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    source_json: Zeroizing::new("\"mxc://origin-a.example/first\"".to_owned()),
                    staging_dir: first_staging,
                    client_id: "test-client".to_owned(),
                    max_bytes: None,
                    resume_key: None,
                    discard_partial: false,
                    shutdown: CancellationToken::new(),
                    cancel: CancellationToken::new(),
                    progress: Some(Arc::new(move |phase, _, _| {
                        if phase == MediaDownloadPhase::Downloading
                            && let Some(tx) = first_reserved_tx.lock().take()
                        {
                            let _ = tx.send(());
                        }
                    })),
                },
                &first_coord,
            )
            .await
        });

        // Wait until first download has reserved 60 KiB after receiving headers.
        timeout(Duration::from_secs(5), first_reserved_rx)
            .await
            .expect("first download should enter Downloading")
            .expect("signal");
        assert_eq!(*coordinator.disk_reservations.total_reserved.lock(), 61_440);

        // Second concurrent 60 KiB download must fail immediately with DiskFull.
        let second_err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"mxc://origin-b.example/second\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("concurrent download exceeding unreserved headroom must fail");
        assert_eq!(second_err, DownloadError::DiskFull);

        // Release first download; reservation drains to 0 and second retry succeeds.
        let _ = release_first_tx.send(());
        let first_done = first_task
            .await
            .expect("join first")
            .expect("first download succeeds");
        assert_eq!(first_done.size, 61_440);
        assert_eq!(*coordinator.disk_reservations.total_reserved.lock(), 0);

        let second_retry = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"mxc://origin-b.example/second\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("retry succeeds once reservation released");
        assert_eq!(second_retry.size, 61_440);

        server.abort();
    }

    #[tokio::test]
    async fn enforces_header_timeout_chunk_timeout_and_rolling_stall_check() {
        // 1. Deterministic ThroughputWindow test for exact 60s window & 1 KiB/s threshold.
        let t0 = Instant::now();
        let mut window = ThroughputWindow::new(Duration::from_secs(60), 1024);
        // 1 byte every 20 seconds -> below 1 KiB/s once 60s window elapses.
        assert!(window.record(1, t0).is_ok());
        assert!(window.record(1, t0 + Duration::from_secs(20)).is_ok());
        assert!(window.record(1, t0 + Duration::from_secs(40)).is_ok());
        assert_eq!(
            window.record(1, t0 + Duration::from_secs(60)),
            Err(DownloadError::Stalled)
        );

        // Burst of 100 KiB at t=0, then 100 bytes every 10s -> stalls once t=0 ages out at t=61s.
        let mut burst = ThroughputWindow::new(Duration::from_secs(60), 1024);
        assert!(burst.record(100 * 1024, t0).is_ok());
        for step in 1..=5 {
            assert!(
                burst
                    .record(100, t0 + Duration::from_secs(step * 10))
                    .is_ok()
            );
        }
        assert_eq!(
            burst.record(100, t0 + Duration::from_secs(61)),
            Err(DownloadError::Stalled)
        );

        // Steady 2 KiB/s passes continuously.
        let mut steady = ThroughputWindow::new(Duration::from_secs(60), 1024);
        for sec in 0..120 {
            assert!(steady.record(2048, t0 + Duration::from_secs(sec)).is_ok());
        }

        // 2. End-to-end header timeout, chunk timeout, and rolling low-throughput stall.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base, None).await;

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 2048];
                    let Ok(n) = peer.read(&mut req_buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    if req.contains("/_matrix/client/versions") {
                        let body = r#"{"versions":["v1.11"]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = peer.write_all(resp.as_bytes()).await;
                    } else if req.contains("/hang_headers") {
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    } else if req.contains("/hang_chunk") {
                        let _ = peer
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nabcd")
                            .await;
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    } else if req.contains("/trickle") {
                        let _ = peer
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n")
                            .await;
                        for _ in 0..30 {
                            if peer.write_all(b"x").await.is_err() {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(40)).await;
                        }
                    }
                });
            }
        });

        let staging = tempfile::tempdir().expect("staging");
        let fast_timeouts = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            header_timeout: Duration::from_millis(150),
            chunk_timeout: Duration::from_millis(150),
            stall_window: Duration::from_millis(200),
            min_throughput_bytes_per_sec: 10_240,
            disk_space_fn: Arc::new(|_| Ok(10 * 1024 * 1024 * 1024)),
            ..DownloadConfig::default()
        }));

        for mxc in [
            "\"mxc://example.org/hang_headers\"",
            "\"mxc://example.org/hang_chunk\"",
            "\"mxc://example.org/trickle\"",
        ] {
            let err = timeout(
                Duration::from_secs(5),
                download_with_coordinator(
                    &client,
                    CancellationToken::new(),
                    MediaDownloadRequest {
                        download_id: Uuid::new_v4(),
                        source_json: Zeroizing::new(mxc.to_owned()),
                        staging_dir: staging.path().to_path_buf(),
                        client_id: "test-client".to_owned(),
                        max_bytes: None,
                        resume_key: None,
                        discard_partial: false,
                        shutdown: CancellationToken::new(),
                        cancel: CancellationToken::new(),
                        progress: None,
                    },
                    &fast_timeouts,
                ),
            )
            .await
            .expect("timeout/stall test must finish promptly")
            .expect_err("must stall");
            assert_eq!(err, DownloadError::Stalled, "case: {mxc}");
            assert!(staging_entries(staging.path()).is_empty());
        }

        server.abort();
    }

    #[tokio::test]
    async fn m_unknown_token_retries_once_on_v1_never_retries_v3_403_404_and_maps_status_codes() {
        // 1. v1 401 M_UNKNOWN_TOKEN -> single refresh -> retry succeeds.
        let (server, client) = mock_v1_server_and_client(Some("refresh-token-1")).await;
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/refresh"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "access_token": "refreshed-access-token",
                "refresh_token": "refresh-token-2"
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/refresh_ok",
            ))
            .and(header("authorization", "Bearer initial-access-token"))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({
                "errcode": "M_UNKNOWN_TOKEN",
                "error": "Access token expired"
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/refresh_ok",
            ))
            .and(header("authorization", "Bearer refreshed-access-token"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"refreshed-ok".to_vec()))
            .expect(1)
            .mount(&server)
            .await;

        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);
        let completed = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"mxc://example.org/refresh_ok\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("v1 should succeed after single M_UNKNOWN_TOKEN refresh");
        assert_eq!(completed.size, 12);
        let _ = fs::remove_file(staging.path().join(&completed.staged_filename));

        // 2. 403, 404 (never downgrades to v3), 429, 413, 502.
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/denied"))
            .respond_with(ResponseTemplate::new(403))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/missing",
            ))
            .respond_with(ResponseTemplate::new(404))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/media/v3/download/example.org/missing"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"must-not-hit-v3".to_vec()))
            .expect(0)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/limited",
            ))
            .respond_with(ResponseTemplate::new(429).set_body_json(json!({
                "errcode": "M_LIMIT_EXCEEDED",
                "retry_after_ms": 4500
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/limited_hdr",
            ))
            .respond_with(ResponseTemplate::new(429).insert_header("retry-after", "7"))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/toobig"))
            .respond_with(ResponseTemplate::new(413))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/err502"))
            .respond_with(ResponseTemplate::new(502))
            .expect(1)
            .mount(&server)
            .await;

        for (id, expected) in [
            ("denied", DownloadError::Forbidden),
            ("missing", DownloadError::NotFound),
            (
                "limited",
                DownloadError::RateLimited {
                    retry_after_ms: Some(4500),
                },
            ),
            (
                "limited_hdr",
                DownloadError::RateLimited {
                    retry_after_ms: Some(7000),
                },
            ),
            ("toobig", DownloadError::TooLarge),
            ("err502", DownloadError::ServerError),
        ] {
            let err = download_with_coordinator(
                &client,
                CancellationToken::new(),
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    source_json: Zeroizing::new(format!("\"mxc://example.org/{id}\"")),
                    staging_dir: staging.path().to_path_buf(),
                    client_id: "test-client".to_owned(),
                    max_bytes: None,
                    resume_key: None,
                    discard_partial: false,
                    shutdown: CancellationToken::new(),
                    cancel: CancellationToken::new(),
                    progress: None,
                },
                &coordinator,
            )
            .await
            .expect_err("non-2xx status must fail");
            assert_eq!(err, expected, "case {id}");
        }

        // 3. v3 fallback (server lacks v1.11) returning 401 M_UNKNOWN_TOKEN must NEVER refresh or retry.
        let v3_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/versions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "versions": ["r0.6.1", "v1.1"]
            })))
            .mount(&v3_server)
            .await;
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/refresh"))
            .respond_with(ResponseTemplate::new(200))
            .expect(0)
            .mount(&v3_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/media/v3/download/example.org/v3_401"))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({
                "errcode": "M_UNKNOWN_TOKEN"
            })))
            .expect(1)
            .mount(&v3_server)
            .await;
        let v3_base = crate::testing::loopback_fixture::endpoint(*v3_server.address(), false);
        let v3_client = mock_client_for_url(&v3_base, Some("refresh-token-v3")).await;
        let err = download_with_coordinator(
            &v3_client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"mxc://example.org/v3_401\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("v3 401 must not retry");
        assert_eq!(err, DownloadError::SessionInvalidated);
    }

    #[tokio::test]
    async fn blocks_302_redirect_without_contacting_target() {
        let target_server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"secret".to_vec()))
            .expect(0)
            .mount(&target_server)
            .await;

        let (server, client) = mock_v1_server_and_client(None).await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/redir"))
            .respond_with(
                ResponseTemplate::new(302)
                    .insert_header("location", format!("{}/stolen", target_server.uri())),
            )
            .expect(1)
            .mount(&server)
            .await;

        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);
        let err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new("\"mxc://example.org/redir\"".to_owned()),
                staging_dir: staging.path().to_path_buf(),
                client_id: "test-client".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                shutdown: CancellationToken::new(),
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("302 redirect must be blocked");
        assert_eq!(err, DownloadError::Network);
        assert!(staging_entries(staging.path()).is_empty());
    }

    #[tokio::test]
    async fn enforces_per_origin_cap_of_2_and_global_cap_of_4() {
        let (server, client) = mock_v1_server_and_client(None).await;

        let active_origin_a = Arc::new(AtomicUsize::new(0));
        let max_origin_a = Arc::new(AtomicUsize::new(0));
        let active_global = Arc::new(AtomicUsize::new(0));
        let max_global = Arc::new(AtomicUsize::new(0));

        // Mount delayed responses for origin-a (3 files) and origin-b (2 files).
        for (origin, count) in [("origin-a.example", 3), ("origin-b.example", 2)] {
            for idx in 0..count {
                let is_a = origin == "origin-a.example";
                let active_a = Arc::clone(&active_origin_a);
                let max_a = Arc::clone(&max_origin_a);
                let active_g = Arc::clone(&active_global);
                let max_g = Arc::clone(&max_global);
                Mock::given(method("GET"))
                    .and(path(format!(
                        "/_matrix/client/v1/media/download/{origin}/f{idx}"
                    )))
                    .respond_with(move |_req: &wiremock::Request| {
                        let g = active_g.fetch_add(1, Ordering::AcqRel) + 1;
                        max_g.fetch_max(g, Ordering::AcqRel);
                        if is_a {
                            let a = active_a.fetch_add(1, Ordering::AcqRel) + 1;
                            max_a.fetch_max(a, Ordering::AcqRel);
                        }
                        std::thread::sleep(Duration::from_millis(120));
                        if is_a {
                            active_a.fetch_sub(1, Ordering::AcqRel);
                        }
                        active_g.fetch_sub(1, Ordering::AcqRel);
                        ResponseTemplate::new(200).set_body_bytes(b"ok".to_vec())
                    })
                    .mount(&server)
                    .await;
            }
        }

        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        let mut tasks = Vec::new();
        for mxc in [
            "\"mxc://origin-a.example/f0\"",
            "\"mxc://origin-a.example/f1\"",
            "\"mxc://origin-a.example/f2\"",
            "\"mxc://origin-b.example/f0\"",
            "\"mxc://origin-b.example/f1\"",
        ] {
            let client = client.clone();
            let coordinator = Arc::clone(&coordinator);
            let staging_dir = staging.path().to_path_buf();
            tasks.push(tokio::spawn(async move {
                download_with_coordinator(
                    &client,
                    CancellationToken::new(),
                    MediaDownloadRequest {
                        download_id: Uuid::new_v4(),
                        source_json: Zeroizing::new(mxc.to_owned()),
                        staging_dir,
                        client_id: "test-client".to_owned(),
                        max_bytes: None,
                        resume_key: None,
                        discard_partial: false,
                        shutdown: CancellationToken::new(),
                        cancel: CancellationToken::new(),
                        progress: None,
                    },
                    &coordinator,
                )
                .await
            }));
        }

        for task in tasks {
            task.await
                .expect("task join")
                .expect("concurrent download should succeed");
        }

        assert!(
            max_origin_a.load(Ordering::Acquire) <= MAX_ORIGIN_ACTIVE_DOWNLOADS,
            "per-origin peak exceeded 2: {}",
            max_origin_a.load(Ordering::Acquire)
        );
        assert!(
            max_global.load(Ordering::Acquire) <= MAX_GLOBAL_ACTIVE_DOWNLOADS,
            "global peak exceeded 4: {}",
            max_global.load(Ordering::Acquire)
        );
    }

    #[tokio::test]
    async fn client_runtime_retirement_cancels_inflight_media_handle_download() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base, None).await;

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let mut req_buf = [0u8; 2048];
                let Ok(n) = peer.read(&mut req_buf).await else {
                    continue;
                };
                let req = String::from_utf8_lossy(&req_buf[..n]);
                if req.contains("/_matrix/client/versions") {
                    let body = r#"{"versions":["v1.11"]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = peer.write_all(resp.as_bytes()).await;
                } else {
                    let _ = peer
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\n\r\nstart")
                        .await;
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
            }
        });

        let data_dir = tempfile::tempdir().expect("data dir");
        let staging = tempfile::tempdir().expect("staging dir");
        let search = Arc::new(
            crate::search::SearchIndexService::open(
                data_dir.path().join("search").join("search-index.sqlite3"),
            )
            .expect("open search"),
        );
        let manager = crate::client::ClientManager::new(
            data_dir.path().to_path_buf(),
            Arc::new(crate::event_bus::EventBus::new()),
            search,
        )
        .expect("create manager");
        let runtime = manager
            .try_insert_session(Arc::new(crate::client::ClientSession::new(
                "retiring-client".to_owned(),
                client,
                None,
            )))
            .expect("insert session");
        let auth_client = manager
            .resolve_authenticated_client(Some("retiring-client"))
            .expect("resolve auth client");
        let media = auth_client.media();

        let (downloading_tx, downloading_rx) = tokio::sync::oneshot::channel::<()>();
        let downloading_tx = Arc::new(Mutex::new(Some(downloading_tx)));

        let download_task = tokio::spawn({
            let staging_dir = staging.path().to_path_buf();
            async move {
                media
                    .download_to_staged_file(MediaDownloadRequest {
                        download_id: Uuid::new_v4(),
                        source_json: Zeroizing::new("\"mxc://example.org/retire_me\"".to_owned()),
                        staging_dir,
                        client_id: "test-client".to_owned(),
                        max_bytes: None,
                        resume_key: None,
                        discard_partial: false,
                        shutdown: CancellationToken::new(),
                        cancel: CancellationToken::new(),
                        progress: Some(Arc::new(move |phase, _, _| {
                            if phase == MediaDownloadPhase::Downloading
                                && let Some(tx) = downloading_tx.lock().take()
                            {
                                let _ = tx.send(());
                            }
                        })),
                    })
                    .await
            }
        });

        timeout(Duration::from_secs(5), downloading_rx)
            .await
            .expect("wait for active download")
            .expect("signal");

        // Retiring the ClientRuntime cancels the in-flight MediaHandle download immediately!
        let _ = runtime.retire_observers();

        let failure = timeout(Duration::from_secs(5), download_task)
            .await
            .expect("download must cancel promptly on retirement")
            .expect("join")
            .expect_err("retired download must fail as cancelled");
        assert_eq!(failure.code, MediaDownloadErrorCode::Cancelled);
        assert!(staging_entries(staging.path()).is_empty());

        server.abort();
    }

    fn test_resume_key(tag: u8) -> String {
        format!("{tag:02x}").repeat(32)
    }

    #[tokio::test]
    async fn plain_resume_across_disconnect_with_206_if_range_and_remaining_disk_reservation() {
        const TOTAL_BYTES: usize = 256 * 1024;
        const SPLIT_AT: usize = 100_000;
        let payload: Vec<u8> = (0..TOTAL_BYTES)
            .map(|i| ((i * 29 + 7) % 251) as u8)
            .collect();
        let expected_sha256 = format_sha256_hex(&Sha256::digest(&payload));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base_url, None).await;

        let seen_range = Arc::new(Mutex::new(None::<String>));
        let seen_if_range = Arc::new(Mutex::new(None::<String>));
        let seen_range_srv = Arc::clone(&seen_range);
        let seen_if_range_srv = Arc::clone(&seen_if_range);
        let payload_srv = payload.clone();
        let attempt_counter = Arc::new(AtomicUsize::new(0));
        let attempt_srv = Arc::clone(&attempt_counter);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let mut req_buf = [0u8; 4096];
                let Ok(n) = peer.read(&mut req_buf).await else {
                    continue;
                };
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&req_buf[..n]);
                if req.contains("/_matrix/client/versions") {
                    let body = r#"{"versions":["v1.11"]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = peer.write_all(resp.as_bytes()).await;
                    continue;
                }
                if !req.contains("/media/download/") {
                    continue;
                }
                let attempt = attempt_srv.fetch_add(1, Ordering::AcqRel);
                if attempt == 0 {
                    // Send headers + first SPLIT_AT bytes, then abruptly close TCP!
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {TOTAL_BYTES}\r\nETag: \"plain-v1\"\r\nConnection: close\r\n\r\n"
                    );
                    let _ = peer.write_all(hdr.as_bytes()).await;
                    let _ = peer.write_all(&payload_srv[..SPLIT_AT]).await;
                    let _ = peer.shutdown().await;
                } else {
                    for line in req.lines() {
                        let lower = line.to_ascii_lowercase();
                        if let Some(val) = lower.strip_prefix("range:") {
                            *seen_range_srv.lock() = Some(val.trim().to_owned());
                        } else if line.to_ascii_lowercase().starts_with("if-range:") {
                            let (_, val) = line.split_once(':').expect("colon");
                            *seen_if_range_srv.lock() = Some(val.trim().to_owned());
                        }
                    }
                    let remaining = &payload_srv[SPLIT_AT..];
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes {SPLIT_AT}-{}/{TOTAL_BYTES}\r\nContent-Length: {}\r\nETag: \"plain-v1\"\r\nConnection: close\r\n\r\n",
                        TOTAL_BYTES - 1,
                        remaining.len()
                    );
                    let _ = peer.write_all(hdr.as_bytes()).await;
                    let _ = peer.write_all(remaining).await;
                    let _ = peer.shutdown().await;
                }
            }
        });

        let staging = tempfile::tempdir().expect("staging");
        let resume_key = test_resume_key(0xaa);
        let source_json = "\"mxc://example.org/plain_resume\"".to_owned();
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        let err = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-a".to_owned(),
                source_json: Zeroizing::new(source_json.clone()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(resume_key.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("truncated attempt 1 must fail");

        assert_eq!(err.error, DownloadError::Network);
        assert_eq!(
            err.resumable_progress,
            Some((SPLIT_AT as u64, Some(TOTAL_BYTES as u64)))
        );

        let part_path = staging.path().join(resumable_part_filename(&resume_key));
        let meta_path = staging.path().join(resumable_meta_filename(&resume_key));
        assert_eq!(
            fs::metadata(&part_path).expect("part").len(),
            SPLIT_AT as u64
        );
        let raw_meta = fs::read_to_string(&meta_path).expect("read meta");
        assert!(!raw_meta.contains("mxc://"), "meta must never contain URL");
        assert!(
            !raw_meta.contains("source_json") && !raw_meta.contains("sourceJson"),
            "meta must never contain sourceJson"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&meta_path)
                    .expect("meta perm")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        // list_resumable_downloads enforces account scoping.
        let listed = list_resumable_downloads(staging.path(), "acct-a").expect("list for acct-a");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].resume_key, resume_key);
        assert_eq!(listed[0].bytes_received, SPLIT_AT as u64);
        assert_eq!(listed[0].total_bytes, Some(TOTAL_BYTES as u64));
        assert!(
            list_resumable_downloads(staging.path(), "acct-b")
                .expect("list for acct-b")
                .is_empty()
        );

        // Resume with tight disk space that fits ONLY remaining `T - N` bytes (NOT full `T`)!
        let reserve = 1024 * 1024;
        let remaining_bytes = (TOTAL_BYTES - SPLIT_AT) as u64;
        let tight_available = reserve + remaining_bytes + 4096;
        assert!(
            tight_available < reserve + TOTAL_BYTES as u64,
            "tight space must be less than reserve + full file size"
        );
        let tight_coord = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            free_disk_reserve_bytes: reserve,
            disk_space_fn: Arc::new(move |_| Ok(tight_available)),
            ..DownloadConfig::default()
        }));

        let observed_downloading_starts = Arc::new(Mutex::new(Vec::<u64>::new()));
        let observed_cb = Arc::clone(&observed_downloading_starts);
        let completed = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-a".to_owned(),
                source_json: Zeroizing::new(source_json),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(resume_key.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: Some(Arc::new(move |phase, bytes, _| {
                    if phase == MediaDownloadPhase::Downloading {
                        observed_cb.lock().push(bytes);
                    }
                })),
            },
            &tight_coord,
        )
        .await
        .expect("resume should succeed within remaining T - N reservation");

        assert_eq!(
            seen_range.lock().as_deref(),
            Some(format!("bytes={SPLIT_AT}-").as_str())
        );
        assert_eq!(seen_if_range.lock().as_deref(), Some("\"plain-v1\""));
        assert_eq!(
            observed_downloading_starts.lock().first().copied(),
            Some(SPLIT_AT as u64)
        );
        assert_eq!(completed.size, TOTAL_BYTES as u64);
        assert_eq!(completed.sha256, expected_sha256);
        assert_eq!(
            fs::read(staging.path().join(&completed.staged_filename)).expect("read verified"),
            payload
        );
        assert!(!part_path.exists());
        assert!(!meta_path.exists());
        assert_eq!(
            staging_entries(staging.path()),
            vec![completed.staged_filename]
        );

        server.abort();
    }

    #[tokio::test]
    async fn e2ee_v2_1x_disk_resume_at_non_16_byte_aligned_offset_and_tampered_part_fails_at_eof() {
        // 1. Direct V2StreamDecryptor parity with AttachmentEncryptor across non-aligned split offsets.
        let sample_plain: Vec<u8> = (0..131_093).map(|i| ((i * 53 + 11) % 253) as u8).collect();
        let (sample_ct, sample_src) = encrypt_blob(&sample_plain, "mxc://example.org/direct_v2");
        let MediaSource::Encrypted(sample_enc) =
            serde_json::from_str::<MediaSource>(&sample_src).expect("parse enc")
        else {
            panic!("expected encrypted");
        };

        for split in [1usize, 15, 16, 17, 65_537, 100_013] {
            let mut dec = V2StreamDecryptor::new(&sample_enc).expect("new decryptor");
            let mut prefix_copy = sample_plain[..split].to_vec();
            dec.replay_plaintext_prefix(&mut prefix_copy);
            assert_eq!(
                prefix_copy.as_slice(),
                &sample_ct[..split],
                "replayed prefix must recover exact ciphertext at split={split}"
            );
            let mut tail = sample_ct[split..].to_vec();
            dec.decrypt_ciphertext_in_place(&mut tail);
            assert_eq!(
                tail.as_slice(),
                &sample_plain[split..],
                "decrypted tail must match plaintext at split={split}"
            );
            dec.verify().expect("ciphertext sha256 must match");
        }

        // 2. Full HTTP E2EE resume at non-16-byte-aligned offset N = 100_013 (N % 16 == 13).
        let plaintext: Vec<u8> = (0..300_037).map(|i| ((i * 41 + 3) % 251) as u8).collect();
        let expected_sha256 = format_sha256_hex(&Sha256::digest(&plaintext));
        let (ciphertext, source_json) = encrypt_blob(&plaintext, "mxc://example.org/e2ee_resume");
        let total_len = ciphertext.len();
        const NON_ALIGNED_SPLIT: usize = 100_013;
        assert_ne!(NON_ALIGNED_SPLIT % 16, 0);

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base_url, None).await;
        let ct_srv = ciphertext.clone();
        let attempt = Arc::new(AtomicUsize::new(0));
        let attempt_srv = Arc::clone(&attempt);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let ct = ct_srv.clone();
                let att = Arc::clone(&attempt_srv);
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 4096];
                    let Ok(n) = peer.read(&mut req_buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    if req.contains("/_matrix/client/versions") {
                        let body = r#"{"versions":["v1.11"]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = peer.write_all(resp.as_bytes()).await;
                        return;
                    }
                    if !req.contains("/media/download/") {
                        return;
                    }
                    let has_range = req.to_ascii_lowercase().contains("range:");
                    let _ = att.fetch_add(1, Ordering::AcqRel);
                    if !has_range {
                        // Drop after NON_ALIGNED_SPLIT ciphertext bytes.
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nETag: \"enc-v1\"\r\nConnection: close\r\n\r\n",
                            ct.len()
                        );
                        let _ = peer.write_all(hdr.as_bytes()).await;
                        let _ = peer.write_all(&ct[..NON_ALIGNED_SPLIT]).await;
                        let _ = peer.shutdown().await;
                    } else {
                        // Serve remaining tail via 206.
                        let rem = &ct[NON_ALIGNED_SPLIT..];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {NON_ALIGNED_SPLIT}-{}/{}\r\nContent-Length: {}\r\nETag: \"enc-v1\"\r\nConnection: close\r\n\r\n",
                            ct.len() - 1,
                            ct.len(),
                            rem.len()
                        );
                        let _ = peer.write_all(hdr.as_bytes()).await;
                        let _ = peer.write_all(rem).await;
                        let _ = peer.shutdown().await;
                    }
                });
            }
        });

        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);
        let resume_key = test_resume_key(0xbb);

        // Attempt 1 disconnects at NON_ALIGNED_SPLIT.
        let err1 = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-e2ee".to_owned(),
                source_json: Zeroizing::new(source_json.clone()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(resume_key.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("attempt 1 must disconnect");
        assert_eq!(err1.error, DownloadError::Network);
        assert_eq!(
            err1.resumable_progress,
            Some((NON_ALIGNED_SPLIT as u64, Some(total_len as u64)))
        );

        // Verify .meta.json stores ZERO key material and staging has only 1x .part + .meta.json.
        let meta_raw =
            fs::read_to_string(staging.path().join(resumable_meta_filename(&resume_key)))
                .expect("read meta");
        assert!(!meta_raw.contains("\"k\""));
        assert!(!meta_raw.contains("\"iv\""));
        assert!(!meta_raw.contains("A256CTR"));
        assert!(!meta_raw.contains("mxc://"));
        let entries = staging_entries(staging.path());
        assert_eq!(entries.len(), 2);

        // Attempt 2 resumes cleanly and produces byte-exact plaintext + SHA-256.
        let completed = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-e2ee".to_owned(),
                source_json: Zeroizing::new(source_json.clone()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(resume_key.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("E2EE resume at non-16-byte-aligned offset should succeed");
        assert_eq!(completed.size, plaintext.len() as u64);
        assert_eq!(completed.sha256, expected_sha256);
        assert_eq!(
            fs::read(staging.path().join(&completed.staged_filename)).expect("read verified"),
            plaintext
        );
        let _ = fs::remove_file(staging.path().join(&completed.staged_filename));

        // 3. Tampered `.part` in prefix 0..N is detected at EOF as IntegrityMismatch and deleted!
        let tamper_key = test_resume_key(0xcc);
        let err_disc = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-e2ee".to_owned(),
                source_json: Zeroizing::new(source_json.clone()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(tamper_key.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("first attempt disconnects");
        assert_eq!(err_disc.error, DownloadError::Network);

        // Corrupt 1 byte inside `0..N` on disk while preserving exact length.
        let tamper_part = staging.path().join(resumable_part_filename(&tamper_key));
        let mut bytes_on_disk = fs::read(&tamper_part).expect("read part");
        bytes_on_disk[4099] ^= 0x01;
        fs::write(&tamper_part, &bytes_on_disk).expect("write tampered part");

        let tamper_err = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-e2ee".to_owned(),
                source_json: Zeroizing::new(source_json),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(tamper_key.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("tampered prefix must fail at EOF");
        assert_eq!(tamper_err.error, DownloadError::IntegrityMismatch);
        assert_eq!(tamper_err.resumable_progress, None);
        assert!(
            staging_entries(staging.path()).is_empty(),
            "tampered partial and meta must be deleted immediately"
        );

        server.abort();
    }

    #[tokio::test]
    async fn resumable_200_server_changed_fallback_and_missing_validator_handling() {
        let (server, client) = mock_v1_server_and_client(None).await;
        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        // Seed an existing E2EE partial with old ETag `"v1"`, then have the server respond 200 OK
        // (simulating If-Range mismatch / resource changed) with a brand-new encrypted payload.
        let new_plain = b"brand-new-file-after-resource-changed-on-server".to_vec();
        let (new_ct, source_json) = encrypt_blob(&new_plain, "mxc://example.org/changed_res");
        let source_hash = format_sha256_hex(&Sha256::digest(source_json.as_bytes()));
        let resume_key = test_resume_key(0xdd);

        fs::write(
            staging.path().join(resumable_part_filename(&resume_key)),
            b"stale-prefix-bytes",
        )
        .expect("seed stale part");
        let stale_meta = ResumablePartialMeta {
            version: RESUME_META_VERSION,
            resume_key: resume_key.clone(),
            client_id: "acct-1".to_owned(),
            source_hash,
            encrypted: true,
            bytes_written: 18,
            total_bytes: Some(1000),
            etag: Some("\"v1\"".to_owned()),
            last_modified: None,
            content_type: Some("application/octet-stream".to_owned()),
            updated_at_ms: now_epoch_ms(),
        };
        atomic_write_resumable_meta(
            staging.path(),
            &staging.path().join(resumable_meta_filename(&resume_key)),
            &stale_meta,
        )
        .expect("seed stale meta");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/changed_res",
            ))
            .and(header("range", "bytes=18-"))
            .and(header("if-range", "\"v1\""))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("etag", "\"v2\"")
                    .set_body_bytes(new_ct),
            )
            .expect(1)
            .mount(&server)
            .await;

        let completed = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-1".to_owned(),
                source_json: Zeroizing::new(source_json),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(resume_key.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("200 fallback should truncate .part, reset decryptor, and succeed");
        assert_eq!(
            fs::read(staging.path().join(&completed.staged_filename)).expect("read verified"),
            new_plain
        );
        assert_eq!(
            completed.sha256,
            format_sha256_hex(&Sha256::digest(&new_plain))
        );
        let _ = fs::remove_file(staging.path().join(&completed.staged_filename));

        // Verify weak ETag prefers Last-Modified, and missing both returns None.
        assert_eq!(
            select_if_range_validator(Some("W/\"weak\""), Some("Wed, 21 Oct 2026 07:28:00 GMT")),
            Some("Wed, 21 Oct 2026 07:28:00 GMT")
        );
        assert_eq!(select_if_range_validator(Some("W/\"weak\""), None), None);
        assert_eq!(
            select_if_range_validator(Some("\"strong\""), Some("Wed, 21 Oct 2026 07:28:00 GMT")),
            Some("\"strong\"")
        );
    }

    #[tokio::test]
    async fn resumable_416_complete_on_disk_and_mismatched_416_restart() {
        let (server, client) = mock_v1_server_and_client(None).await;
        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        // 1. E2EE complete-on-disk: server returns 416 with `bytes */N` where `N == part.len()`.
        let plaintext = b"already-completely-decrypted-on-disk-e2ee-payload!".to_vec();
        let (_ciphertext, source_json) = encrypt_blob(&plaintext, "mxc://example.org/done_416");
        let source_hash = format_sha256_hex(&Sha256::digest(source_json.as_bytes()));
        let key_ok = test_resume_key(0x11);

        fs::write(
            staging.path().join(resumable_part_filename(&key_ok)),
            &plaintext,
        )
        .expect("write full part");
        let meta_ok = ResumablePartialMeta {
            version: RESUME_META_VERSION,
            resume_key: key_ok.clone(),
            client_id: "acct-1".to_owned(),
            source_hash: source_hash.clone(),
            encrypted: true,
            bytes_written: plaintext.len() as u64,
            total_bytes: Some(plaintext.len() as u64),
            etag: Some("\"done-etag\"".to_owned()),
            last_modified: None,
            content_type: Some("video/mp4".to_owned()),
            updated_at_ms: now_epoch_ms(),
        };
        atomic_write_resumable_meta(
            staging.path(),
            &staging.path().join(resumable_meta_filename(&key_ok)),
            &meta_ok,
        )
        .expect("write meta");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/done_416",
            ))
            .and(header(
                "range",
                format!("bytes={}-", plaintext.len()).as_str(),
            ))
            .respond_with(
                ResponseTemplate::new(416)
                    .insert_header("content-range", format!("bytes */{}", plaintext.len())),
            )
            .expect(1)
            .mount(&server)
            .await;

        let completed = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-1".to_owned(),
                source_json: Zeroizing::new(source_json),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(key_ok.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("416 with T == N should verify E2EE hash and promote to .verified");
        assert_eq!(completed.size, plaintext.len() as u64);
        assert_eq!(
            completed.sha256,
            format_sha256_hex(&Sha256::digest(&plaintext))
        );
        assert_eq!(completed.content_type.as_deref(), Some("video/mp4"));
        assert_eq!(
            fs::read(staging.path().join(&completed.staged_filename)).expect("read"),
            plaintext
        );
        let _ = fs::remove_file(staging.path().join(&completed.staged_filename));
        assert!(staging_entries(staging.path()).is_empty());

        // 2. Mismatched 416 (`T != N`) truncates and restarts cleanly from 0.
        let fresh_payload = b"fresh-after-416-mismatch".to_vec();
        let src_plain = "\"mxc://example.org/mismatch_416\"".to_owned();
        let key_mismatch = test_resume_key(0x22);
        fs::write(
            staging.path().join(resumable_part_filename(&key_mismatch)),
            vec![0x99u8; 500],
        )
        .expect("write oversized part");
        let meta_mismatch = ResumablePartialMeta {
            version: RESUME_META_VERSION,
            resume_key: key_mismatch.clone(),
            client_id: "acct-1".to_owned(),
            source_hash: format_sha256_hex(&Sha256::digest(src_plain.as_bytes())),
            encrypted: false,
            bytes_written: 500,
            total_bytes: Some(1000),
            etag: Some("\"old-etag\"".to_owned()),
            last_modified: None,
            content_type: None,
            updated_at_ms: now_epoch_ms(),
        };
        atomic_write_resumable_meta(
            staging.path(),
            &staging.path().join(resumable_meta_filename(&key_mismatch)),
            &meta_mismatch,
        )
        .expect("write mismatch meta");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/mismatch_416",
            ))
            .and(header("range", "bytes=500-"))
            .respond_with(
                ResponseTemplate::new(416)
                    .insert_header("content-range", format!("bytes */{}", fresh_payload.len())),
            )
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/mismatch_416",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(fresh_payload.clone()))
            .expect(1)
            .mount(&server)
            .await;

        let restarted = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-1".to_owned(),
                source_json: Zeroizing::new(src_plain),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(key_mismatch),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("mismatched 416 must restart cleanly from 0");
        assert_eq!(restarted.size, fresh_payload.len() as u64);
        assert_eq!(
            fs::read(staging.path().join(&restarted.staged_filename)).expect("read"),
            fresh_payload
        );
    }

    #[tokio::test]
    async fn resumable_retention_vs_deletion_and_list_discard_purge_helpers() {
        let (server, client) = mock_v1_server_and_client(None).await;
        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        let seed_partial = |key: &str, client_id: &str, src: &str, updated_at_ms: u64| {
            let data = b"partial-data-1234";
            fs::write(staging.path().join(resumable_part_filename(key)), data).expect("write part");
            let meta = ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: key.to_owned(),
                client_id: client_id.to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(src.as_bytes())),
                encrypted: false,
                bytes_written: data.len() as u64,
                total_bytes: Some(1000),
                etag: Some("\"etag-keep\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms,
            };
            atomic_write_resumable_meta(
                staging.path(),
                &staging.path().join(resumable_meta_filename(key)),
                &meta,
            )
            .expect("write meta");
        };

        // 1. Recoverable 429 on resume keeps existing partial and reports resumable=true + retry_after_ms.
        let k_rate = test_resume_key(0x31);
        let src_rate = "\"mxc://example.org/rate_429\"";
        seed_partial(&k_rate, "acct-a", src_rate, now_epoch_ms());
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/rate_429",
            ))
            .respond_with(ResponseTemplate::new(429).set_body_json(json!({
                "errcode": "M_LIMIT_EXCEEDED",
                "retry_after_ms": 2500
            })))
            .expect(1)
            .mount(&server)
            .await;

        let rate_err = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-a".to_owned(),
                source_json: Zeroizing::new(src_rate.to_owned()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(k_rate.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("429 must fail");
        assert_eq!(
            rate_err.error,
            DownloadError::RateLimited {
                retry_after_ms: Some(2500)
            }
        );
        assert_eq!(rate_err.resumable_progress, Some((17, Some(1000))));
        assert!(
            staging
                .path()
                .join(resumable_part_filename(&k_rate))
                .exists()
        );

        // 2. Permanent 404 on resume deletes partial immediately.
        let k_404 = test_resume_key(0x32);
        let src_404 = "\"mxc://example.org/gone_404\"";
        seed_partial(&k_404, "acct-a", src_404, now_epoch_ms());
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/gone_404",
            ))
            .respond_with(ResponseTemplate::new(404))
            .expect(1)
            .mount(&server)
            .await;

        let err_404 = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-a".to_owned(),
                source_json: Zeroizing::new(src_404.to_owned()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(k_404.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("404 must fail");
        assert_eq!(err_404.error, DownloadError::NotFound);
        assert_eq!(err_404.resumable_progress, None);
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_404))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&k_404))
                .exists()
        );

        // 3. discard_partial=true wipes existing partial and downloads fresh without Range.
        let k_disc = test_resume_key(0x33);
        let src_disc = "\"mxc://example.org/discard_me\"";
        seed_partial(&k_disc, "acct-a", src_disc, now_epoch_ms());
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/discard_me",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"fresh-full".to_vec()))
            .expect(1)
            .mount(&server)
            .await;
        let done = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-a".to_owned(),
                source_json: Zeroizing::new(src_disc.to_owned()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(k_disc),
                discard_partial: true,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("discard_partial fresh download succeeds");
        assert_eq!(done.size, 10);
        let _ = fs::remove_file(staging.path().join(&done.staged_filename));

        // 4. list / discard / purge enforce strict multi-account isolation.
        let k_a2 = test_resume_key(0x34);
        let k_b1 = test_resume_key(0x35);
        seed_partial(&k_a2, "acct-a", "\"mxc://example.org/a2\"", now_epoch_ms());
        seed_partial(&k_b1, "acct-b", "\"mxc://example.org/b1\"", now_epoch_ms());

        assert_eq!(
            list_resumable_downloads(staging.path(), "acct-a")
                .expect("list a")
                .len(),
            2
        );
        assert_eq!(
            list_resumable_downloads(staging.path(), "acct-b")
                .expect("list b")
                .len(),
            1
        );
        // acct-a cannot discard acct-b's partial.
        assert!(
            !discard_resumable_download(staging.path(), "acct-a", &k_b1).expect("cross discard")
        );
        assert!(staging.path().join(resumable_part_filename(&k_b1)).exists());
        // acct-a discards its own k_a2.
        assert!(discard_resumable_download(staging.path(), "acct-a", &k_a2).expect("own discard"));
        assert!(!discard_resumable_download(staging.path(), "acct-a", &k_a2).expect("idempotent"));
        // Purge remaining acct-a partial (k_rate) without touching acct-b.
        assert_eq!(
            purge_account_download_partials(staging.path(), "acct-a").expect("purge a"),
            1
        );
        assert!(
            list_resumable_downloads(staging.path(), "acct-a")
                .expect("list a empty")
                .is_empty()
        );
        assert_eq!(
            list_resumable_downloads(staging.path(), "acct-b")
                .expect("list b intact")
                .len(),
            1
        );

        // 5. Sidecar shutdown retains resumable partial while explicit cancel & retired delete it.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let stall_base =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let stall_client = mock_client_for_url(&stall_base, None).await;
        let stall_server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let Ok(n) = peer.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.contains("/_matrix/client/versions") {
                        let body = r#"{"versions":["v1.11"]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = peer.write_all(resp.as_bytes()).await;
                    } else {
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\nETag: \"stall-v1\"\r\n\r\n",
                            )
                            .await;
                        let _ = peer.write_all(&vec![0x55u8; 8192]).await;
                        tokio::time::sleep(Duration::from_secs(60)).await;
                    }
                });
            }
        });

        let shutdown_key = test_resume_key(0x36);
        let shutdown_tok = CancellationToken::new();
        let shutdown_trigger = shutdown_tok.clone();
        let (dl_tx, dl_rx) = tokio::sync::oneshot::channel::<()>();
        let dl_tx = Arc::new(Mutex::new(Some(dl_tx)));
        tokio::spawn(async move {
            if dl_rx.await.is_ok() {
                tokio::time::sleep(Duration::from_millis(80)).await;
                shutdown_trigger.cancel();
            }
        });
        let shutdown_err = timeout(
            Duration::from_secs(5),
            download_with_coordinator_detail(
                &stall_client,
                CancellationToken::new(),
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    client_id: "acct-s".to_owned(),
                    source_json: Zeroizing::new("\"mxc://example.org/stall_shutdown\"".to_owned()),
                    staging_dir: staging.path().to_path_buf(),
                    max_bytes: None,
                    resume_key: Some(shutdown_key.clone()),
                    discard_partial: false,
                    cancel: CancellationToken::new(),
                    shutdown: shutdown_tok,
                    progress: Some(Arc::new(move |phase, _, _| {
                        if phase == MediaDownloadPhase::Downloading
                            && let Some(tx) = dl_tx.lock().take()
                        {
                            let _ = tx.send(());
                        }
                    })),
                },
                &coordinator,
            ),
        )
        .await
        .expect("shutdown prompt")
        .expect_err("shutdown interrupts");
        assert_eq!(shutdown_err.error, DownloadError::ShutdownInterrupted);
        assert_eq!(
            shutdown_err.resumable_progress,
            Some((8192, Some(1_048_576)))
        );
        assert!(
            staging
                .path()
                .join(resumable_part_filename(&shutdown_key))
                .exists()
        );
        assert!(
            staging
                .path()
                .join(resumable_meta_filename(&shutdown_key))
                .exists()
        );

        // Explicit cancel deletes the partial immediately.
        let cancel_tok = CancellationToken::new();
        let cancel_trigger = cancel_tok.clone();
        let (dl2_tx, dl2_rx) = tokio::sync::oneshot::channel::<()>();
        let dl2_tx = Arc::new(Mutex::new(Some(dl2_tx)));
        tokio::spawn(async move {
            if dl2_rx.await.is_ok() {
                tokio::time::sleep(Duration::from_millis(80)).await;
                cancel_trigger.cancel();
            }
        });
        let cancel_key = test_resume_key(0x37);
        let cancel_err = timeout(
            Duration::from_secs(5),
            download_with_coordinator_detail(
                &stall_client,
                CancellationToken::new(),
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    client_id: "acct-s".to_owned(),
                    source_json: Zeroizing::new("\"mxc://example.org/stall_cancel\"".to_owned()),
                    staging_dir: staging.path().to_path_buf(),
                    max_bytes: None,
                    resume_key: Some(cancel_key.clone()),
                    discard_partial: false,
                    cancel: cancel_tok,
                    shutdown: CancellationToken::new(),
                    progress: Some(Arc::new(move |phase, _, _| {
                        if phase == MediaDownloadPhase::Downloading
                            && let Some(tx) = dl2_tx.lock().take()
                        {
                            let _ = tx.send(());
                        }
                    })),
                },
                &coordinator,
            ),
        )
        .await
        .expect("cancel prompt")
        .expect_err("explicit cancel");
        assert_eq!(cancel_err.error, DownloadError::Cancelled);
        assert_eq!(cancel_err.resumable_progress, None);
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&cancel_key))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&cancel_key))
                .exists()
        );

        // Retired token also deletes the partial immediately.
        let retired_tok = CancellationToken::new();
        let retired_trigger = retired_tok.clone();
        let (dl3_tx, dl3_rx) = tokio::sync::oneshot::channel::<()>();
        let dl3_tx = Arc::new(Mutex::new(Some(dl3_tx)));
        tokio::spawn(async move {
            if dl3_rx.await.is_ok() {
                tokio::time::sleep(Duration::from_millis(80)).await;
                retired_trigger.cancel();
            }
        });
        let retired_key = test_resume_key(0x38);
        let retired_err = timeout(
            Duration::from_secs(5),
            download_with_coordinator_detail(
                &stall_client,
                retired_tok,
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    client_id: "acct-s".to_owned(),
                    source_json: Zeroizing::new("\"mxc://example.org/stall_retire\"".to_owned()),
                    staging_dir: staging.path().to_path_buf(),
                    max_bytes: None,
                    resume_key: Some(retired_key.clone()),
                    discard_partial: false,
                    cancel: CancellationToken::new(),
                    shutdown: CancellationToken::new(),
                    progress: Some(Arc::new(move |phase, _, _| {
                        if phase == MediaDownloadPhase::Downloading
                            && let Some(tx) = dl3_tx.lock().take()
                        {
                            let _ = tx.send(());
                        }
                    })),
                },
                &coordinator,
            ),
        )
        .await
        .expect("retire prompt")
        .expect_err("retire cancels");
        assert_eq!(retired_err.error, DownloadError::Cancelled);
        assert_eq!(retired_err.resumable_progress, None);
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&retired_key))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&retired_key))
                .exists()
        );

        stall_server.abort();
    }

    #[tokio::test]
    async fn pre_stream_206_total_mismatch_and_200_fallback_failures_never_report_resumable() {
        let (server, client) = mock_v1_server_and_client(None).await;
        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        let seed_partial = |key: &str, src: &str| {
            let data = vec![0x41u8; 100];
            fs::write(staging.path().join(resumable_part_filename(key)), &data)
                .expect("write part");
            let meta = ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: key.to_owned(),
                client_id: "acct-pre".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(src.as_bytes())),
                encrypted: false,
                bytes_written: 100,
                total_bytes: Some(1000),
                etag: Some("\"etag-v1\"".to_owned()),
                last_modified: None,
                content_type: Some("application/octet-stream".to_owned()),
                updated_at_ms: now_epoch_ms(),
            };
            atomic_write_resumable_meta(
                staging.path(),
                &staging.path().join(resumable_meta_filename(key)),
                &meta,
            )
            .expect("write meta");
        };

        // 1. 206 with mismatched Content-Range total cleans up partial and must NOT report resumable=true.
        let k_206 = test_resume_key(0x51);
        let src_206 = "\"mxc://example.org/mismatch_206_total\"";
        seed_partial(&k_206, src_206);
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/mismatch_206_total",
            ))
            .and(header("range", "bytes=100-"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-range", "bytes 100-1999/2000")
                    .insert_header("content-length", "1900")
                    .set_body_bytes(vec![0x42u8; 1900]),
            )
            .expect(1)
            .mount(&server)
            .await;

        let err_206 = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-pre".to_owned(),
                source_json: Zeroizing::new(src_206.to_owned()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(k_206.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("206 total mismatch must fail");
        assert_eq!(err_206.error, DownloadError::Network);
        assert_eq!(err_206.resumable_progress, None);
        assert_eq!(MediaDownloadFailure::from_detail(err_206).resumable, None);
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_206))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&k_206))
                .exists()
        );

        // 2. 200 OK fallback failing on DiskFull cleans up stale partial and must NOT report resumable=true.
        let k_200_disk = test_resume_key(0x52);
        let src_200_disk = "\"mxc://example.org/fallback_200_diskfull\"";
        seed_partial(&k_200_disk, src_200_disk);
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/fallback_200_diskfull",
            ))
            .and(header("range", "bytes=100-"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![0x43u8; 4096]))
            .expect(1)
            .mount(&server)
            .await;

        let reserve = 1024 * 1024;
        let tight_coord = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            free_disk_reserve_bytes: reserve,
            disk_space_fn: Arc::new(move |_| Ok(reserve + 500)),
            ..DownloadConfig::default()
        }));
        let err_200_disk = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-pre".to_owned(),
                source_json: Zeroizing::new(src_200_disk.to_owned()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(k_200_disk.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &tight_coord,
        )
        .await
        .expect_err("200 fallback exceeding free space must fail with DiskFull");
        assert_eq!(err_200_disk.error, DownloadError::DiskFull);
        assert_eq!(err_200_disk.resumable_progress, None);
        assert_eq!(
            MediaDownloadFailure::from_detail(err_200_disk).resumable,
            None
        );
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_200_disk))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&k_200_disk))
                .exists()
        );

        // 3. 200 OK fallback failing on bad Content-Encoding cleans up stale partial and must NOT report resumable=true.
        let k_200_enc = test_resume_key(0x53);
        let src_200_enc = "\"mxc://example.org/fallback_200_gzip\"";
        seed_partial(&k_200_enc, src_200_enc);
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/fallback_200_gzip",
            ))
            .and(header("range", "bytes=100-"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-encoding", "gzip")
                    .set_body_bytes(b"compressed".to_vec()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let err_200_enc = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-pre".to_owned(),
                source_json: Zeroizing::new(src_200_enc.to_owned()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(k_200_enc.clone()),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("200 fallback with gzip encoding must fail");
        assert_eq!(err_200_enc.error, DownloadError::Network);
        assert_eq!(err_200_enc.resumable_progress, None);
        assert_eq!(
            MediaDownloadFailure::from_detail(err_200_enc).resumable,
            None
        );
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_200_enc))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&k_200_enc))
                .exists()
        );
    }

    #[tokio::test]
    async fn resumable_416_shrunk_unencrypted_partial_restarts_from_zero_instead_of_finalizing() {
        let (server, client) = mock_v1_server_and_client(None).await;
        let staging = tempfile::tempdir().expect("staging");
        let coordinator = test_coordinator_with_space(10 * 1024 * 1024 * 1024);

        // 1. Plain partial (500 / 1000) receives 416 `bytes */500` (server shrank resource while
        //    ignoring If-Range) -> MUST clean up and restart from byte 0 instead of promoting stale bytes.
        let stale_bytes = vec![0x53u8; 500];
        let fresh_bytes = vec![0x46u8; 500];
        let src_shrunk = "\"mxc://example.org/plain_416_shrunk\"";
        let key_shrunk = test_resume_key(0x61);
        fs::write(
            staging.path().join(resumable_part_filename(&key_shrunk)),
            &stale_bytes,
        )
        .expect("write stale part");
        atomic_write_resumable_meta(
            staging.path(),
            &staging.path().join(resumable_meta_filename(&key_shrunk)),
            &ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: key_shrunk.clone(),
                client_id: "acct-416".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(src_shrunk.as_bytes())),
                encrypted: false,
                bytes_written: 500,
                total_bytes: Some(1000),
                etag: Some("\"v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: now_epoch_ms(),
            },
        )
        .expect("write shrunk meta");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/plain_416_shrunk",
            ))
            .and(header("range", "bytes=500-"))
            .respond_with(ResponseTemplate::new(416).insert_header("content-range", "bytes */500"))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/plain_416_shrunk",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(fresh_bytes.clone()))
            .expect(1)
            .mount(&server)
            .await;

        let done_shrunk = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-416".to_owned(),
                source_json: Zeroizing::new(src_shrunk.to_owned()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(key_shrunk),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("shrunk plain 416 must restart from 0");
        assert_eq!(
            fs::read(staging.path().join(&done_shrunk.staged_filename)).expect("read"),
            fresh_bytes
        );
        let _ = fs::remove_file(staging.path().join(&done_shrunk.staged_filename));

        // 2. Plain partial with unknown total (`total_bytes: None`) receiving 416 `bytes */500`
        //    also restarts from 0 rather than promoting an unverified partial.
        let fresh_unknown = vec![0x55u8; 500];
        let src_unknown = "\"mxc://example.org/plain_416_unknown\"";
        let key_unknown = test_resume_key(0x62);
        fs::write(
            staging.path().join(resumable_part_filename(&key_unknown)),
            &stale_bytes,
        )
        .expect("write part");
        atomic_write_resumable_meta(
            staging.path(),
            &staging.path().join(resumable_meta_filename(&key_unknown)),
            &ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: key_unknown.clone(),
                client_id: "acct-416".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(src_unknown.as_bytes())),
                encrypted: false,
                bytes_written: 500,
                total_bytes: None,
                etag: Some("\"v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: now_epoch_ms(),
            },
        )
        .expect("write unknown meta");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/plain_416_unknown",
            ))
            .and(header("range", "bytes=500-"))
            .respond_with(ResponseTemplate::new(416).insert_header("content-range", "bytes */500"))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/plain_416_unknown",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(fresh_unknown.clone()))
            .expect(1)
            .mount(&server)
            .await;

        let done_unknown = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-416".to_owned(),
                source_json: Zeroizing::new(src_unknown.to_owned()),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(key_unknown),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("plain 416 with unknown previous total must restart from 0");
        assert_eq!(
            fs::read(staging.path().join(&done_unknown.staged_filename)).expect("read"),
            fresh_unknown
        );
        let _ = fs::remove_file(staging.path().join(&done_unknown.staged_filename));

        // 3. E2EE partial with `total_bytes: None` still verifies ciphertext SHA-256 and finalizes!
        let enc_plain = b"e2ee-complete-with-unknown-previous-total-verified-by-sha256".to_vec();
        let (_ct, src_e2ee) = encrypt_blob(&enc_plain, "mxc://example.org/e2ee_416_unknown");
        let key_e2ee = test_resume_key(0x63);
        fs::write(
            staging.path().join(resumable_part_filename(&key_e2ee)),
            &enc_plain,
        )
        .expect("write e2ee part");
        atomic_write_resumable_meta(
            staging.path(),
            &staging.path().join(resumable_meta_filename(&key_e2ee)),
            &ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: key_e2ee.clone(),
                client_id: "acct-416".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(src_e2ee.as_bytes())),
                encrypted: true,
                bytes_written: enc_plain.len() as u64,
                total_bytes: None,
                etag: Some("\"enc-v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: now_epoch_ms(),
            },
        )
        .expect("write e2ee meta");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/e2ee_416_unknown",
            ))
            .and(header(
                "range",
                format!("bytes={}-", enc_plain.len()).as_str(),
            ))
            .respond_with(
                ResponseTemplate::new(416)
                    .insert_header("content-range", format!("bytes */{}", enc_plain.len())),
            )
            .expect(1)
            .mount(&server)
            .await;

        let done_e2ee = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-416".to_owned(),
                source_json: Zeroizing::new(src_e2ee),
                staging_dir: staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: Some(key_e2ee),
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect("E2EE 416 with total_bytes=None must verify SHA-256 and finalize");
        assert_eq!(
            fs::read(staging.path().join(&done_e2ee.staged_filename)).expect("read"),
            enc_plain
        );
    }

    #[tokio::test]
    async fn resumable_prefix_replay_emits_verifying_and_does_not_trip_throughput_window() {
        const PREFIX_LEN: usize = 64 * 1024;
        const TAIL_LEN: usize = 64 * 1024;
        const TOTAL_LEN: usize = PREFIX_LEN + TAIL_LEN;
        let payload: Vec<u8> = (0..TOTAL_LEN).map(|i| ((i * 37 + 9) % 251) as u8).collect();
        let expected_sha = format_sha256_hex(&Sha256::digest(&payload));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base_url, None).await;

        let staging = tempfile::tempdir().expect("staging");
        let part_to_corrupt = staging
            .path()
            .join(resumable_part_filename(&test_resume_key(0x72)));
        let tail_srv = payload[PREFIX_LEN..].to_vec();
        let corrupt_path_srv = part_to_corrupt.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let tail = tail_srv.clone();
                let corrupt_path = corrupt_path_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = peer.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.contains("/_matrix/client/versions") {
                        let body = r#"{"versions":["v1.11"]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = peer.write_all(resp.as_bytes()).await;
                    } else if req.contains("/replay_ok") {
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {PREFIX_LEN}-{}/{TOTAL_LEN}\r\nContent-Length: {TAIL_LEN}\r\nETag: \"rep-v1\"\r\nConnection: close\r\n\r\n",
                            TOTAL_LEN - 1
                        );
                        let _ = peer.write_all(hdr.as_bytes()).await;
                        // Send in 32 x 2 KiB chunks (> CHANNEL_CAPACITY = 8) so the old code
                        // would fill the channel, block while replay runs, and trip ThroughputWindow.
                        for chunk in tail.chunks(2048) {
                            if peer.write_all(chunk).await.is_err() {
                                break;
                            }
                        }
                    } else if req.contains("/replay_fail") {
                        // Truncate `.part` right after prepare_resumable_plan and before open_resumed
                        // so `open_resumed` fails and drops `ready_tx` before sending.
                        let _ = fs::write(&corrupt_path, b"x");
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {PREFIX_LEN}-{}/{TOTAL_LEN}\r\nContent-Length: {TAIL_LEN}\r\nETag: \"rep-v1\"\r\nConnection: close\r\n\r\n",
                            TOTAL_LEN - 1
                        );
                        let _ = peer.write_all(hdr.as_bytes()).await;
                        let _ = peer.write_all(&tail).await;
                    }
                });
            }
        });

        // 1. Prefix replay delay (350ms) exceeds stall_window (120ms); download must still succeed
        //    and emit Verifying before Downloading.
        let key_ok = test_resume_key(0x71);
        let src_ok = "\"mxc://example.org/replay_ok\"";
        fs::write(
            staging.path().join(resumable_part_filename(&key_ok)),
            &payload[..PREFIX_LEN],
        )
        .expect("write prefix part");
        atomic_write_resumable_meta(
            staging.path(),
            &staging.path().join(resumable_meta_filename(&key_ok)),
            &ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: key_ok.clone(),
                client_id: "acct-rep".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(src_ok.as_bytes())),
                encrypted: false,
                bytes_written: PREFIX_LEN as u64,
                total_bytes: Some(TOTAL_LEN as u64),
                etag: Some("\"rep-v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: now_epoch_ms(),
            },
        )
        .expect("write meta");

        let replay_coord = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            free_disk_reserve_bytes: 1024 * 1024,
            disk_space_fn: Arc::new(|_| Ok(10 * 1024 * 1024 * 1024)),
            stall_window: Duration::from_millis(120),
            min_throughput_bytes_per_sec: 100_000,
            prefix_replay_delay: Duration::from_millis(350),
            ..DownloadConfig::default()
        }));

        let phases = Arc::new(Mutex::new(Vec::<MediaDownloadPhase>::new()));
        let phases_cb = Arc::clone(&phases);
        let completed = timeout(
            Duration::from_secs(5),
            download_with_coordinator_detail(
                &client,
                CancellationToken::new(),
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    client_id: "acct-rep".to_owned(),
                    source_json: Zeroizing::new(src_ok.to_owned()),
                    staging_dir: staging.path().to_path_buf(),
                    max_bytes: None,
                    resume_key: Some(key_ok),
                    discard_partial: false,
                    cancel: CancellationToken::new(),
                    shutdown: CancellationToken::new(),
                    progress: Some(Arc::new(move |phase, _, _| {
                        phases_cb.lock().push(phase);
                    })),
                },
                &replay_coord,
            ),
        )
        .await
        .expect("resumed download completes promptly")
        .expect("prefix replay longer than stall_window must not trip ThroughputWindow");
        assert_eq!(completed.size, TOTAL_LEN as u64);
        assert_eq!(completed.sha256, expected_sha);

        let seen = phases.lock().clone();
        let first_verifying = seen
            .iter()
            .position(|p| *p == MediaDownloadPhase::Verifying)
            .expect("must emit Verifying during prefix replay");
        let first_downloading = seen
            .iter()
            .position(|p| *p == MediaDownloadPhase::Downloading)
            .expect("must emit Downloading after readiness signal");
        assert!(
            first_verifying < first_downloading,
            "expected Verifying before Downloading during resumed prefix replay, got {seen:?}"
        );

        // 2. If `open_resumed` fails and drops `ready_tx` before sending, teardown completes with zero deadlock.
        let key_fail = test_resume_key(0x72);
        let src_fail = "\"mxc://example.org/replay_fail\"";
        fs::write(&part_to_corrupt, &payload[..PREFIX_LEN]).expect("write part");
        atomic_write_resumable_meta(
            staging.path(),
            &staging.path().join(resumable_meta_filename(&key_fail)),
            &ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: key_fail.clone(),
                client_id: "acct-rep".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(src_fail.as_bytes())),
                encrypted: false,
                bytes_written: PREFIX_LEN as u64,
                total_bytes: Some(TOTAL_LEN as u64),
                etag: Some("\"rep-v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: now_epoch_ms(),
            },
        )
        .expect("write fail meta");

        let fast_coord = test_coordinator_with_space(10 * 1024 * 1024 * 1024);
        let fail_err = timeout(
            Duration::from_secs(5),
            download_with_coordinator_detail(
                &client,
                CancellationToken::new(),
                MediaDownloadRequest {
                    download_id: Uuid::new_v4(),
                    client_id: "acct-rep".to_owned(),
                    source_json: Zeroizing::new(src_fail.to_owned()),
                    staging_dir: staging.path().to_path_buf(),
                    max_bytes: None,
                    resume_key: Some(key_fail),
                    discard_partial: false,
                    cancel: CancellationToken::new(),
                    shutdown: CancellationToken::new(),
                    progress: None,
                },
                &fast_coord,
            ),
        )
        .await
        .expect("open_resumed failure must not deadlock network pump")
        .expect_err("truncated part must fail");
        assert_eq!(fail_err.error, DownloadError::Internal);

        server.abort();
    }

    #[tokio::test]
    async fn periodic_disk_recheck_accounts_for_other_concurrent_reservations() {
        use std::sync::atomic::AtomicU64;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base_url, None).await;

        let (known_ready_tx, known_ready_rx) = tokio::sync::oneshot::channel::<()>();
        let known_ready_tx = Arc::new(Mutex::new(Some(known_ready_tx)));
        let (release_known_tx, release_known_rx) = tokio::sync::oneshot::channel::<()>();
        let release_known_rx = Arc::new(tokio::sync::Mutex::new(Some(release_known_rx)));

        let reserve: u64 = 1024 * 1024;
        // Start with reserve + 128 KiB available so a 100 KiB known-length reservation fits.
        let simulated_available = Arc::new(AtomicU64::new(reserve + 128 * 1024));
        let simulated_avail_srv = Arc::clone(&simulated_available);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let release_rx = Arc::clone(&release_known_rx);
                let avail_srv = Arc::clone(&simulated_avail_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let Ok(n) = peer.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.contains("/_matrix/client/versions") {
                        let body = r#"{"versions":["v1.11"]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = peer.write_all(resp.as_bytes()).await;
                    } else if req.contains("/known_len") {
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 102400\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        if let Some(rx) = release_rx.lock().await.take() {
                            let _ = rx.await;
                        }
                        let _ = peer.write_all(&vec![0x11u8; 102_400]).await;
                    } else if req.contains("/chunked_unknown") {
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        // Simulate disk dropping to `reserve + 64 KiB`: still ABOVE `reserve`
                        // alone, but BELOW `reserve + other_reserved (100 KiB)`!
                        avail_srv.store(reserve + 64 * 1024, Ordering::Release);
                        let chunk = vec![0x22u8; 64 * 1024];
                        for _ in 0..4 {
                            if peer.write_all(b"10000\r\n").await.is_err()
                                || peer.write_all(&chunk).await.is_err()
                                || peer.write_all(b"\r\n").await.is_err()
                            {
                                break;
                            }
                        }
                        let _ = peer.write_all(b"0\r\n\r\n").await;
                    }
                });
            }
        });

        let staging = tempfile::tempdir().expect("staging");
        let avail_fn = Arc::clone(&simulated_available);
        let coordinator = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            free_disk_reserve_bytes: reserve,
            disk_recheck_interval_bytes: 64 * 1024,
            disk_space_fn: Arc::new(move |_| Ok(avail_fn.load(Ordering::Acquire))),
            ..DownloadConfig::default()
        }));

        // 1. Known-length download reserves 100 KiB and holds it active.
        let known_task = tokio::spawn({
            let client = client.clone();
            let coord = Arc::clone(&coordinator);
            let staging_dir = staging.path().to_path_buf();
            async move {
                download_with_coordinator(
                    &client,
                    CancellationToken::new(),
                    MediaDownloadRequest {
                        download_id: Uuid::new_v4(),
                        source_json: Zeroizing::new(
                            "\"mxc://origin-a.example/known_len\"".to_owned(),
                        ),
                        staging_dir,
                        client_id: "acct-disk".to_owned(),
                        max_bytes: None,
                        resume_key: None,
                        discard_partial: false,
                        cancel: CancellationToken::new(),
                        shutdown: CancellationToken::new(),
                        progress: Some(Arc::new(move |phase, _, _| {
                            if phase == MediaDownloadPhase::Downloading
                                && let Some(tx) = known_ready_tx.lock().take()
                            {
                                let _ = tx.send(());
                            }
                        })),
                    },
                    &coord,
                )
                .await
            }
        });

        timeout(Duration::from_secs(5), known_ready_rx)
            .await
            .expect("known-length download reserves space")
            .expect("signal");
        assert_eq!(
            *coordinator.disk_reservations.total_reserved.lock(),
            102_400
        );

        // 2. Concurrent unknown-length (chunked) download writes 64 KiB -> periodic recheck sees
        //    `available (reserve + 64 KiB) < reserve + other_reserved (100 KiB)` -> DiskFull!
        let chunked_err = download_with_coordinator(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                source_json: Zeroizing::new(
                    "\"mxc://origin-b.example/chunked_unknown\"".to_owned(),
                ),
                staging_dir: staging.path().to_path_buf(),
                client_id: "acct-disk".to_owned(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("unknown-length periodic recheck must reject encroachment on other_reserved");
        assert_eq!(chunked_err, DownloadError::DiskFull);

        // Release known-length download and confirm clean completion.
        simulated_available.store(reserve + 1024 * 1024, Ordering::Release);
        let _ = release_known_tx.send(());
        let known_done = known_task
            .await
            .expect("join known")
            .expect("known download succeeds");
        assert_eq!(known_done.size, 102_400);
        assert_eq!(*coordinator.disk_reservations.total_reserved.lock(), 0);

        server.abort();
    }

    fn seed_test_resumable_pair(
        staging_dir: &Path,
        key: &str,
        client_id: &str,
        data: &[u8],
        updated_at_ms: u64,
    ) {
        fs::write(staging_dir.join(resumable_part_filename(key)), data).expect("write part");
        let meta = ResumablePartialMeta {
            version: RESUME_META_VERSION,
            resume_key: key.to_owned(),
            client_id: client_id.to_owned(),
            source_hash: format_sha256_hex(&Sha256::digest(key.as_bytes())),
            encrypted: false,
            bytes_written: data.len() as u64,
            total_bytes: Some((data.len() as u64).saturating_add(500)),
            etag: Some("\"etag-v1\"".to_owned()),
            last_modified: None,
            content_type: Some("application/octet-stream".to_owned()),
            updated_at_ms,
        };
        atomic_write_resumable_meta(
            staging_dir,
            &staging_dir.join(resumable_meta_filename(key)),
            &meta,
        )
        .expect("write meta");
    }

    #[test]
    fn list_resumable_downloads_at_unlinks_expired_pairs_and_preserves_account_scoping() {
        let staging = tempfile::tempdir().expect("staging");
        let now_ms: u64 = 1_800_000_000_000;

        let k_a_boundary = test_resume_key(0xd1);
        let k_a_future = test_resume_key(0xd2);
        let k_b_fresh = test_resume_key(0xd3);
        let k_a_expired = test_resume_key(0xd4);
        let k_b_expired = test_resume_key(0xd5);

        // Exact 7-day boundary (`age == TTL`) and future clock skew must be retained.
        seed_test_resumable_pair(
            staging.path(),
            &k_a_boundary,
            "acct-a",
            b"boundary-ok",
            now_ms - RESUME_PARTIAL_TTL_MS,
        );
        seed_test_resumable_pair(
            staging.path(),
            &k_a_future,
            "acct-a",
            b"future-ok",
            now_ms + 60_000,
        );
        seed_test_resumable_pair(
            staging.path(),
            &k_b_fresh,
            "acct-b",
            b"acct-b-fresh",
            now_ms - 10_000,
        );
        // Strictly expired (`age > TTL`) pairs for both accounts must be unlinked.
        seed_test_resumable_pair(
            staging.path(),
            &k_a_expired,
            "acct-a",
            b"acct-a-expired",
            now_ms - RESUME_PARTIAL_TTL_MS - 1,
        );
        seed_test_resumable_pair(
            staging.path(),
            &k_b_expired,
            "acct-b",
            b"acct-b-expired",
            now_ms - RESUME_PARTIAL_TTL_MS - 5_000,
        );

        let listed_a =
            list_resumable_downloads_at(staging.path(), "acct-a", now_ms).expect("list for acct-a");
        let keys_a: Vec<&str> = listed_a
            .iter()
            .map(|item| item.resume_key.as_str())
            .collect();
        assert_eq!(keys_a, vec![k_a_future.as_str(), k_a_boundary.as_str()]);

        // Strictly expired pairs for BOTH accounts were unlinked on disk.
        for expired in [&k_a_expired, &k_b_expired] {
            assert!(
                !staging
                    .path()
                    .join(resumable_part_filename(expired))
                    .exists(),
                "expired part should be unlinked"
            );
            assert!(
                !staging
                    .path()
                    .join(resumable_meta_filename(expired))
                    .exists(),
                "expired meta should be unlinked"
            );
        }

        // Unexpired pairs across both accounts remain intact on disk.
        for retained in [&k_a_boundary, &k_a_future, &k_b_fresh] {
            assert!(
                staging
                    .path()
                    .join(resumable_part_filename(retained))
                    .exists(),
                "unexpired part should be retained"
            );
            assert!(
                staging
                    .path()
                    .join(resumable_meta_filename(retained))
                    .exists(),
                "unexpired meta should be retained"
            );
        }

        let listed_b =
            list_resumable_downloads_at(staging.path(), "acct-b", now_ms).expect("list for acct-b");
        assert_eq!(listed_b.len(), 1);
        assert_eq!(listed_b[0].resume_key, k_b_fresh);
    }

    #[tokio::test]
    async fn runtime_expired_sweep_skips_locked_resume_key_without_blocking() {
        let staging = tempfile::tempdir().expect("staging");
        let now_ms: u64 = 1_800_000_000_000;
        let expired_ts = now_ms - RESUME_PARTIAL_TTL_MS - 1;

        let k_locked = test_resume_key(0xe1);
        let k_unlocked_list = test_resume_key(0xe2);
        let k_unlocked_sweep = test_resume_key(0xe3);

        seed_test_resumable_pair(
            staging.path(),
            &k_locked,
            "acct-lock",
            b"locked",
            expired_ts,
        );
        seed_test_resumable_pair(
            staging.path(),
            &k_unlocked_list,
            "acct-lock",
            b"unlocked-list",
            expired_ts,
        );

        let guard = lock_resume_key(&k_locked).await;

        let listed = list_resumable_downloads_at(staging.path(), "acct-lock", now_ms)
            .expect("list does not block on locked key");
        assert!(listed.is_empty());
        assert!(
            staging
                .path()
                .join(resumable_part_filename(&k_locked))
                .exists(),
            "locked expired part must not be unlinked by list"
        );
        assert!(
            staging
                .path()
                .join(resumable_meta_filename(&k_locked))
                .exists(),
            "locked expired meta must not be unlinked by list"
        );
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_unlocked_list))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&k_unlocked_list))
                .exists()
        );

        seed_test_resumable_pair(
            staging.path(),
            &k_unlocked_sweep,
            "acct-lock",
            b"unlocked-sweep",
            expired_ts,
        );
        let removed = sweep_expired_resumable_downloads_in_at(staging.path(), now_ms);
        assert_eq!(removed, 1);
        assert!(
            staging
                .path()
                .join(resumable_part_filename(&k_locked))
                .exists(),
            "locked expired part must not be unlinked by sweep"
        );
        assert!(
            staging
                .path()
                .join(resumable_meta_filename(&k_locked))
                .exists(),
            "locked expired meta must not be unlinked by sweep"
        );
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_unlocked_sweep))
                .exists()
        );

        drop(guard);

        let removed_after_unlock = sweep_expired_resumable_downloads_in_at(staging.path(), now_ms);
        assert_eq!(removed_after_unlock, 1);
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_locked))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&k_locked))
                .exists()
        );
    }

    #[test]
    fn runtime_expired_sweep_never_unlinks_or_follows_symlinks() {
        let staging = tempfile::tempdir().expect("staging");
        let outside = tempfile::tempdir().expect("outside");
        let now_ms: u64 = 1_800_000_000_000;
        let expired_ts = now_ms - RESUME_PARTIAL_TTL_MS - 1;

        // Missing path and non-directory root are safely ignored.
        assert_eq!(
            sweep_expired_resumable_downloads_in_at(&staging.path().join("nonexistent"), now_ms),
            0
        );
        let regular_file_root = outside.path().join("not-a-dir");
        fs::write(&regular_file_root, b"file").expect("write regular file");
        assert_eq!(
            sweep_expired_resumable_downloads_in_at(&regular_file_root, now_ms),
            0
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let outside_part = outside.path().join("outside-secret.part");
            fs::write(&outside_part, b"outside-part-secret").expect("write outside part");

            // Case 1: Symlink `.part` paired with regular expired `.meta.json`.
            let k_sym_part = test_resume_key(0xe4);
            let sym_part = staging.path().join(resumable_part_filename(&k_sym_part));
            symlink(&outside_part, &sym_part).expect("symlink part");
            let sym_part_meta = ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: k_sym_part.clone(),
                client_id: "acct-sym".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(b"sym-part")),
                encrypted: false,
                bytes_written: 19,
                total_bytes: Some(100),
                etag: Some("\"v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: expired_ts,
            };
            atomic_write_resumable_meta(
                staging.path(),
                &staging.path().join(resumable_meta_filename(&k_sym_part)),
                &sym_part_meta,
            )
            .expect("write meta");

            // Case 2: Symlink `.meta.json` pointing to expired outside JSON paired with regular `.part`.
            let k_sym_meta = test_resume_key(0xe5);
            let outside_meta = outside.path().join("outside-expired.meta.json");
            let sym_meta_payload = ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: k_sym_meta.clone(),
                client_id: "acct-sym".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(b"sym-meta")),
                encrypted: false,
                bytes_written: 11,
                total_bytes: Some(100),
                etag: Some("\"v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: expired_ts,
            };
            fs::write(
                &outside_meta,
                serde_json::to_vec(&sym_meta_payload).expect("encode meta"),
            )
            .expect("write outside meta");
            let regular_part_for_sym_meta =
                staging.path().join(resumable_part_filename(&k_sym_meta));
            fs::write(&regular_part_for_sym_meta, b"regular-bit").expect("write regular part");
            let sym_meta = staging.path().join(resumable_meta_filename(&k_sym_meta));
            symlink(&outside_meta, &sym_meta).expect("symlink meta");

            // Case 3: Symlinked staging root pointing to a real directory containing expired files.
            let real_dir = outside.path().join("real-staging");
            fs::create_dir(&real_dir).expect("create real dir");
            let k_in_linked_root = test_resume_key(0xe6);
            seed_test_resumable_pair(
                &real_dir,
                &k_in_linked_root,
                "acct-sym",
                b"in-real-dir",
                expired_ts,
            );
            let symlink_root = outside.path().join("symlink-staging");
            symlink(&real_dir, &symlink_root).expect("symlink root");

            assert_eq!(
                sweep_expired_resumable_downloads_in_at(&symlink_root, now_ms),
                0
            );
            assert!(
                real_dir
                    .join(resumable_part_filename(&k_in_linked_root))
                    .exists(),
                "symlinked root must never be traversed"
            );

            let listed = list_resumable_downloads_at(staging.path(), "acct-sym", now_ms)
                .expect("list staging");
            assert!(listed.is_empty());

            // Also exercise `sweep_expired_resumable_downloads_in_at` directly on a symlink `.part`.
            let k_sym_part_sweep = test_resume_key(0xe0);
            let sym_part_sweep = staging
                .path()
                .join(resumable_part_filename(&k_sym_part_sweep));
            symlink(&outside_part, &sym_part_sweep).expect("symlink part for sweep");
            atomic_write_resumable_meta(
                staging.path(),
                &staging
                    .path()
                    .join(resumable_meta_filename(&k_sym_part_sweep)),
                &ResumablePartialMeta {
                    version: RESUME_META_VERSION,
                    resume_key: k_sym_part_sweep,
                    client_id: "acct-sym".to_owned(),
                    source_hash: format_sha256_hex(&Sha256::digest(b"sym-part-sweep")),
                    encrypted: false,
                    bytes_written: 19,
                    total_bytes: Some(100),
                    etag: Some("\"v1\"".to_owned()),
                    last_modified: None,
                    content_type: None,
                    updated_at_ms: expired_ts,
                },
            )
            .expect("write sweep sym meta");
            assert_eq!(
                sweep_expired_resumable_downloads_in_at(staging.path(), now_ms),
                1
            );

            assert!(
                fs::symlink_metadata(&sym_part).is_ok(),
                "symlink .part must never be unlinked by list"
            );
            assert!(
                fs::symlink_metadata(&sym_part_sweep).is_ok(),
                "symlink .part must never be unlinked by sweep"
            );
            assert!(
                fs::symlink_metadata(&sym_meta).is_ok(),
                "symlink .meta.json must never be unlinked"
            );
            assert!(
                regular_part_for_sym_meta.exists(),
                "regular .part paired with symlink .meta.json must not be deleted"
            );
            assert_eq!(
                fs::read(&outside_part).expect("read outside part"),
                b"outside-part-secret"
            );
            assert!(
                outside_meta.exists(),
                "outside meta target must remain intact"
            );
        }
    }

    #[test]
    fn runtime_expired_sweep_preserves_corrupt_mismatched_temp_and_unexpired_files() {
        let staging = tempfile::tempdir().expect("staging");
        let now_ms: u64 = 1_800_000_000_000;
        let expired_ts = now_ms - RESUME_PARTIAL_TTL_MS - 1;

        // 1. Corrupt JSON `.meta.json` + `.part`.
        let k_corrupt = test_resume_key(0xe7);
        let corrupt_part = staging.path().join(resumable_part_filename(&k_corrupt));
        let corrupt_meta = staging.path().join(resumable_meta_filename(&k_corrupt));
        fs::write(&corrupt_part, b"corrupt-part").expect("write");
        fs::write(&corrupt_meta, b"{not valid json").expect("write");

        // 2. Expired `.meta.json` with wrong schema version.
        let k_bad_ver = test_resume_key(0xe8);
        let bad_ver_part = staging.path().join(resumable_part_filename(&k_bad_ver));
        let bad_ver_meta = staging.path().join(resumable_meta_filename(&k_bad_ver));
        fs::write(&bad_ver_part, b"bad-ver").expect("write");
        atomic_write_resumable_meta(
            staging.path(),
            &bad_ver_meta,
            &ResumablePartialMeta {
                version: RESUME_META_VERSION + 1,
                resume_key: k_bad_ver,
                client_id: "acct-c".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(b"bad-ver")),
                encrypted: false,
                bytes_written: 7,
                total_bytes: Some(100),
                etag: Some("\"v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: expired_ts,
            },
        )
        .expect("write");

        // 3. Expired `.meta.json` whose embedded `resume_key` mismatches its filename.
        let k_wrong_key = test_resume_key(0xe9);
        let wrong_key_part = staging.path().join(resumable_part_filename(&k_wrong_key));
        let wrong_key_meta = staging.path().join(resumable_meta_filename(&k_wrong_key));
        fs::write(&wrong_key_part, b"wrong-key").expect("write");
        atomic_write_resumable_meta(
            staging.path(),
            &wrong_key_meta,
            &ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: test_resume_key(0xef),
                client_id: "acct-c".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(b"wrong-key")),
                encrypted: false,
                bytes_written: 9,
                total_bytes: Some(100),
                etag: Some("\"v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: expired_ts,
            },
        )
        .expect("write");

        // 4. Unexpired mismatched-length pair (`part.len() != meta.bytes_written`).
        let k_mismatch = test_resume_key(0xea);
        let mismatch_part = staging.path().join(resumable_part_filename(&k_mismatch));
        let mismatch_meta = staging.path().join(resumable_meta_filename(&k_mismatch));
        fs::write(&mismatch_part, b"12345").expect("write");
        atomic_write_resumable_meta(
            staging.path(),
            &mismatch_meta,
            &ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: k_mismatch.clone(),
                client_id: "acct-c".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(b"mismatch")),
                encrypted: false,
                bytes_written: 999,
                total_bytes: Some(1000),
                etag: Some("\"v1\"".to_owned()),
                last_modified: None,
                content_type: None,
                updated_at_ms: now_ms - 1000,
            },
        )
        .expect("write");

        // 5. Unexpired zero-length pair + missing-validator pair + orphan `.part` + `.meta.tmp` + arbitrary files.
        let k_zero = test_resume_key(0xeb);
        let zero_part = staging.path().join(resumable_part_filename(&k_zero));
        let zero_meta = staging.path().join(resumable_meta_filename(&k_zero));
        fs::write(&zero_part, b"").expect("write");
        atomic_write_resumable_meta(
            staging.path(),
            &zero_meta,
            &ResumablePartialMeta {
                version: RESUME_META_VERSION,
                resume_key: k_zero,
                client_id: "acct-c".to_owned(),
                source_hash: format_sha256_hex(&Sha256::digest(b"zero")),
                encrypted: false,
                bytes_written: 0,
                total_bytes: Some(100),
                etag: None,
                last_modified: None,
                content_type: None,
                updated_at_ms: now_ms - 1000,
            },
        )
        .expect("write");

        let orphan_part = staging
            .path()
            .join(resumable_part_filename(&test_resume_key(0xec)));
        let meta_tmp = staging
            .path()
            .join(format!("tungstn-res-{k_mismatch}-abc123.meta.tmp"));
        let ephemeral_part = staging
            .path()
            .join(format!("tungstn-dl-{}.part", Uuid::new_v4()));
        let verified_file = staging.path().join(format!("{}.verified", Uuid::new_v4()));
        let arbitrary_file = staging.path().join("keep-me.txt");
        for path in [
            &orphan_part,
            &meta_tmp,
            &ephemeral_part,
            &verified_file,
            &arbitrary_file,
        ] {
            fs::write(path, b"keep").expect("write");
        }

        // Control: one strictly expired valid pair for `list_resumable_downloads_at`,
        // then another for `sweep_expired_resumable_downloads_in_at`.
        let k_expired_1 = test_resume_key(0xed);
        seed_test_resumable_pair(staging.path(), &k_expired_1, "acct-c", b"old-1", expired_ts);

        let listed = list_resumable_downloads_at(staging.path(), "acct-c", now_ms)
            .expect("list preserves invalid unexpired files");
        assert!(listed.is_empty());
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_expired_1))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&k_expired_1))
                .exists()
        );

        let k_expired_2 = test_resume_key(0xee);
        seed_test_resumable_pair(staging.path(), &k_expired_2, "acct-c", b"old-2", expired_ts);
        assert_eq!(
            sweep_expired_resumable_downloads_in_at(staging.path(), now_ms),
            1
        );
        assert!(
            !staging
                .path()
                .join(resumable_part_filename(&k_expired_2))
                .exists()
        );
        assert!(
            !staging
                .path()
                .join(resumable_meta_filename(&k_expired_2))
                .exists()
        );

        for preserved in [
            &corrupt_part,
            &corrupt_meta,
            &bad_ver_part,
            &bad_ver_meta,
            &wrong_key_part,
            &wrong_key_meta,
            &mismatch_part,
            &mismatch_meta,
            &zero_part,
            &zero_meta,
            &orphan_part,
            &meta_tmp,
            &ephemeral_part,
            &verified_file,
            &arbitrary_file,
        ] {
            assert!(
                preserved.exists(),
                "runtime expired-only sweep must preserve {}",
                preserved.display()
            );
        }
    }

    #[tokio::test]
    async fn coordinator_rate_limited_expired_sweep_is_deterministic_and_runs_before_disk_preflight()
     {
        let staging = tempfile::tempdir().expect("staging");
        let coordinator = Arc::new(MediaDownloadCoordinator::new(DownloadConfig::default()));
        let t0: u64 = 1_800_000_000_000;
        let expired_ts = t0 - RESUME_PARTIAL_TTL_MS - 1;
        let cancel = CancellationToken::new();

        // 1. First sweep claims the slot and removes expired pair.
        let k1 = test_resume_key(0xf1);
        seed_test_resumable_pair(staging.path(), &k1, "acct-r", b"expired-1", expired_ts);
        assert_eq!(
            coordinator
                .maybe_sweep_expired_resumable_downloads_at(staging.path(), t0, &cancel)
                .await,
            Ok(Some(1))
        );
        assert!(!staging.path().join(resumable_part_filename(&k1)).exists());

        // 2. Within 1 hour (`RUNTIME_EXPIRED_SWEEP_INTERVAL_MS - 1`), sweep is rate-limited.
        let k2 = test_resume_key(0xf2);
        seed_test_resumable_pair(staging.path(), &k2, "acct-r", b"expired-2", expired_ts);
        assert_eq!(
            coordinator
                .maybe_sweep_expired_resumable_downloads_at(
                    staging.path(),
                    t0 + RUNTIME_EXPIRED_SWEEP_INTERVAL_MS - 1,
                    &cancel,
                )
                .await,
            Ok(None)
        );
        assert!(staging.path().join(resumable_part_filename(&k2)).exists());

        // 3. Concurrent callers at exact 1-hour mark: exactly one claims the slot via CAS.
        let t1 = t0 + RUNTIME_EXPIRED_SWEEP_INTERVAL_MS;
        let mut tasks = Vec::new();
        for _ in 0..16 {
            let coord = Arc::clone(&coordinator);
            let dir = staging.path().to_path_buf();
            let tok = cancel.clone();
            tasks.push(tokio::spawn(async move {
                coord
                    .maybe_sweep_expired_resumable_downloads_at(&dir, t1, &tok)
                    .await
            }));
        }
        let mut ran_count = 0usize;
        for task in tasks {
            if task.await.expect("join").expect("ok").is_some() {
                ran_count += 1;
            }
        }
        assert_eq!(ran_count, 1, "concurrent starts must sweep at most once");
        assert!(!staging.path().join(resumable_part_filename(&k2)).exists());

        // 4. Coordinator-scoped locked key is skipped, and pre-cancelled token does not burn slot.
        let k3 = test_resume_key(0xf3);
        seed_test_resumable_pair(staging.path(), &k3, "acct-r", b"expired-3", expired_ts);
        let locked_guard = coordinator.resume_key_mutex(&k3).lock_owned().await;
        let t2 = t1 + RUNTIME_EXPIRED_SWEEP_INTERVAL_MS;
        assert_eq!(
            coordinator
                .maybe_sweep_expired_resumable_downloads_at(staging.path(), t2, &cancel)
                .await,
            Ok(Some(0))
        );
        assert!(staging.path().join(resumable_part_filename(&k3)).exists());
        drop(locked_guard);

        let t3 = t2 + RUNTIME_EXPIRED_SWEEP_INTERVAL_MS;
        let pre_cancelled = CancellationToken::new();
        pre_cancelled.cancel();
        assert_eq!(
            coordinator
                .maybe_sweep_expired_resumable_downloads_at(staging.path(), t3, &pre_cancelled)
                .await,
            Err(DownloadError::Cancelled)
        );
        assert!(staging.path().join(resumable_part_filename(&k3)).exists());
        assert_eq!(
            coordinator
                .maybe_sweep_expired_resumable_downloads_at(staging.path(), t3, &cancel)
                .await,
            Ok(Some(1))
        );
        assert!(!staging.path().join(resumable_part_filename(&k3)).exists());

        // 5. End-to-end: download reclaims expired partials BEFORE enforcing free-disk reserve,
        //    and a second download immediately afterwards respects the 1-hour rate limit.
        let (server, client) = mock_v1_server_and_client(None).await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/after_reclaim_1",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"reclaimed-ok".to_vec()))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/after_reclaim_2",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"second-ok".to_vec()))
            .expect(1)
            .mount(&server)
            .await;

        let dl_staging = tempfile::tempdir().expect("dl staging");
        let k_old_1 = test_resume_key(0xf4);
        let real_expired_ts = now_epoch_ms().saturating_sub(RESUME_PARTIAL_TTL_MS + 60_000);
        seed_test_resumable_pair(
            dl_staging.path(),
            &k_old_1,
            "acct-other",
            b"large-expired-blob",
            real_expired_ts,
        );

        let reserve = 1024 * 1024;
        let k_old_1_part = resumable_part_filename(&k_old_1);
        let dl_coord = Arc::new(MediaDownloadCoordinator::new(DownloadConfig {
            free_disk_reserve_bytes: reserve,
            disk_space_fn: Arc::new(move |dir| {
                if dir.join(&k_old_1_part).exists() {
                    Ok(reserve - 1)
                } else {
                    Ok(reserve + 10 * 1024 * 1024)
                }
            }),
            ..DownloadConfig::default()
        }));

        let done_1 = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-dl".to_owned(),
                source_json: Zeroizing::new("\"mxc://example.org/after_reclaim_1\"".to_owned()),
                staging_dir: dl_staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &dl_coord,
        )
        .await
        .expect("expired partial must be swept before check_preflight enforces reserve");
        assert_eq!(done_1.size, 12);
        assert!(
            !dl_staging
                .path()
                .join(resumable_part_filename(&k_old_1))
                .exists()
        );
        assert!(
            !dl_staging
                .path()
                .join(resumable_meta_filename(&k_old_1))
                .exists()
        );

        // Immediately seed another expired partial and run a second download on the same coordinator:
        // rate limit prevents sweeping again within 1 hour.
        let k_old_2 = test_resume_key(0xf5);
        seed_test_resumable_pair(
            dl_staging.path(),
            &k_old_2,
            "acct-other",
            b"second-expired-blob",
            real_expired_ts,
        );
        let done_2 = download_with_coordinator_detail(
            &client,
            CancellationToken::new(),
            MediaDownloadRequest {
                download_id: Uuid::new_v4(),
                client_id: "acct-dl".to_owned(),
                source_json: Zeroizing::new("\"mxc://example.org/after_reclaim_2\"".to_owned()),
                staging_dir: dl_staging.path().to_path_buf(),
                max_bytes: None,
                resume_key: None,
                discard_partial: false,
                cancel: CancellationToken::new(),
                shutdown: CancellationToken::new(),
                progress: None,
            },
            &dl_coord,
        )
        .await
        .expect("second download succeeds");
        assert_eq!(done_2.size, 9);
        assert!(
            dl_staging
                .path()
                .join(resumable_part_filename(&k_old_2))
                .exists(),
            "rate limit must prevent re-sweeping within 1 hour"
        );
    }
}
