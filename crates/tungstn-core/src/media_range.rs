//! Bounded HTTP byte-range fetching for inline Matrix media playback.
//!
//! Fetches individual chunks (at most `2 MiB` per call) from the account's
//! validated homeserver via `crate::net::ssrf::media_stream_client`,
//! supporting `HEAD` probes (with single `405` fallback to `GET Range: bytes=0-0`),
//! `206 Partial Content`, `200 OK` (bounded or immediate abort with
//! `range_unsupported: true`), `416 Range Not Satisfiable`, `If-Range`,
//! `Accept-Encoding: identity`, and single `M_UNKNOWN_TOKEN` refresh retry on v1.

use std::{
    collections::HashMap,
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use parking_lot::Mutex;
use reqwest::{
    Method, StatusCode,
    header::{ACCEPT_RANGES, ETAG, IF_RANGE, LAST_MODIFIED, RANGE},
};
use tokio::sync::Semaphore;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::media_download::{
    BuildMediaRequestError, CHUNK_TIMEOUT, HEADER_TIMEOUT, MAX_ERROR_BODY_BYTES, MatrixErrorBody,
    ParsedContentRange, ThroughputWindow, build_media_http_request, extract_advisory_content_type,
    extract_mxc_server, extract_sanitized_header_value, has_valid_identity_content_encoding,
    parse_content_length_header, parse_content_range_header, parse_retry_after_header_ms,
    sanitize_if_range_value,
};
use crate::net::ssrf::{self, media_stream_client};

/// Maximum bytes fetched in a single `fetch_media_range` call (2 MiB).
pub const MAX_RANGE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;

const DEFAULT_MIME_TYPE: &str = "application/octet-stream";
const DEFAULT_TOTAL_RANGE_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_RANGE_STALL_WINDOW: Duration = Duration::from_secs(30);
const DEFAULT_RANGE_MIN_THROUGHPUT_BYTES_PER_SEC: u64 = 1024;
const MAX_GLOBAL_ACTIVE_RANGES: usize = 8;
const MAX_ORIGIN_ACTIVE_RANGES: usize = 4;

/// Parameters for fetching a single bounded byte range (or `HEAD` probe) of an `mxc://` resource.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaRangeRequest {
    pub url: String,
    pub start: u64,
    pub max_bytes: Option<u64>,
    pub if_range: Option<String>,
    pub head_only: bool,
}

/// Result of a bounded byte-range fetch or `HEAD` probe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaRangeResult {
    pub status: u16,
    pub bytes: Vec<u8>,
    pub mime_type: String,
    pub start: u64,
    pub end: Option<u64>,
    pub total_size: Option<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub range_unsupported: bool,
}

/// Sanitized failures returned by [`crate::client::MediaHandle::fetch_range`].
///
/// Variants never embed raw URLs, access tokens, or upstream error bodies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MediaRangeError {
    InvalidSource,
    InvalidIfRange,
    NotFound,
    Forbidden,
    SessionInvalidated,
    RateLimited { retry_after_ms: Option<u64> },
    UpstreamServer { status: u16 },
    Timeout,
    Cancelled,
    Network,
}

#[derive(Clone, Copy)]
struct RangeConfig {
    header_timeout: Duration,
    chunk_timeout: Duration,
    total_timeout: Duration,
    stall_window: Duration,
    min_throughput_bytes_per_sec: u64,
}

impl Default for RangeConfig {
    fn default() -> Self {
        Self {
            header_timeout: HEADER_TIMEOUT,
            chunk_timeout: CHUNK_TIMEOUT,
            total_timeout: DEFAULT_TOTAL_RANGE_TIMEOUT,
            stall_window: DEFAULT_RANGE_STALL_WINDOW,
            min_throughput_bytes_per_sec: DEFAULT_RANGE_MIN_THROUGHPUT_BYTES_PER_SEC,
        }
    }
}

struct RangeCoordinator {
    global_semaphore: Arc<Semaphore>,
    max_per_origin: usize,
    per_origin: Mutex<HashMap<String, Weak<Semaphore>>>,
    config: RangeConfig,
}

impl RangeCoordinator {
    fn new(max_global: usize, max_per_origin: usize, config: RangeConfig) -> Self {
        Self {
            global_semaphore: Arc::new(Semaphore::new(max_global)),
            max_per_origin,
            per_origin: Mutex::new(HashMap::new()),
            config,
        }
    }

    fn global() -> &'static Arc<Self> {
        static GLOBAL: OnceLock<Arc<RangeCoordinator>> = OnceLock::new();
        GLOBAL.get_or_init(|| {
            Arc::new(Self::new(
                MAX_GLOBAL_ACTIVE_RANGES,
                MAX_ORIGIN_ACTIVE_RANGES,
                RangeConfig::default(),
            ))
        })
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
        MediaRangeError,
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
) -> Result<tokio::sync::OwnedSemaphorePermit, MediaRangeError> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(MediaRangeError::Cancelled),
        permit = semaphore.acquire_owned() => permit.map_err(|_| MediaRangeError::Network),
    }
}

impl From<BuildMediaRequestError> for MediaRangeError {
    fn from(error: BuildMediaRequestError) -> Self {
        match error {
            BuildMediaRequestError::InvalidSource => Self::InvalidSource,
            BuildMediaRequestError::SessionInvalidated => Self::SessionInvalidated,
            BuildMediaRequestError::Network => Self::Network,
            BuildMediaRequestError::Stalled => Self::Timeout,
            BuildMediaRequestError::Cancelled => Self::Cancelled,
        }
    }
}

/// Fetch a bounded byte range (or `HEAD` metadata probe) for an unencrypted `mxc://` resource.
pub(crate) async fn fetch_media_range(
    client: &matrix_sdk::Client,
    cancel: CancellationToken,
    request: MediaRangeRequest,
) -> Result<MediaRangeResult, MediaRangeError> {
    fetch_media_range_with_coordinator(client, cancel, request, RangeCoordinator::global()).await
}

