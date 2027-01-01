//! Streaming Matrix media downloads to private staging files.
//!
//! Supports both plain (`mxc://`) and V2 E2EE (`MediaSource::Encrypted`) downloads
//! of arbitrary size (>64 MiB) without buffering the payload in RAM or passing
//! media bytes across the JSON-RPC stdio pipe.

#[cfg(windows)]
mod disk_space_windows;

use std::{
    borrow::Cow,
    collections::{HashMap, VecDeque},
    fmt::Write as _,
    fs,
    io::{self, BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bytes::{Buf, Bytes};
use matrix_sdk::ruma::{
    MxcUri,
    api::{
        Metadata, OutgoingRequestExt,
        auth_scheme::SendAccessToken,
        client::{authenticated_media::get_content, media},
    },
    events::room::{EncryptedFile, EncryptedFileHashAlgorithm, EncryptedFileInfo, MediaSource},
};
use matrix_sdk_base::crypto::AttachmentDecryptor;
use parking_lot::Mutex;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use tokio::sync::{Semaphore, mpsc};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::events::{MediaDownloadErrorCode, MediaDownloadPhase};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::CoreError;
use crate::net::ssrf::{
    self, FREE_DISK_RESERVE_BYTES, MAX_UNKNOWN_LENGTH_DOWNLOAD_BYTES, media_stream_client,
};

/// Maximum accepted `source_json` payload size in bytes (16 KiB).
pub const MAX_SOURCE_JSON_BYTES: usize = 16 * 1024;

/// Maximum active + queued streaming media downloads allowed simultaneously.
pub const MAX_TOTAL_DOWNLOADS: usize = 16;

const MAX_GLOBAL_ACTIVE_DOWNLOADS: usize = 4;
const MAX_ORIGIN_ACTIVE_DOWNLOADS: usize = 2;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const CHANNEL_CAPACITY: usize = 8;
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
const DISK_SPACE_RECHECK_INTERVAL_BYTES: u64 = 32 * 1024 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
const CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
const STALL_WINDOW: Duration = Duration::from_secs(60);
const MIN_THROUGHPUT_BYTES_PER_SEC: u64 = 1024;
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(100);
const PROGRESS_MIN_DELTA_BYTES: u64 = 64 * 1024;
const PROGRESS_FORCE_INTERVAL: Duration = Duration::from_millis(500);
const MAX_CONTENT_TYPE_LEN: usize = 255;

/// Throttled progress callback invoked during streaming media downloads.
pub type DownloadProgressCallback = Arc<dyn Fn(MediaDownloadPhase, u64, Option<u64>) + Send + Sync>;

/// Parameters for streaming a Matrix media attachment to the private staging directory.
pub struct MediaDownloadRequest {
    pub download_id: Uuid,
    pub source_json: Zeroizing<String>,
    pub staging_dir: PathBuf,
    pub max_bytes: Option<u64>,
    pub cancel: CancellationToken,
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
}

impl MediaDownloadFailure {
    fn from_error(error: DownloadError) -> Self {
        match error {
            DownloadError::InvalidSource => Self {
                code: MediaDownloadErrorCode::InvalidSource,
                message: "Invalid media source.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::NotFound => Self {
                code: MediaDownloadErrorCode::NotFound,
                message: "Media not found on server.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::Forbidden => Self {
                code: MediaDownloadErrorCode::Forbidden,
                message: "Access to this media was denied.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::SessionInvalidated => Self {
                code: MediaDownloadErrorCode::SessionInvalidated,
                message: "Session expired. Please sign in again.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::RateLimited { retry_after_ms } => Self {
                code: MediaDownloadErrorCode::RateLimited,
                message: "Server rate-limited the download. Please retry.".to_owned(),
                retry_after_ms,
            },
            DownloadError::TooLarge => Self {
                code: MediaDownloadErrorCode::TooLarge,
                message: "Media exceeds the maximum download size.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::Stalled => Self {
                code: MediaDownloadErrorCode::Stalled,
                message: "Download timed out or stalled.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::Network | DownloadError::ServerError => Self {
                code: MediaDownloadErrorCode::Network,
                message: "Network error while downloading media.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::IntegrityMismatch => Self {
                code: MediaDownloadErrorCode::IntegrityMismatch,
                message: "Downloaded media failed integrity verification.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::UnsupportedEncryption => Self {
                code: MediaDownloadErrorCode::UnsupportedEncryption,
                message: "Unsupported media encryption format.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::DiskFull => Self {
                code: MediaDownloadErrorCode::DiskFull,
                message: "Not enough free disk space.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::Cancelled => Self {
                code: MediaDownloadErrorCode::Cancelled,
                message: "Download cancelled.".to_owned(),
                retry_after_ms: None,
            },
            DownloadError::Internal => Self {
                code: MediaDownloadErrorCode::Internal,
                message: "Internal download error.".to_owned(),
                retry_after_ms: None,
            },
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
    IntegrityMismatch,
    UnsupportedEncryption,
    DiskFull,
    Cancelled,
    Internal,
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
    disk_reservations: Arc<DiskReservationTracker>,
    config: DownloadConfig,
}

impl MediaDownloadCoordinator {
    fn new(config: DownloadConfig) -> Self {
        Self {
            global_semaphore: Arc::new(Semaphore::new(MAX_GLOBAL_ACTIVE_DOWNLOADS)),
            max_per_origin: MAX_ORIGIN_ACTIVE_DOWNLOADS,
            per_origin: Mutex::new(HashMap::new()),
            disk_reservations: Arc::new(DiskReservationTracker::default()),
            config,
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

fn link_cancellation(
    primary: CancellationToken,
    retired: CancellationToken,
) -> (CancellationToken, CancelLinkGuard) {
    let merged = CancellationToken::new();
    if primary.is_cancelled() || retired.is_cancelled() {
        merged.cancel();
        return (merged, CancelLinkGuard { task: None });
    }
    let merged_clone = merged.clone();
    let task = tokio::spawn(async move {
        tokio::select! {
            () = primary.cancelled() => merged_clone.cancel(),
            () = retired.cancelled() => merged_clone.cancel(),
            () = merged_clone.cancelled() => {}
        }
    });
    (merged, CancelLinkGuard { task: Some(task) })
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

struct ThroughputWindow {
    window: Duration,
    bucket_duration: Duration,
    min_window_bytes: u64,
    started_at: Option<Instant>,
    buckets: VecDeque<(Instant, u64)>,
    window_bytes: u64,
}

impl ThroughputWindow {
    fn new(window: Duration, min_bytes_per_sec: u64) -> Self {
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

    fn record(&mut self, bytes: u64, now: Instant) -> Result<(), DownloadError> {
        if bytes == 0 {
            return Ok(());
        }
        let started_at = match self.started_at {
            Some(ts) => ts,
            None => {
                self.started_at = Some(now);
                self.buckets.push_back((now, bytes));
                self.window_bytes = bytes;
                return Ok(());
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

        if now.duration_since(started_at) >= self.window
            && self.window_bytes < self.min_window_bytes
        {
            return Err(DownloadError::Stalled);
        }
        Ok(())
    }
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

fn extract_mxc_server(mxc_uri: &str) -> Option<String> {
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
    if !meta.file_type().is_dir() {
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
struct MatrixErrorBody {
    errcode: Option<String>,
    retry_after_ms: Option<u64>,
}

fn parse_retry_after_header_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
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
    for value in headers.get_all(reqwest::header::CONTENT_ENCODING) {
        let Ok(raw) = value.to_str() else {
            return Err(DownloadError::Network);
        };
        if !raw.trim().eq_ignore_ascii_case("identity") {
            return Err(DownloadError::Network);
        }
    }
    Ok(())
}

fn extract_advisory_content_type(headers: &reqwest::header::HeaderMap) -> Option<String> {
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

struct ChannelReader {
    rx: mpsc::Receiver<Result<Bytes, DownloadError>>,
    current: Bytes,
    cancel: CancellationToken,
    network_error: Arc<Mutex<Option<DownloadError>>>,
    recorded_error: Arc<Mutex<Option<DownloadError>>>,
}

impl ChannelReader {
    fn new(
        rx: mpsc::Receiver<Result<Bytes, DownloadError>>,
        cancel: CancellationToken,
        network_error: Arc<Mutex<Option<DownloadError>>>,
        recorded_error: Arc<Mutex<Option<DownloadError>>>,
    ) -> Self {
        Self {
            rx,
            current: Bytes::new(),
            cancel,
            network_error,
            recorded_error,
        }
    }

    fn record_error(&self, error: DownloadError) {
        let mut slot = self.recorded_error.lock();
        if slot.is_none() {
            *slot = Some(error);
        }
    }
}

impl Read for ChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        while self.current.is_empty() {
            if self.cancel.is_cancelled() {
                self.record_error(DownloadError::Cancelled);
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "download cancelled",
                ));
            }
            match self.rx.blocking_recv() {
                Some(Ok(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    self.current = chunk;
                }
                Some(Err(err)) => {
                    self.record_error(err);
                    return Err(io::Error::other("download transport error"));
                }
                None => {
                    if let Some(err) = self.network_error.lock().take() {
                        self.record_error(err);
                        return Err(io::Error::other("download transport error"));
                    }
                    if self.cancel.is_cancelled() {
                        self.record_error(DownloadError::Cancelled);
                        return Err(io::Error::new(
                            io::ErrorKind::Interrupted,
                            "download cancelled",
                        ));
                    }
                    return Ok(0);
                }
            }
        }
        let to_copy = self.current.len().min(buf.len());
        buf[..to_copy].copy_from_slice(&self.current[..to_copy]);
        self.current.advance(to_copy);
        Ok(to_copy)
    }
}

struct BlockingWriterArgs {
    download_id: Uuid,
    staging_dir: PathBuf,
    rx: mpsc::Receiver<Result<Bytes, DownloadError>>,
    cancel: CancellationToken,
    network_error: Arc<Mutex<Option<DownloadError>>>,
    encrypted: Option<EncryptedFile>,
    reservation: DiskReservationGuard,
    config: DownloadConfig,
    content_type: Option<String>,
}

struct PlaintextSink {
    writer: BufWriter<NamedTempFile>,
    hasher: Sha256,
    written_bytes: u64,
    bytes_since_disk_check: u64,
    reservation: DiskReservationGuard,
    staging_dir: PathBuf,
    config: DownloadConfig,
}

impl PlaintextSink {
    fn new(
        download_id: Uuid,
        staging_dir: PathBuf,
        reservation: DiskReservationGuard,
        config: DownloadConfig,
    ) -> Result<Self, DownloadError> {
        let temp_file = tempfile::Builder::new()
            .prefix(&format!("tungstn-dl-{download_id}-"))
            .suffix(".part")
            .tempfile_in(&staging_dir)
            .map_err(map_io_error)?;
        Ok(Self {
            writer: BufWriter::with_capacity(STREAM_CHUNK_BYTES, temp_file),
            hasher: Sha256::new(),
            written_bytes: 0,
            bytes_since_disk_check: 0,
            reservation,
            staging_dir,
            config,
        })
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

        if self.bytes_since_disk_check >= self.config.disk_recheck_interval_bytes {
            self.bytes_since_disk_check = 0;
            let available = (self.config.disk_space_fn)(&self.staging_dir).map_err(map_io_error)?;
            if available < self.config.free_disk_reserve_bytes {
                return Err(DownloadError::DiskFull);
            }
        }
        Ok(())
    }

    fn finalize(
        mut self,
        download_id: Uuid,
        cancel: &CancellationToken,
        content_type: Option<String>,
    ) -> Result<CompletedMediaDownload, DownloadError> {
        if cancel.is_cancelled() {
            return Err(DownloadError::Cancelled);
        }
        self.writer.flush().map_err(map_io_error)?;
        let temp_file = self
            .writer
            .into_inner()
            .map_err(|error| map_io_error(error.into_error()))?;
        temp_file.as_file().sync_all().map_err(map_io_error)?;
        if cancel.is_cancelled() {
            return Err(DownloadError::Cancelled);
        }
        let staged_filename = format!("{download_id}.verified");
        let verified_path = self.staging_dir.join(&staged_filename);
        temp_file
            .persist(&verified_path)
            .map_err(|error| map_io_error(error.error))?;
        let sha256 = format_sha256_hex(&self.hasher.finalize());
        Ok(CompletedMediaDownload {
            staged_filename,
            size: self.written_bytes,
            sha256,
            content_type,
        })
    }
}

fn run_blocking_writer(args: BlockingWriterArgs) -> Result<CompletedMediaDownload, DownloadError> {
    let BlockingWriterArgs {
        download_id,
        staging_dir,
        mut rx,
        cancel,
        network_error,
        encrypted,
        reservation,
        config,
        content_type,
    } = args;

    let mut sink = PlaintextSink::new(download_id, staging_dir, reservation, config)?;

    match encrypted {
        None => loop {
            if cancel.is_cancelled() {
                return Err(DownloadError::Cancelled);
            }
            match rx.blocking_recv() {
                Some(Ok(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    sink.write_chunk(&chunk)?;
                }
                Some(Err(err)) => return Err(err),
                None => {
                    if let Some(err) = network_error.lock().take() {
                        return Err(err);
                    }
                    if cancel.is_cancelled() {
                        return Err(DownloadError::Cancelled);
                    }
                    break;
                }
            }
        },
        Some(encrypted_file) => {
            let recorded_error = Arc::new(Mutex::new(None));
            let mut reader = ChannelReader::new(
                rx,
                cancel.clone(),
                Arc::clone(&network_error),
                Arc::clone(&recorded_error),
            );
            let mut decryptor = AttachmentDecryptor::new(&mut reader, encrypted_file.into())
                .map_err(|_| DownloadError::UnsupportedEncryption)?;
            let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
            loop {
                if cancel.is_cancelled() {
                    return Err(DownloadError::Cancelled);
                }
                match decryptor.read(&mut buf) {
                    Ok(0) => {
                        // Break immediately on the first Ok(0) after AttachmentDecryptor
                        // verifies the ciphertext hash and calls finalize_reset().
                        break;
                    }
                    Ok(n) => {
                        sink.write_chunk(&buf[..n])?;
                    }
                    Err(_) => {
                        if let Some(err) = recorded_error.lock().take() {
                            return Err(err);
                        }
                        if let Some(err) = network_error.lock().take() {
                            return Err(err);
                        }
                        if cancel.is_cancelled() {
                            return Err(DownloadError::Cancelled);
                        }
                        return Err(DownloadError::IntegrityMismatch);
                    }
                }
            }
        }
    }

    sink.finalize(download_id, &cancel, content_type)
}

struct PumpResponseArgs<'a> {
    response: reqwest::Response,
    tx: mpsc::Sender<Result<Bytes, DownloadError>>,
    cancel: CancellationToken,
    network_error: Arc<Mutex<Option<DownloadError>>>,
    expected_content_length: Option<u64>,
    effective_limit: Option<u64>,
    config: &'a DownloadConfig,
    reporter: &'a ProgressReporter,
}

async fn pump_response_to_channel(args: PumpResponseArgs<'_>) -> Result<(), DownloadError> {
    let PumpResponseArgs {
        mut response,
        tx,
        cancel,
        network_error,
        expected_content_length,
        effective_limit,
        config,
        reporter,
    } = args;
    let mut bytes_received: u64 = 0;
    let mut throughput =
        ThroughputWindow::new(config.stall_window, config.min_throughput_bytes_per_sec);
    reporter.report(MediaDownloadPhase::Downloading, 0, expected_content_length);

    let result: Result<(), DownloadError> = loop {
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => break Err(DownloadError::Cancelled),
            chunk = tokio::time::timeout(config.chunk_timeout, response.chunk()) => chunk,
        };

        let chunk = match next {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => {
                if let Some(expected) = expected_content_length
                    && bytes_received != expected
                {
                    break Err(DownloadError::Network);
                }
                reporter.report(
                    MediaDownloadPhase::Verifying,
                    bytes_received,
                    expected_content_length,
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

        let Some(next_total) = bytes_received.checked_add(chunk.len() as u64) else {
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
                () = cancel.cancelled() => Err(DownloadError::Cancelled),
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

        bytes_received = next_total;
        reporter.report(
            MediaDownloadPhase::Downloading,
            bytes_received,
            expected_content_length,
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

async fn build_download_request(
    client: &matrix_sdk::Client,
    mxc_uri: &str,
    cancel: &CancellationToken,
    header_timeout: Duration,
) -> Result<(reqwest::Request, bool), DownloadError> {
    let versions = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(DownloadError::Cancelled),
        res = tokio::time::timeout(header_timeout, client.supported_versions()) => match res {
            Ok(Ok(versions)) => versions,
            Ok(Err(error)) => {
                return Err(match CoreError::from(error) {
                    CoreError::SessionInvalidated { .. } => DownloadError::SessionInvalidated,
                    _ => DownloadError::Network,
                });
            }
            Err(_) => return Err(DownloadError::Stalled),
        },
    };

    let mxc = <&MxcUri>::from(mxc_uri);
    let homeserver = client.homeserver();
    let is_v1 = get_content::v1::Request::PATH_BUILDER.is_supported(&versions);

    let http_request = if is_v1 {
        let token = client
            .access_token()
            .ok_or(DownloadError::SessionInvalidated)?;
        let req =
            get_content::v1::Request::from_uri(mxc).map_err(|_| DownloadError::InvalidSource)?;
        req.try_into_http_request::<Vec<u8>>(
            homeserver.as_str(),
            SendAccessToken::IfRequired(&token),
            Cow::Borrowed(&versions),
        )
        .map_err(|_| DownloadError::InvalidSource)?
    } else {
        #[expect(
            deprecated,
            reason = "Fallback to legacy unauthenticated media v3 endpoint when homeserver lacks authenticated media v1"
        )]
        {
            let req = media::get_content::v3::Request::from_url(mxc)
                .map_err(|_| DownloadError::InvalidSource)?;
            req.try_into_http_request::<Vec<u8>>(
                homeserver.as_str(),
                SendAccessToken::None,
                Cow::Borrowed(&versions),
            )
            .map_err(|_| DownloadError::InvalidSource)?
        }
    };

    let mut request: reqwest::Request = http_request
        .try_into()
        .map_err(|_| DownloadError::InvalidSource)?;
    if !verify_request_matches_homeserver(request.url(), &homeserver) {
        return Err(DownloadError::InvalidSource);
    }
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

    if status == reqwest::StatusCode::UNAUTHORIZED {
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
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err(DownloadError::NotFound);
    }
    if status == reqwest::StatusCode::FORBIDDEN {
        return Err(DownloadError::Forbidden);
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let retry_after_ms = parsed
            .as_ref()
            .and_then(|b| b.retry_after_ms)
            .or(header_retry_after);
        return Err(DownloadError::RateLimited { retry_after_ms });
    }
    if status == reqwest::StatusCode::PAYLOAD_TOO_LARGE {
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
    cancel: &CancellationToken,
    config: &DownloadConfig,
) -> Result<reqwest::Response, DownloadError> {
    for attempt in 0..2u8 {
        if cancel.is_cancelled() {
            return Err(DownloadError::Cancelled);
        }
        let (request, is_v1) =
            build_download_request(client, mxc_uri, cancel, config.header_timeout).await?;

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

        if response.status().is_success() {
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

async fn download_with_coordinator(
    client: &matrix_sdk::Client,
    retired: CancellationToken,
    request: MediaDownloadRequest,
    coordinator: &Arc<MediaDownloadCoordinator>,
) -> Result<CompletedMediaDownload, DownloadError> {
    let (cancel, _cancel_guard) = link_cancellation(request.cancel, retired);
    if cancel.is_cancelled() {
        return Err(DownloadError::Cancelled);
    }

    let validated = validate_source_json(&request.source_json)?;
    validate_staging_dir(&request.staging_dir)?;
    coordinator
        .disk_reservations
        .check_preflight(&request.staging_dir, &coordinator.config)?;

    let reporter = ProgressReporter::new(request.progress);
    reporter.report(MediaDownloadPhase::Queued, 0, None);

    let (_origin_permit, _global_permit) = coordinator
        .acquire_permits(&validated.mxc_server, &cancel)
        .await?;

    reporter.report(MediaDownloadPhase::Connecting, 0, None);

    let homeserver = client.homeserver();
    let http_client = media_stream_client(&homeserver).map_err(|_| DownloadError::Network)?;

    let response = send_with_single_refresh(
        client,
        &http_client,
        &validated.mxc_uri,
        &cancel,
        &coordinator.config,
    )
    .await?;

    validate_content_encoding(response.headers())?;

    let content_length = response.content_length();
    if let (Some(limit), Some(len)) = (request.max_bytes, content_length)
        && len > limit
    {
        return Err(DownloadError::TooLarge);
    }
    let effective_limit = request.max_bytes.or_else(|| {
        content_length
            .is_none()
            .then_some(coordinator.config.unknown_length_limit_bytes)
    });

    let reservation = coordinator.disk_reservations.reserve(
        &request.staging_dir,
        content_length,
        &coordinator.config,
    )?;

    let content_type = extract_advisory_content_type(response.headers());
    let (tx, rx) = mpsc::channel::<Result<Bytes, DownloadError>>(CHANNEL_CAPACITY);
    let network_error = Arc::new(Mutex::new(None));

    let writer_handle = tokio::task::spawn_blocking({
        let download_id = request.download_id;
        let staging_dir = request.staging_dir.clone();
        let cancel = cancel.clone();
        let network_error = Arc::clone(&network_error);
        let config = coordinator.config.clone();
        move || {
            run_blocking_writer(BlockingWriterArgs {
                download_id,
                staging_dir,
                rx,
                cancel,
                network_error,
                encrypted: validated.encrypted,
                reservation,
                config,
                content_type,
            })
        }
    });

    let net_fut = pump_response_to_channel(PumpResponseArgs {
        response,
        tx,
        cancel: cancel.clone(),
        network_error: Arc::clone(&network_error),
        expected_content_length: content_length,
        effective_limit,
        config: &coordinator.config,
        reporter: &reporter,
    });

    let (net_res, writer_join) = tokio::join!(net_fut, writer_handle);
    let writer_res = writer_join.map_err(|_| DownloadError::Internal)?;

    match writer_res {
        Ok(completed) => {
            if cancel.is_cancelled() {
                let _ = fs::remove_file(request.staging_dir.join(&completed.staged_filename));
                return Err(DownloadError::Cancelled);
            }
            if let Err(err) = net_res {
                let _ = fs::remove_file(request.staging_dir.join(&completed.staged_filename));
                return Err(err);
            }
            Ok(completed)
        }
        Err(writer_err) => {
            if cancel.is_cancelled() {
                return Err(DownloadError::Cancelled);
            }
            match writer_err {
                DownloadError::DiskFull | DownloadError::IntegrityMismatch => Err(writer_err),
                other => match net_res {
                    Err(net_err) => Err(net_err),
                    Ok(()) => Err(other),
                },
            }
        }
    }
}

/// Stream a Matrix media download (plain or V2 E2EE) to a verified file in `request.staging_dir`.
pub(crate) async fn download_to_staged_file(
    client: &matrix_sdk::Client,
    retired: CancellationToken,
    request: MediaDownloadRequest,
) -> Result<CompletedMediaDownload, MediaDownloadFailure> {
    download_with_coordinator(client, retired, request, MediaDownloadCoordinator::global())
        .await
        .map_err(MediaDownloadFailure::from_error)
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
                max_bytes: None,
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
    async fn e2ee_v2_single_pass_decrypt_and_channel_reader_invariants() {
        let plaintext: Vec<u8> = (0..(210 * 1024 + 13))
            .map(|i| ((i * 31) % 251) as u8)
            .collect();
        let expected_sha256 = format_sha256_hex(&Sha256::digest(&plaintext));
        let (ciphertext, source_json) = encrypt_blob(&plaintext, "mxc://example.org/enc1");

        // 1. Direct ChannelReader tests: empty Bytes chunks skipped & oversized tails buffered.
        let (tx, rx) = mpsc::channel::<Result<Bytes, DownloadError>>(16);
        let cancel = CancellationToken::new();
        let net_err = Arc::new(Mutex::new(None));
        let rec_err = Arc::new(Mutex::new(None));

        let ct_for_sender = ciphertext.clone();
        let sender = tokio::spawn(async move {
            // Interleave empty chunks before, between, and after oversized chunks.
            tx.send(Ok(Bytes::new())).await.expect("send empty 1");
            for chunk in ct_for_sender.chunks(4096) {
                tx.send(Ok(Bytes::new())).await.expect("send empty mid");
                tx.send(Ok(Bytes::copy_from_slice(chunk)))
                    .await
                    .expect("send chunk");
            }
            tx.send(Ok(Bytes::new())).await.expect("send empty end");
            drop(tx);
        });

        let parsed: MediaSource = serde_json::from_str(&source_json).expect("parse source");
        let MediaSource::Encrypted(enc_file) = parsed else {
            panic!("expected encrypted source");
        };

        // Track reads after first Ok(0) to prove we break immediately on first EOF.
        let decrypt_res = tokio::task::spawn_blocking(move || {
            let mut reader = ChannelReader::new(rx, cancel, net_err, rec_err);
            let mut decryptor =
                AttachmentDecryptor::new(&mut reader, (*enc_file).into()).expect("decryptor");
            // Intentionally tiny odd buffer size (137 bytes) to force tail buffering on every 4096-byte chunk.
            let mut small_buf = [0u8; 137];
            let mut out = Vec::new();
            let mut eof_count = 0usize;
            loop {
                match decryptor.read(&mut small_buf).expect("decrypt chunk") {
                    0 => {
                        eof_count += 1;
                        break;
                    }
                    n => out.extend_from_slice(&small_buf[..n]),
                }
            }
            (out, eof_count)
        })
        .await
        .expect("join blocking");
        sender.await.expect("join sender");
        assert_eq!(decrypt_res.1, 1);
        assert_eq!(decrypt_res.0, plaintext);

        // 2. End-to-end V2 E2EE download through HTTP server.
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
                max_bytes: None,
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
    async fn channel_reader_error_cancel_and_disk_full_exit_paths_leave_zero_residue() {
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
                max_bytes: None,
                cancel: CancellationToken::new(),
                progress: None,
            },
            &coordinator,
        )
        .await
        .expect_err("tampered ciphertext must fail");
        assert_eq!(err, DownloadError::IntegrityMismatch);
        assert!(staging_entries(staging.path()).is_empty());

        // Exit path 3: Cancel while E2EE ChannelReader::blocking_recv() is stalled mid-stream.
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
                // Allow the first 8 KiB chunk to enter ChannelReader so blocking_recv() is stalled.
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
                    max_bytes: None,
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
                    max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                    max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                        max_bytes: None,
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
                max_bytes: None,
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
                    max_bytes: None,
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
                max_bytes: None,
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
                max_bytes: None,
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
                        max_bytes: None,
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
                        max_bytes: None,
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
}