async fn fetch_media_range_with_coordinator(
    client: &matrix_sdk::Client,
    cancel: CancellationToken,
    request: MediaRangeRequest,
    coordinator: &Arc<RangeCoordinator>,
) -> Result<MediaRangeResult, MediaRangeError> {
    if cancel.is_cancelled() {
        return Err(MediaRangeError::Cancelled);
    }

    let validated_url =
        crate::media::validated_mxc(&request.url).ok_or(MediaRangeError::InvalidSource)?;
    let origin_host = extract_mxc_server(validated_url).ok_or(MediaRangeError::InvalidSource)?;
    let max_len = request
        .max_bytes
        .unwrap_or(MAX_RANGE_CHUNK_BYTES)
        .clamp(1, MAX_RANGE_CHUNK_BYTES);

    let sanitized_if_range = match request.if_range.as_deref() {
        Some(raw) => Some(sanitize_if_range_value(raw).ok_or(MediaRangeError::InvalidIfRange)?),
        None => None,
    };

    let homeserver = client.homeserver();
    let http_client = media_stream_client(&homeserver).map_err(|_| MediaRangeError::Network)?;

    let config = coordinator.config;
    let deadline = Instant::now() + config.total_timeout;
    let work = execute_bounded_range_request(
        client,
        &http_client,
        validated_url,
        &origin_host,
        request.start,
        max_len,
        sanitized_if_range,
        request.head_only,
        &cancel,
        coordinator,
    );

    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(MediaRangeError::Cancelled),
        res = tokio::time::timeout_at(deadline, work) => match res {
            Ok(inner) => inner,
            Err(_) => Err(MediaRangeError::Timeout),
        },
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "Internal bounded execution helper separating deadline/cancellation wrapper from permit acquisition and HTTP dispatch"
)]
async fn execute_bounded_range_request(
    client: &matrix_sdk::Client,
    http_client: &reqwest::Client,
    validated_url: &str,
    origin_host: &str,
    start: u64,
    max_len: u64,
    sanitized_if_range: Option<reqwest::header::HeaderValue>,
    head_only: bool,
    cancel: &CancellationToken,
    coordinator: &Arc<RangeCoordinator>,
) -> Result<MediaRangeResult, MediaRangeError> {
    let (_origin_permit, _global_permit) = coordinator.acquire_permits(origin_host, cancel).await?;
    let config = coordinator.config;

    if head_only {
        return execute_head_probe(client, http_client, validated_url, start, cancel, config).await;
    }

    let range_end = start.saturating_add(max_len - 1);
    let range_header =
        reqwest::header::HeaderValue::from_str(&format!("bytes={start}-{range_end}"))
            .map_err(|_| MediaRangeError::InvalidSource)?;

    let response = send_range_http_request(
        client,
        http_client,
        validated_url,
        Method::GET,
        Some(&range_header),
        sanitized_if_range.as_ref(),
        false,
        cancel,
        config,
    )
    .await?;

    handle_range_get_response(response, start, max_len, cancel, config).await
}

async fn execute_head_probe(
    client: &matrix_sdk::Client,
    http_client: &reqwest::Client,
    mxc_uri: &str,
    start: u64,
    cancel: &CancellationToken,
    config: RangeConfig,
) -> Result<MediaRangeResult, MediaRangeError> {
    let response = send_range_http_request(
        client,
        http_client,
        mxc_uri,
        Method::HEAD,
        None,
        None,
        true,
        cancel,
        config,
    )
    .await?;

    if response.status() == StatusCode::METHOD_NOT_ALLOWED {
        drop(response);
        let probe_range = reqwest::header::HeaderValue::from_static("bytes=0-0");
        let fallback = send_range_http_request(
            client,
            http_client,
            mxc_uri,
            Method::GET,
            Some(&probe_range),
            None,
            false,
            cancel,
            config,
        )
        .await?;
        return extract_head_fallback_result(fallback, start);
    }

    extract_head_result(response, start)
}

fn accept_ranges_disallowed(headers: &reqwest::header::HeaderMap) -> bool {
    headers
        .get_all(ACCEPT_RANGES)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .any(|raw| {
            raw.split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("none"))
        })
}

fn common_headers(
    headers: &reqwest::header::HeaderMap,
) -> (String, Option<String>, Option<String>) {
    let mime_type =
        extract_advisory_content_type(headers).unwrap_or_else(|| DEFAULT_MIME_TYPE.to_owned());
    let etag = extract_sanitized_header_value(headers, ETAG);
    let last_modified = extract_sanitized_header_value(headers, LAST_MODIFIED);
    (mime_type, etag, last_modified)
}

fn extract_head_result(
    response: reqwest::Response,
    start: u64,
) -> Result<MediaRangeResult, MediaRangeError> {
    let status = response.status();
    let headers = response.headers();
    let (mime_type, etag, last_modified) = common_headers(headers);

    match status {
        StatusCode::OK => {
            if !has_valid_identity_content_encoding(headers) {
                return Err(MediaRangeError::Network);
            }
            let total_size = parse_content_length_header(headers);
            let range_unsupported = accept_ranges_disallowed(headers);
            Ok(MediaRangeResult {
                status: 200,
                bytes: Vec::new(),
                mime_type,
                start,
                end: None,
                total_size,
                etag,
                last_modified,
                range_unsupported,
            })
        }
        StatusCode::PARTIAL_CONTENT => {
            if !has_valid_identity_content_encoding(headers) {
                return Err(MediaRangeError::Network);
            }
            let total_size = match parse_content_range_header(headers) {
                Ok(Some(ParsedContentRange::Range { total, .. })) => total,
                Ok(Some(ParsedContentRange::Unsatisfied { total })) => Some(total),
                Ok(None) => parse_content_length_header(headers),
                Err(()) => return Err(MediaRangeError::Network),
            };
            Ok(MediaRangeResult {
                status: 206,
                bytes: Vec::new(),
                mime_type,
                start,
                end: None,
                total_size,
                etag,
                last_modified,
                range_unsupported: false,
            })
        }
        StatusCode::RANGE_NOT_SATISFIABLE => {
            let total_size = match parse_content_range_header(headers) {
                Ok(Some(ParsedContentRange::Unsatisfied { total })) => Some(total),
                _ => None,
            };
            Ok(MediaRangeResult {
                status: 416,
                bytes: Vec::new(),
                mime_type,
                start,
                end: None,
                total_size,
                etag,
                last_modified,
                range_unsupported: false,
            })
        }
        _ => Err(MediaRangeError::Network),
    }
}

fn extract_head_fallback_result(
    response: reqwest::Response,
    start: u64,
) -> Result<MediaRangeResult, MediaRangeError> {
    let status = response.status();
    let headers = response.headers();
    let (mime_type, etag, last_modified) = common_headers(headers);

    let result = match status {
        StatusCode::PARTIAL_CONTENT => {
            if !has_valid_identity_content_encoding(headers) {
                return Err(MediaRangeError::Network);
            }
            let total_size = match parse_content_range_header(headers) {
                Ok(Some(ParsedContentRange::Range {
                    start: 0,
                    end: 0,
                    total,
                })) => total,
                _ => return Err(MediaRangeError::Network),
            };
            Ok(MediaRangeResult {
                status: 206,
                bytes: Vec::new(),
                mime_type,
                start,
                end: None,
                total_size,
                etag,
                last_modified,
                range_unsupported: false,
            })
        }
        StatusCode::OK => {
            if !has_valid_identity_content_encoding(headers) {
                return Err(MediaRangeError::Network);
            }
            let total_size = parse_content_length_header(headers);
            Ok(MediaRangeResult {
                status: 200,
                bytes: Vec::new(),
                mime_type,
                start,
                end: None,
                total_size,
                etag,
                last_modified,
                range_unsupported: true,
            })
        }
        StatusCode::RANGE_NOT_SATISFIABLE => {
            let total_size = match parse_content_range_header(headers) {
                Ok(Some(ParsedContentRange::Unsatisfied { total })) => Some(total),
                _ => None,
            };
            Ok(MediaRangeResult {
                status: 416,
                bytes: Vec::new(),
                mime_type,
                start,
                end: None,
                total_size,
                etag,
                last_modified,
                range_unsupported: false,
            })
        }
        _ => Err(MediaRangeError::Network),
    };
    drop(response);
    result
}

async fn handle_range_get_response(
    response: reqwest::Response,
    start: u64,
    max_len: u64,
    cancel: &CancellationToken,
    config: RangeConfig,
) -> Result<MediaRangeResult, MediaRangeError> {
    let status = response.status();
    let headers = response.headers();
    let (mime_type, etag, last_modified) = common_headers(headers);

    match status {
        StatusCode::PARTIAL_CONTENT => {
            if !has_valid_identity_content_encoding(headers) {
                return Err(MediaRangeError::Network);
            }
            let Ok(Some(ParsedContentRange::Range {
                start: resp_start,
                end: resp_end,
                total,
            })) = parse_content_range_header(headers)
            else {
                return Err(MediaRangeError::Network);
            };
            if resp_start != start || resp_end < resp_start {
                return Err(MediaRangeError::Network);
            }
            let expected_len = resp_end
                .checked_sub(resp_start)
                .and_then(|diff| diff.checked_add(1))
                .ok_or(MediaRangeError::Network)?;
            if expected_len > max_len {
                return Err(MediaRangeError::Network);
            }
            if let Some(content_length) = parse_content_length_header(headers)
                && content_length != expected_len
            {
                return Err(MediaRangeError::Network);
            }

            let bytes = read_exact_bounded(response, expected_len, cancel, config).await?;
            Ok(MediaRangeResult {
                status: 206,
                bytes,
                mime_type,
                start: resp_start,
                end: Some(resp_end),
                total_size: total,
                etag,
                last_modified,
                range_unsupported: false,
            })
        }
        StatusCode::OK => {
            if !has_valid_identity_content_encoding(headers) {
                return Err(MediaRangeError::Network);
            }
            let content_length = parse_content_length_header(headers);
            if start > 0 || content_length.is_some_and(|len| len > max_len) {
                drop(response);
                return Ok(MediaRangeResult {
                    status: 200,
                    bytes: Vec::new(),
                    mime_type,
                    start,
                    end: None,
                    total_size: content_length,
                    etag,
                    last_modified,
                    range_unsupported: true,
                });
            }

            match read_bounded_up_to(response, max_len, content_length, cancel, config).await? {
                BoundedReadOutcome::WithinLimit(bytes) => {
                    let len = bytes.len() as u64;
                    Ok(MediaRangeResult {
                        status: 200,
                        bytes,
                        mime_type,
                        start: 0,
                        end: len.checked_sub(1),
                        total_size: Some(len),
                        etag,
                        last_modified,
                        range_unsupported: false,
                    })
                }
                BoundedReadOutcome::ExceededLimit => Ok(MediaRangeResult {
                    status: 200,
                    bytes: Vec::new(),
                    mime_type,
                    start: 0,
                    end: None,
                    total_size: content_length,
                    etag,
                    last_modified,
                    range_unsupported: true,
                }),
            }
        }
        StatusCode::RANGE_NOT_SATISFIABLE => {
            let total_size = match parse_content_range_header(headers) {
                Ok(Some(ParsedContentRange::Unsatisfied { total })) => Some(total),
                _ => None,
            };
            drop(response);
            Ok(MediaRangeResult {
                status: 416,
                bytes: Vec::new(),
                mime_type,
                start,
                end: None,
                total_size,
                etag,
                last_modified,
                range_unsupported: false,
            })
        }
        _ => Err(MediaRangeError::Network),
    }
}

enum BoundedReadOutcome {
    WithinLimit(Vec<u8>),
    ExceededLimit,
}

async fn read_exact_bounded(
    mut response: reqwest::Response,
    expected_len: u64,
    cancel: &CancellationToken,
    config: RangeConfig,
) -> Result<Vec<u8>, MediaRangeError> {
    let expected_usize = usize::try_from(expected_len).map_err(|_| MediaRangeError::Network)?;
    let mut out = Vec::with_capacity(expected_usize.min(64 * 1024));
    let mut throughput =
        ThroughputWindow::new(config.stall_window, config.min_throughput_bytes_per_sec);
    loop {
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(MediaRangeError::Cancelled),
            chunk = tokio::time::timeout(config.chunk_timeout, response.chunk()) => chunk,
        };
        match next {
            Ok(Ok(Some(chunk))) => {
                if chunk.is_empty() {
                    continue;
                }
                if !throughput.record_within_floor(chunk.len() as u64, Instant::now()) {
                    return Err(MediaRangeError::Timeout);
                }
                let next_len = out
                    .len()
                    .checked_add(chunk.len())
                    .ok_or(MediaRangeError::Network)?;
                if next_len > expected_usize {
                    return Err(MediaRangeError::Network);
                }
                out.extend_from_slice(&chunk);
            }
            Ok(Ok(None)) => {
                if out.len() != expected_usize {
                    return Err(MediaRangeError::Network);
                }
                return Ok(out);
            }
            Ok(Err(error)) => {
                return Err(if error.is_timeout() {
                    MediaRangeError::Timeout
                } else {
                    MediaRangeError::Network
                });
            }
            Err(_) => return Err(MediaRangeError::Timeout),
        }
    }
}

async fn read_bounded_up_to(
    mut response: reqwest::Response,
    max_len: u64,
    expected_content_length: Option<u64>,
    cancel: &CancellationToken,
    config: RangeConfig,
) -> Result<BoundedReadOutcome, MediaRangeError> {
    let max_usize = usize::try_from(max_len).map_err(|_| MediaRangeError::Network)?;
    let initial_cap = expected_content_length
        .and_then(|len| usize::try_from(len).ok())
        .map_or(0, |len| len.min(max_usize).min(64 * 1024));
    let mut out = Vec::with_capacity(initial_cap);
    let mut throughput =
        ThroughputWindow::new(config.stall_window, config.min_throughput_bytes_per_sec);
    loop {
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(MediaRangeError::Cancelled),
            chunk = tokio::time::timeout(config.chunk_timeout, response.chunk()) => chunk,
        };
        match next {
            Ok(Ok(Some(chunk))) => {
                if chunk.is_empty() {
                    continue;
                }
                if !throughput.record_within_floor(chunk.len() as u64, Instant::now()) {
                    return Err(MediaRangeError::Timeout);
                }
                let next_len = out.len().saturating_add(chunk.len());
                if next_len > max_usize {
                    drop(response);
                    return Ok(BoundedReadOutcome::ExceededLimit);
                }
                out.extend_from_slice(&chunk);
            }
            Ok(Ok(None)) => {
                if let Some(expected) = expected_content_length
                    && out.len() as u64 != expected
                {
                    return Err(MediaRangeError::Network);
                }
                return Ok(BoundedReadOutcome::WithinLimit(out));
            }
            Ok(Err(error)) => {
                return Err(if error.is_timeout() {
                    MediaRangeError::Timeout
                } else {
                    MediaRangeError::Network
                });
            }
            Err(_) => return Err(MediaRangeError::Timeout),
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "Internal HTTP dispatch helper bundling method, headers, and retry flags cleanly"
)]
async fn send_range_http_request(
    client: &matrix_sdk::Client,
    http_client: &reqwest::Client,
    mxc_uri: &str,
    method: Method,
    range_header: Option<&reqwest::header::HeaderValue>,
    if_range_header: Option<&reqwest::header::HeaderValue>,
    allow_method_not_allowed: bool,
    cancel: &CancellationToken,
    config: RangeConfig,
) -> Result<reqwest::Response, MediaRangeError> {
    for attempt in 0..2u8 {
        if cancel.is_cancelled() {
            return Err(MediaRangeError::Cancelled);
        }
        let (mut request, is_v1) = build_media_http_request(
            client,
            mxc_uri,
            method.clone(),
            cancel,
            config.header_timeout,
        )
        .await?;

        if let Some(range) = range_header {
            request.headers_mut().insert(RANGE, range.clone());
        }
        if let Some(if_range) = if_range_header {
            request.headers_mut().insert(IF_RANGE, if_range.clone());
        }

        let response = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(MediaRangeError::Cancelled),
            res = tokio::time::timeout(config.header_timeout, http_client.execute(request)) => {
                match res {
                    Ok(Ok(response)) => response,
                    Ok(Err(error)) => {
                        return Err(if error.is_timeout() {
                            MediaRangeError::Timeout
                        } else {
                            MediaRangeError::Network
                        });
                    }
                    Err(_) => return Err(MediaRangeError::Timeout),
                }
            }
        };

        let status = response.status();
        if matches!(
            status,
            StatusCode::OK | StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE
        ) || (allow_method_not_allowed && status == StatusCode::METHOD_NOT_ALLOWED)
        {
            return Ok(response);
        }

        let should_retry = map_non_success_range_response(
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
    Err(MediaRangeError::SessionInvalidated)
}

async fn map_non_success_range_response(
    client: &matrix_sdk::Client,
    response: reqwest::Response,
    is_v1: bool,
    attempt: u8,
    cancel: &CancellationToken,
    chunk_timeout: Duration,
) -> Result<bool, MediaRangeError> {
    let status = response.status();
    if status.is_redirection() {
        return Err(MediaRangeError::Network);
    }
    let header_retry_after = parse_retry_after_header_ms(response.headers());
    let body = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(MediaRangeError::Cancelled),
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
                () = cancel.cancelled() => return Err(MediaRangeError::Cancelled),
                res = client.refresh_access_token() => res,
            };
            if refreshed.is_ok() {
                return Ok(true);
            }
        }
        return Err(MediaRangeError::SessionInvalidated);
    }
    if status == StatusCode::NOT_FOUND {
        return Err(MediaRangeError::NotFound);
    }
    if status == StatusCode::FORBIDDEN {
        return Err(MediaRangeError::Forbidden);
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        let retry_after_ms = parsed
            .as_ref()
            .and_then(|b| b.retry_after_ms)
            .or(header_retry_after);
        return Err(MediaRangeError::RateLimited { retry_after_ms });
    }
    if status.is_server_error() {
        return Err(MediaRangeError::UpstreamServer {
            status: status.as_u16(),
        });
    }
    Err(MediaRangeError::Network)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use matrix_sdk::authentication::matrix::MatrixSession;
    use matrix_sdk::ruma::{DeviceId, UserId};
    use matrix_sdk::{Client, SessionMeta, SessionTokens};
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

    #[tokio::test]
    async fn fetches_206_chunked_range_and_virtual_seek_beyond_64_mib() {
        let (server, client) = mock_v1_server_and_client(None).await;

        let chunk = b"hello-range-chunk".to_vec();
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/vid1"))
            .and(header("accept-encoding", "identity"))
            .and(header("range", "bytes=1024-2047"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-type", "video/mp4")
                    .insert_header(
                        "content-range",
                        format!("bytes 1024-{}/10000", 1024 + chunk.len() - 1),
                    )
                    .insert_header("etag", "\"v1-etag\"")
                    .insert_header("last-modified", "Wed, 21 Oct 2026 07:28:00 GMT")
                    .set_body_bytes(chunk.clone()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let res = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/vid1".to_owned(),
                start: 1024,
                max_bytes: Some(1024),
                if_range: None,
                head_only: false,
            },
        )
        .await
        .expect("206 range fetch should succeed");

        assert_eq!(res.status, 206);
        assert_eq!(res.bytes, chunk);
        assert_eq!(res.mime_type, "video/mp4");
        assert_eq!(res.start, 1024);
        assert_eq!(res.end, Some(1024 + chunk.len() as u64 - 1));
        assert_eq!(res.total_size, Some(10_000));
        assert_eq!(res.etag.as_deref(), Some("\"v1-etag\""));
        assert_eq!(
            res.last_modified.as_deref(),
            Some("Wed, 21 Oct 2026 07:28:00 GMT")
        );
        assert!(!res.range_unsupported);

        // Seek far beyond 64 MiB (100 MiB offset) with max_bytes > 2 MiB clamped to 2 MiB.
        const SEEK_OFFSET: u64 = 100 * 1024 * 1024;
        const VIRTUAL_TOTAL: u64 = 500 * 1024 * 1024;
        let expected_end = SEEK_OFFSET + MAX_RANGE_CHUNK_BYTES - 1;
        let virtual_tail = vec![0x7Au8; 4096];
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/huge_video",
            ))
            .and(header(
                "range",
                format!("bytes={SEEK_OFFSET}-{expected_end}").as_str(),
            ))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-type", "video/webm")
                    .insert_header(
                        "content-range",
                        format!(
                            "bytes {SEEK_OFFSET}-{}/{VIRTUAL_TOTAL}",
                            SEEK_OFFSET + virtual_tail.len() as u64 - 1
                        ),
                    )
                    .set_body_bytes(virtual_tail.clone()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let big = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/huge_video".to_owned(),
                start: SEEK_OFFSET,
                max_bytes: Some(10 * 1024 * 1024), // clamped to 2 MiB
                if_range: None,
                head_only: false,
            },
        )
        .await
        .expect(">64 MiB virtual range seek should succeed");

        assert_eq!(big.status, 206);
        assert_eq!(big.bytes, virtual_tail);
        assert_eq!(big.start, SEEK_OFFSET);
        assert_eq!(big.end, Some(SEEK_OFFSET + virtual_tail.len() as u64 - 1));
        assert_eq!(big.total_size, Some(VIRTUAL_TOTAL));
        assert!(!big.range_unsupported);
    }

    #[tokio::test]
    async fn handles_200_small_response_and_aborts_200_oversized_or_nonzero_start_without_oom() {
        let (server, client) = mock_v1_server_and_client(None).await;

        // 1. Small 200 OK at start=0 returns full bytes with range_unsupported=false.
        let small_body = b"tiny-audio-clip".to_vec();
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/small"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "audio/ogg")
                    .set_body_bytes(small_body.clone()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let small = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/small".to_owned(),
                start: 0,
                max_bytes: Some(1024),
                if_range: None,
                head_only: false,
            },
        )
        .await
        .expect("small 200 should succeed");
        assert_eq!(small.status, 200);
        assert_eq!(small.bytes, small_body);
        assert_eq!(small.start, 0);
        assert_eq!(small.end, Some(small_body.len() as u64 - 1));
        assert_eq!(small.total_size, Some(small_body.len() as u64));
        assert!(!small.range_unsupported);

        // 2. 200 OK with Content-Length > max_bytes aborts immediately without reading body.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let raw_client = mock_client_for_url(&base_url, None).await;
        let wrote_past_limit = Arc::new(AtomicBool::new(false));
        let wrote_past_limit_srv = Arc::clone(&wrote_past_limit);

        let tcp_server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let flag = Arc::clone(&wrote_past_limit_srv);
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
                    } else if req.contains("/oversized_cl") {
                        // Advertise 500 MiB; client must abort before reading any body.
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 524288000\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        let chunk = vec![0xAAu8; 64 * 1024];
                        let mut sent = 0usize;
                        while sent < 20 * 1024 * 1024 {
                            if peer.write_all(&chunk).await.is_err() {
                                break;
                            }
                            sent += chunk.len();
                        }
                        if sent >= 20 * 1024 * 1024 {
                            flag.store(true, Ordering::Release);
                        }
                    } else if req.contains("/oversized_chunked") {
                        // Unknown length chunked body exceeding max_bytes (1024).
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        let block = vec![b'z'; 1024];
                        for _ in 0..100 {
                            if peer.write_all(b"400\r\n").await.is_err()
                                || peer.write_all(&block).await.is_err()
                                || peer.write_all(b"\r\n").await.is_err()
                            {
                                break;
                            }
                        }
                        let _ = peer.write_all(b"0\r\n\r\n").await;
                    } else if req.contains("/nonzero_start") {
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 2048\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        let _ = peer.write_all(&vec![0x11u8; 2048]).await;
                    }
                });
            }
        });

        let oversized = timeout(
            Duration::from_secs(5),
            fetch_media_range(
                &raw_client,
                CancellationToken::new(),
                MediaRangeRequest {
                    url: "mxc://example.org/oversized_cl".to_owned(),
                    start: 0,
                    max_bytes: Some(1024),
                    if_range: None,
                    head_only: false,
                },
            ),
        )
        .await
        .expect("oversized 200 must abort promptly")
        .expect("oversized 200 returns range_unsupported");
        assert_eq!(oversized.status, 200);
        assert!(oversized.bytes.is_empty());
        assert_eq!(oversized.end, None);
        assert_eq!(oversized.total_size, Some(524_288_000));
        assert!(oversized.range_unsupported);
        assert!(!wrote_past_limit.load(Ordering::Acquire));

        let chunked = timeout(
            Duration::from_secs(5),
            fetch_media_range(
                &raw_client,
                CancellationToken::new(),
                MediaRangeRequest {
                    url: "mxc://example.org/oversized_chunked".to_owned(),
                    start: 0,
                    max_bytes: Some(1024),
                    if_range: None,
                    head_only: false,
                },
            ),
        )
        .await
        .expect("oversized chunked 200 must abort promptly")
        .expect("oversized chunked returns range_unsupported");
        assert_eq!(chunked.status, 200);
        assert!(chunked.bytes.is_empty());
        assert_eq!(chunked.end, None);
        assert_eq!(chunked.total_size, None);
        assert!(chunked.range_unsupported);

        let nonzero = fetch_media_range(
            &raw_client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/nonzero_start".to_owned(),
                start: 512,
                max_bytes: Some(1024),
                if_range: None,
                head_only: false,
            },
        )
        .await
        .expect("200 on nonzero start returns range_unsupported");
        assert_eq!(nonzero.status, 200);
        assert!(nonzero.bytes.is_empty());
        assert_eq!(nonzero.start, 512);
        assert_eq!(nonzero.end, None);
        assert_eq!(nonzero.total_size, Some(2048));
        assert!(nonzero.range_unsupported);

        tcp_server.abort();
    }

    #[tokio::test]
    async fn handles_416_head_and_405_fallback_if_range_and_sanitization() {
        let (server, client) = mock_v1_server_and_client(None).await;

        // 1. 416 Range Not Satisfiable.
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/eof"))
            .respond_with(
                ResponseTemplate::new(416)
                    .insert_header("content-range", "bytes */4096")
                    .insert_header("etag", "\"eof-tag\""),
            )
            .expect(1)
            .mount(&server)
            .await;

        let eof = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/eof".to_owned(),
                start: 8192,
                max_bytes: Some(1024),
                if_range: None,
                head_only: false,
            },
        )
        .await
        .expect("416 should return structured result");
        assert_eq!(eof.status, 416);
        assert!(eof.bytes.is_empty());
        assert_eq!(eof.start, 8192);
        assert_eq!(eof.end, None);
        assert_eq!(eof.total_size, Some(4096));
        assert_eq!(eof.etag.as_deref(), Some("\"eof-tag\""));
        assert!(!eof.range_unsupported);

        // 2. HEAD probe success.
        Mock::given(method("HEAD"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/head_ok",
            ))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "video/mp4")
                    .insert_header("content-length", "123456789")
                    .insert_header("accept-ranges", "bytes")
                    .insert_header("etag", "\"head-etag\""),
            )
            .expect(1)
            .mount(&server)
            .await;

        let head = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/head_ok".to_owned(),
                start: 0,
                max_bytes: None,
                if_range: None,
                head_only: true,
            },
        )
        .await
        .expect("HEAD probe should succeed");
        assert_eq!(head.status, 200);
        assert!(head.bytes.is_empty());
        assert_eq!(head.mime_type, "video/mp4");
        assert_eq!(head.total_size, Some(123_456_789));
        assert_eq!(head.etag.as_deref(), Some("\"head-etag\""));
        assert!(!head.range_unsupported);

        // 3. HEAD returning 405 falls back once to GET Range: bytes=0-0.
        Mock::given(method("HEAD"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/no_head",
            ))
            .respond_with(ResponseTemplate::new(405))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/no_head",
            ))
            .and(header("range", "bytes=0-0"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-type", "audio/mpeg")
                    .insert_header("content-range", "bytes 0-0/987654")
                    .insert_header("etag", "\"fb-etag\"")
                    .set_body_bytes(vec![0xFF]),
            )
            .expect(1)
            .mount(&server)
            .await;

        let fallback = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/no_head".to_owned(),
                start: 0,
                max_bytes: None,
                if_range: None,
                head_only: true,
            },
        )
        .await
        .expect("405 fallback should succeed");
        assert_eq!(fallback.status, 206);
        assert!(fallback.bytes.is_empty());
        assert_eq!(fallback.mime_type, "audio/mpeg");
        assert_eq!(fallback.total_size, Some(987_654));
        assert_eq!(fallback.etag.as_deref(), Some("\"fb-etag\""));
        assert!(!fallback.range_unsupported);

        // 4. If-Range forwarded when valid; control chars/CRLF rejected before network.
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/with_if_range",
            ))
            .and(header("if-range", "\"stable-v1\""))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-range", "bytes 0-3/10")
                    .set_body_bytes(b"abcd".to_vec()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let ok_if_range = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/with_if_range".to_owned(),
                start: 0,
                max_bytes: Some(4),
                if_range: Some("\"stable-v1\"".to_owned()),
                head_only: false,
            },
        )
        .await
        .expect("valid If-Range should succeed");
        assert_eq!(ok_if_range.bytes, b"abcd");

        for bad in ["\"abc\"\r\nX-Injected: 1", "bad\nline", "nul\0byte", "   "] {
            let err = fetch_media_range(
                &client,
                CancellationToken::new(),
                MediaRangeRequest {
                    url: "mxc://example.org/with_if_range".to_owned(),
                    start: 0,
                    max_bytes: Some(4),
                    if_range: Some(bad.to_owned()),
                    head_only: false,
                },
            )
            .await
            .expect_err("control chars / empty If-Range must be rejected");
            assert_eq!(err, MediaRangeError::InvalidIfRange);
        }
    }

    #[tokio::test]
    async fn retries_m_unknown_token_once_rejects_gzip_and_cancels_on_retirement() {
        // 1. M_UNKNOWN_TOKEN single retry on v1.
        let (server, client) = mock_v1_server_and_client(Some("refresh-1")).await;
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/refresh"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "access_token": "refreshed-token",
                "refresh_token": "refresh-2"
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/refresh_range",
            ))
            .and(header("authorization", "Bearer initial-access-token"))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({
                "errcode": "M_UNKNOWN_TOKEN"
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/refresh_range",
            ))
            .and(header("authorization", "Bearer refreshed-token"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-range", "bytes 0-2/3")
                    .set_body_bytes(b"xyz".to_vec()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let refreshed = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/refresh_range".to_owned(),
                start: 0,
                max_bytes: Some(1024),
                if_range: None,
                head_only: false,
            },
        )
        .await
        .expect("v1 M_UNKNOWN_TOKEN should retry once");
        assert_eq!(refreshed.bytes, b"xyz");

        // 2. Content-Encoding: gzip rejected.
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/gzip_range",
            ))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-encoding", "gzip")
                    .insert_header("content-range", "bytes 0-3/10")
                    .set_body_bytes(b"gzip".to_vec()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let gzip_err = fetch_media_range(
            &client,
            CancellationToken::new(),
            MediaRangeRequest {
                url: "mxc://example.org/gzip_range".to_owned(),
                start: 0,
                max_bytes: Some(1024),
                if_range: None,
                head_only: false,
            },
        )
        .await
        .expect_err("Content-Encoding: gzip must be rejected");
        assert_eq!(gzip_err, MediaRangeError::Network);

        // 3. Status error mappings (404, 403, 429, 502).
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/e404"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/e403"))
            .respond_with(ResponseTemplate::new(403))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/e429"))
            .respond_with(ResponseTemplate::new(429).set_body_json(json!({
                "errcode": "M_LIMIT_EXCEEDED",
                "retry_after_ms": 3200
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/e502"))
            .respond_with(ResponseTemplate::new(502))
            .mount(&server)
            .await;

        for (id, expected) in [
            ("e404", MediaRangeError::NotFound),
            ("e403", MediaRangeError::Forbidden),
            (
                "e429",
                MediaRangeError::RateLimited {
                    retry_after_ms: Some(3200),
                },
            ),
            ("e502", MediaRangeError::UpstreamServer { status: 502 }),
        ] {
            let err = fetch_media_range(
                &client,
                CancellationToken::new(),
                MediaRangeRequest {
                    url: format!("mxc://example.org/{id}"),
                    start: 0,
                    max_bytes: Some(1024),
                    if_range: None,
                    head_only: false,
                },
            )
            .await
            .expect_err("non-2xx must map cleanly");
            assert_eq!(err, expected, "case {id}");
        }

        // 4. ClientRuntime retirement cancels in-flight range fetch immediately.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let stall_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let stall_client = mock_client_for_url(&stall_url, None).await;
        let (connected_tx, connected_rx) = tokio::sync::oneshot::channel::<()>();
        let connected_tx = Arc::new(parking_lot::Mutex::new(Some(connected_tx)));

        let stall_server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let Ok(n) = peer.read(&mut buf).await else {
                    continue;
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
                    if let Some(tx) = connected_tx.lock().take() {
                        let _ = tx.send(());
                    }
                    let _ = peer
                        .write_all(
                            b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-99/100\r\nContent-Length: 100\r\n\r\npart",
                        )
                        .await;
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
            }
        });

        let data_dir = tempfile::tempdir().expect("data dir");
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
                "retire-range-client".to_owned(),
                stall_client,
                None,
            )))
            .expect("insert session");
        let auth_client = manager
            .resolve_authenticated_client(Some("retire-range-client"))
            .expect("resolve");
        let media = auth_client.media();

        let range_task = tokio::spawn(async move {
            media
                .fetch_range(MediaRangeRequest {
                    url: "mxc://example.org/slow_range".to_owned(),
                    start: 0,
                    max_bytes: Some(100),
                    if_range: None,
                    head_only: false,
                })
                .await
        });

        timeout(Duration::from_secs(5), connected_rx)
            .await
            .expect("wait for active range request")
            .expect("signal");

        let _ = runtime.retire_observers();

        let err = timeout(Duration::from_secs(5), range_task)
            .await
            .expect("range fetch must cancel promptly on retirement")
            .expect("join")
            .expect_err("retired range fetch must cancel");
        assert_eq!(err, MediaRangeError::Cancelled);

        stall_server.abort();
    }

    #[tokio::test]
    async fn enforces_total_deadline_and_low_throughput_floor_against_slowloris() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let client = mock_client_for_url(&base_url, None).await;

        let server = tokio::spawn(async move {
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
                    } else if req.contains("/slowloris_deadline_206") {
                        // Stream 1 KiB every 35ms (~29 KiB/s) so both chunk_timeout and
                        // min_throughput pass; ONLY total_timeout must cut this off.
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-999999/1000000\r\nContent-Length: 1000000\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        let block = vec![0x42u8; 1024];
                        for _ in 0..200 {
                            if peer.write_all(&block).await.is_err() {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(35)).await;
                        }
                    } else if req.contains("/trickle_206") {
                        // Drip 1 byte every 35ms (~28 B/s): below chunk_timeout and total_timeout,
                        // must trip ThroughputWindow floor in read_exact_bounded.
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-99999/100000\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        for _ in 0..200 {
                            if peer.write_all(b"a").await.is_err() {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(35)).await;
                        }
                    } else if req.contains("/trickle_200") {
                        // Same trickle over 200 OK to cover read_bounded_up_to.
                        let _ = peer
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        for _ in 0..200 {
                            if peer.write_all(b"b").await.is_err() {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(35)).await;
                        }
                    }
                });
            }
        });

        // 1. Total wall-clock deadline cuts off slow stream that beats chunk & throughput checks.
        let deadline_coord = Arc::new(RangeCoordinator::new(
            MAX_GLOBAL_ACTIVE_RANGES,
            MAX_ORIGIN_ACTIVE_RANGES,
            RangeConfig {
                header_timeout: Duration::from_secs(5),
                chunk_timeout: Duration::from_secs(5),
                total_timeout: Duration::from_millis(220),
                stall_window: Duration::from_secs(5),
                min_throughput_bytes_per_sec: 1024,
            },
        ));
        let start = Instant::now();
        let err = timeout(
            Duration::from_secs(3),
            fetch_media_range_with_coordinator(
                &client,
                CancellationToken::new(),
                MediaRangeRequest {
                    url: "mxc://example.org/slowloris_deadline_206".to_owned(),
                    start: 0,
                    max_bytes: Some(1_000_000),
                    if_range: None,
                    head_only: false,
                },
                &deadline_coord,
            ),
        )
        .await
        .expect("total deadline must bound request promptly")
        .expect_err("slowloris stream must time out");
        assert_eq!(err, MediaRangeError::Timeout);
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "expected prompt total deadline timeout, elapsed {:?}",
            start.elapsed()
        );

        // 2. Low-throughput floor cuts off 1-byte trickle on both 206 and 200 before total_timeout.
        let throughput_coord = Arc::new(RangeCoordinator::new(
            MAX_GLOBAL_ACTIVE_RANGES,
            MAX_ORIGIN_ACTIVE_RANGES,
            RangeConfig {
                header_timeout: Duration::from_secs(5),
                chunk_timeout: Duration::from_secs(5),
                total_timeout: Duration::from_secs(10),
                stall_window: Duration::from_millis(160),
                min_throughput_bytes_per_sec: 10_000,
            },
        ));

        for id in ["trickle_206", "trickle_200"] {
            let t0 = Instant::now();
            let err = timeout(
                Duration::from_secs(3),
                fetch_media_range_with_coordinator(
                    &client,
                    CancellationToken::new(),
                    MediaRangeRequest {
                        url: format!("mxc://example.org/{id}"),
                        start: 0,
                        max_bytes: Some(100_000),
                        if_range: None,
                        head_only: false,
                    },
                    &throughput_coord,
                ),
            )
            .await
            .expect("low-throughput stall must fire well before total_timeout")
            .expect_err("trickle stream must be rejected as Timeout");
            assert_eq!(err, MediaRangeError::Timeout, "case {id}");
            assert!(
                t0.elapsed() < Duration::from_secs(2),
                "case {id} took too long: {:?}",
                t0.elapsed()
            );
        }

        server.abort();
    }

    #[tokio::test]
    async fn enforces_bounded_global_and_per_origin_concurrency_and_cancels_queued_waiters() {
        use std::sync::atomic::AtomicUsize;

        // 1. Default global (8) and per-origin (4) caps across 10 concurrent requests.
        let (server, client) = mock_v1_server_and_client(None).await;
        let active_origin_a = Arc::new(AtomicUsize::new(0));
        let max_origin_a = Arc::new(AtomicUsize::new(0));
        let active_global = Arc::new(AtomicUsize::new(0));
        let max_global = Arc::new(AtomicUsize::new(0));

        for (origin, count) in [
            ("origin-a.example", 5usize),
            ("origin-b.example", 3usize),
            ("origin-c.example", 2usize),
        ] {
            for idx in 0..count {
                let is_a = origin == "origin-a.example";
                let active_a = Arc::clone(&active_origin_a);
                let max_a = Arc::clone(&max_origin_a);
                let active_g = Arc::clone(&active_global);
                let max_g = Arc::clone(&max_global);
                Mock::given(method("GET"))
                    .and(path(format!(
                        "/_matrix/client/v1/media/download/{origin}/r{idx}"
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
                        ResponseTemplate::new(206)
                            .insert_header("content-range", "bytes 0-1/2")
                            .set_body_bytes(b"ok".to_vec())
                    })
                    .mount(&server)
                    .await;
            }
        }

        let default_coord = Arc::new(RangeCoordinator::new(
            MAX_GLOBAL_ACTIVE_RANGES,
            MAX_ORIGIN_ACTIVE_RANGES,
            RangeConfig::default(),
        ));
        let mut tasks = Vec::new();
        for (origin, count) in [
            ("origin-a.example", 5usize),
            ("origin-b.example", 3usize),
            ("origin-c.example", 2usize),
        ] {
            for idx in 0..count {
                let client = client.clone();
                let coord = Arc::clone(&default_coord);
                let url = format!("mxc://{origin}/r{idx}");
                tasks.push(tokio::spawn(async move {
                    fetch_media_range_with_coordinator(
                        &client,
                        CancellationToken::new(),
                        MediaRangeRequest {
                            url,
                            start: 0,
                            max_bytes: Some(2),
                            if_range: None,
                            head_only: false,
                        },
                        &coord,
                    )
                    .await
                }));
            }
        }
        for task in tasks {
            let res = task
                .await
                .expect("join range task")
                .expect("concurrent range fetch should succeed");
            assert_eq!(res.bytes, b"ok");
        }
        assert!(
            max_origin_a.load(Ordering::Acquire) <= MAX_ORIGIN_ACTIVE_RANGES,
            "per-origin peak exceeded {}: {}",
            MAX_ORIGIN_ACTIVE_RANGES,
            max_origin_a.load(Ordering::Acquire)
        );
        assert!(
            max_global.load(Ordering::Acquire) <= MAX_GLOBAL_ACTIVE_RANGES,
            "global peak exceeded {}: {}",
            MAX_GLOBAL_ACTIVE_RANGES,
            max_global.load(Ordering::Acquire)
        );

        // 2. Queued waiter over limit waits cleanly, cancels cleanly, and does not block other origins.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url =
            crate::testing::loopback_fixture::endpoint(listener.local_addr().expect("addr"), false);
        let gated_client = mock_client_for_url(&base_url, None).await;

        let (hold_a_entered_tx, hold_a_entered_rx) = tokio::sync::oneshot::channel::<()>();
        let hold_a_entered_tx = Arc::new(Mutex::new(Some(hold_a_entered_tx)));
        let (hold_a_release_tx, hold_a_release_rx) = tokio::sync::oneshot::channel::<()>();
        let hold_a_release_rx = Arc::new(tokio::sync::Mutex::new(Some(hold_a_release_rx)));
        let (hold_b_entered_tx, hold_b_entered_rx) = tokio::sync::oneshot::channel::<()>();
        let hold_b_entered_tx = Arc::new(Mutex::new(Some(hold_b_entered_tx)));
        let (hold_b_release_tx, hold_b_release_rx) = tokio::sync::oneshot::channel::<()>();
        let hold_b_release_rx = Arc::new(tokio::sync::Mutex::new(Some(hold_b_release_rx)));
        let origin_a_hits = Arc::new(AtomicUsize::new(0));
        let origin_a_hits_srv = Arc::clone(&origin_a_hits);

        let gated_server = tokio::spawn(async move {
            loop {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let hold_a_entered = Arc::clone(&hold_a_entered_tx);
                let hold_a_release = Arc::clone(&hold_a_release_rx);
                let hold_b_entered = Arc::clone(&hold_b_entered_tx);
                let hold_b_release = Arc::clone(&hold_b_release_rx);
                let a_hits = Arc::clone(&origin_a_hits_srv);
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
                        return;
                    }
                    if req.contains("/origin-a.example/") {
                        a_hits.fetch_add(1, Ordering::AcqRel);
                    }
                    if req.contains("/hold_a") {
                        if let Some(tx) = hold_a_entered.lock().take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = hold_a_release.lock().await.take() {
                            let _ = rx.await;
                        }
                    } else if req.contains("/hold_b") {
                        if let Some(tx) = hold_b_entered.lock().take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = hold_b_release.lock().await.take() {
                            let _ = rx.await;
                        }
                    }
                    let _ = peer
                        .write_all(
                            b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-1/2\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await;
                });
            }
        });

        let small_coord = Arc::new(RangeCoordinator::new(2, 1, RangeConfig::default()));

        // Occupy origin-a's single permit.
        let hold_a_task = tokio::spawn({
            let client = gated_client.clone();
            let coord = Arc::clone(&small_coord);
            async move {
                fetch_media_range_with_coordinator(
                    &client,
                    CancellationToken::new(),
                    MediaRangeRequest {
                        url: "mxc://origin-a.example/hold_a".to_owned(),
                        start: 0,
                        max_bytes: Some(2),
                        if_range: None,
                        head_only: false,
                    },
                    &coord,
                )
                .await
            }
        });
        timeout(Duration::from_secs(5), hold_a_entered_rx)
            .await
            .expect("hold_a enters server")
            .expect("signal");

        // Second request to origin-a queues on per-origin semaphore and cancels immediately.
        let cancel_origin = CancellationToken::new();
        let queued_cancel_task = tokio::spawn({
            let client = gated_client.clone();
            let coord = Arc::clone(&small_coord);
            let cancel = cancel_origin.clone();
            async move {
                fetch_media_range_with_coordinator(
                    &client,
                    cancel,
                    MediaRangeRequest {
                        url: "mxc://origin-a.example/queued_cancel".to_owned(),
                        start: 0,
                        max_bytes: Some(2),
                        if_range: None,
                        head_only: false,
                    },
                    &coord,
                )
                .await
            }
        });
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(
            origin_a_hits.load(Ordering::Acquire),
            1,
            "queued origin-a waiter must not hit server while permit is held"
        );
        cancel_origin.cancel();
        let cancelled_err = timeout(Duration::from_secs(2), queued_cancel_task)
            .await
            .expect("cancelled waiter exits promptly")
            .expect("join")
            .expect_err("cancelled waiter returns Cancelled");
        assert_eq!(cancelled_err, MediaRangeError::Cancelled);

        // Third request to origin-a waits until hold_a releases.
        let queued_wait_task = tokio::spawn({
            let client = gated_client.clone();
            let coord = Arc::clone(&small_coord);
            async move {
                fetch_media_range_with_coordinator(
                    &client,
                    CancellationToken::new(),
                    MediaRangeRequest {
                        url: "mxc://origin-a.example/queued_wait".to_owned(),
                        start: 0,
                        max_bytes: Some(2),
                        if_range: None,
                        head_only: false,
                    },
                    &coord,
                )
                .await
            }
        });

        // Request to origin-b enters immediately (global cap = 2, origin-b free), filling global cap.
        let hold_b_task = tokio::spawn({
            let client = gated_client.clone();
            let coord = Arc::clone(&small_coord);
            async move {
                fetch_media_range_with_coordinator(
                    &client,
                    CancellationToken::new(),
                    MediaRangeRequest {
                        url: "mxc://origin-b.example/hold_b".to_owned(),
                        start: 0,
                        max_bytes: Some(2),
                        if_range: None,
                        head_only: false,
                    },
                    &coord,
                )
                .await
            }
        });
        timeout(Duration::from_secs(5), hold_b_entered_rx)
            .await
            .expect("origin-b must not be head-of-line blocked by origin-a")
            .expect("signal");

        // Request to origin-c queues on the saturated global semaphore and cancels cleanly.
        let cancel_global = CancellationToken::new();
        let global_wait_task = tokio::spawn({
            let client = gated_client.clone();
            let coord = Arc::clone(&small_coord);
            let cancel = cancel_global.clone();
            async move {
                fetch_media_range_with_coordinator(
                    &client,
                    cancel,
                    MediaRangeRequest {
                        url: "mxc://origin-c.example/global_wait".to_owned(),
                        start: 0,
                        max_bytes: Some(2),
                        if_range: None,
                        head_only: false,
                    },
                    &coord,
                )
                .await
            }
        });
        tokio::time::sleep(Duration::from_millis(60)).await;
        cancel_global.cancel();
        let global_cancel_err = timeout(Duration::from_secs(2), global_wait_task)
            .await
            .expect("cancelled global waiter exits promptly")
            .expect("join")
            .expect_err("cancelled global waiter returns Cancelled");
        assert_eq!(global_cancel_err, MediaRangeError::Cancelled);

        // Release both held requests; queued origin-a waiter completes once permit frees.
        let _ = hold_a_release_tx.send(());
        let _ = hold_b_release_tx.send(());

        assert_eq!(
            timeout(Duration::from_secs(5), hold_a_task)
                .await
                .expect("hold_a finishes")
                .expect("join")
                .expect("hold_a ok")
                .bytes,
            b"ok"
        );
        assert_eq!(
            timeout(Duration::from_secs(5), hold_b_task)
                .await
                .expect("hold_b finishes")
                .expect("join")
                .expect("hold_b ok")
                .bytes,
            b"ok"
        );
        assert_eq!(
            timeout(Duration::from_secs(5), queued_wait_task)
                .await
                .expect("queued origin-a finishes once permit released")
                .expect("join")
                .expect("queued ok")
                .bytes,
            b"ok"
        );
        assert_eq!(origin_a_hits.load(Ordering::Acquire), 2);

        gated_server.abort();
    }
}
