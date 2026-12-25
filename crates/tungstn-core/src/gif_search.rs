//! Scoped, SSRF-hardened execution, Matrix OpenID authentication, and encrypted
//! per-account API key authentication for Klipy and Tenor v2-compatible GIF search
//! endpoints.
//!
//! Unauthenticated, API-key-authenticated, and Matrix-OpenID-authenticated
//! `GET /v2/categories` / `GET /api/v2/categories` and `GET /v2/search` /
//! `GET /api/v2/search` requests — as well as Matrix OpenID token exchanges
//! (`POST /api/v2/auth/openid` / `POST /v2/auth/openid`) — execute entirely
//! inside Rust using the SSRF-hardened public HTTPS client, so neither raw Matrix
//! OpenID tokens, exchanged Bearer tokens, nor saved API keys are ever exposed
//! to the renderer process and the renderer never issues direct network `fetch()`
//! requests.

mod credentials;

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderValue};
use serde::Serialize;
use tokio::sync::watch;
use tokio::time::Instant;
use tungstn_ipc_types::{
    AuthenticatedGifSearchResponse, GifSearchAuthMode, GifSearchAuthStatus, GifSearchEndpointKind,
    PreferenceValue,
};
use url::{Host, Url};
use zeroize::{Zeroize as _, Zeroizing};

use crate::client::{ClientManager, MatrixOpenIdToken};
use crate::config::{self, PreferenceStore};
use crate::error::CoreError;
use crate::net::ssrf::{public_client_builder, read_limited, validate_public_url};

use credentials::GifSearchApiKey;
pub use credentials::GifSearchCredentialStore;

const MAX_BASE_URL_BYTES: usize = 2048;
const MAX_QUERY_CHARS: usize = 256;
const MAX_POS_CHARS: usize = 256;
const MAX_SEARCH_LIMIT: u32 = 24;
const MAX_AUTH_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_SEARCH_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_BEARER_TOKEN_LEN: usize = 512;
const MAX_AUTH_CACHE_ENTRIES: usize = 16;
const EXPIRY_SKEW: Duration = Duration::from_secs(30);
const MIN_CACHEABLE_TTL: Duration = Duration::from_secs(5);
const DEFAULT_CACHE_TTL_SECS: u64 = 3600;
const MAX_CACHE_TTL_SECS: u64 = 86_400;
const MAX_CACHE_TTL_MS: u64 = MAX_CACHE_TTL_SECS * 1000;

/// Typed, privacy-safe failure classification for GIF search requests and credential operations.
///
/// Error messages and diagnostic codes intentionally exclude API keys, OpenID tokens,
/// Bearer tokens, search queries, pagination cursors, and custom endpoint URLs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum GifSearchError {
    #[error("Sign in to a Matrix account to authenticate GIF search.")]
    ClientNotFound,
    #[error("Matrix authentication for GIF search is not enabled.")]
    Disabled,
    #[error("GIF search requires a public https:// URL.")]
    InvalidBaseUrl,
    #[error("GIF search requires a public https:// URL.")]
    BlockedHost,
    #[error("GIF search request targeted a mismatched endpoint URL.")]
    UrlMismatch,
    #[error("Invalid GIF search request.")]
    InvalidRequest,
    #[error("GIF search API key must be 1 to 512 printable ASCII characters without spaces.")]
    InvalidApiKey,
    #[error(
        "GIF search API key authentication is selected, but no saved key matches this endpoint URL."
    )]
    ApiKeyMissing,
    #[error("Protected storage is unavailable for GIF search credentials.")]
    StorageProtectionUnavailable,
    #[error("Failed to access saved GIF search credentials.")]
    CredentialStoreFailed,
    #[error("Failed to obtain Matrix OpenID token.")]
    OpenIdRequestFailed,
    #[error("GIF search endpoint rejected Matrix OpenID authentication.")]
    AuthExchangeRejected { status: u16 },
    #[error("GIF search endpoint returned an invalid authentication response.")]
    InvalidExchangePayload,
    #[error("GIF search endpoint returned an invalid authentication token.")]
    InvalidExchangeToken,
    #[error("GIF search endpoint returned an unsupported authentication token type.")]
    UnsupportedExchangeTokenType,
    #[error("GIF search authentication was cancelled.")]
    Cancelled,
    #[error("GIF search endpoint redirect was blocked.")]
    RedirectBlocked,
    #[error("GIF search endpoint response exceeded the size limit.")]
    TooLarge,
    #[error("GIF search request timed out.")]
    Timeout,
    #[error("GIF search request failed.")]
    Network,
}

impl GifSearchError {
    /// Returns a static snake_case diagnostic code safe for structured logs.
    pub const fn code(&self) -> &'static str {
        match self {
            Self::ClientNotFound => "client_not_found",
            Self::Disabled => "disabled",
            Self::InvalidBaseUrl => "invalid_base_url",
            Self::BlockedHost => "blocked_host",
            Self::UrlMismatch => "url_mismatch",
            Self::InvalidRequest => "invalid_request",
            Self::InvalidApiKey => "invalid_api_key",
            Self::ApiKeyMissing => "api_key_missing",
            Self::StorageProtectionUnavailable => "storage_protection_unavailable",
            Self::CredentialStoreFailed => "credential_store_failed",
            Self::OpenIdRequestFailed => "openid_request_failed",
            Self::AuthExchangeRejected { .. } => "auth_exchange_rejected",
            Self::InvalidExchangePayload => "invalid_exchange_payload",
            Self::InvalidExchangeToken => "invalid_exchange_token",
            Self::UnsupportedExchangeTokenType => "unsupported_exchange_token_type",
            Self::Cancelled => "cancelled",
            Self::RedirectBlocked => "redirect_blocked",
            Self::TooLarge => "too_large",
            Self::Timeout => "timeout",
            Self::Network => "network_error",
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct BearerToken(String);

impl BearerToken {
    fn as_str(&self) -> &str {
        &self.0
    }
}

impl Drop for BearerToken {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl std::fmt::Debug for BearerToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BearerToken([REDACTED])")
    }
}

#[derive(Clone)]
struct CachedBearerToken {
    token: BearerToken,
    expires_at: Instant,
    inserted_seq: u64,
}

impl std::fmt::Debug for CachedBearerToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedBearerToken")
            .field("token", &self.token)
            .field("expires_at", &self.expires_at)
            .field("inserted_seq", &self.inserted_seq)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    client_id: String,
    canonical_base_url: String,
}

type ExchangeOutcome = std::result::Result<BearerToken, GifSearchError>;

struct InFlightExchange {
    id: u64,
    rx: watch::Receiver<Option<ExchangeOutcome>>,
}

#[derive(Default)]
struct CacheState {
    global_generation: u64,
    client_generations: HashMap<String, u64>,
    next_seq: u64,
    entries: HashMap<CacheKey, CachedBearerToken>,
    in_flight: HashMap<CacheKey, InFlightExchange>,
}

impl CacheState {
    fn client_generation(&self, client_id: &str) -> u64 {
        self.client_generations.get(client_id).copied().unwrap_or(0)
    }

    fn snapshot_generation(&self, client_id: &str) -> (u64, u64) {
        (self.global_generation, self.client_generation(client_id))
    }

    fn is_generation_current(
        &self,
        client_id: &str,
        expected_global: u64,
        expected_client: u64,
    ) -> bool {
        self.global_generation == expected_global
            && self.client_generation(client_id) == expected_client
    }

    fn allocate_seq(&mut self) -> u64 {
        let seq = self.next_seq;
        self.next_seq = self.next_seq.wrapping_add(1);
        seq
    }

    fn insert_token(&mut self, key: CacheKey, token: BearerToken, expires_at: Instant) {
        self.entries.remove(&key);
        while self.entries.len() >= MAX_AUTH_CACHE_ENTRIES {
            let oldest_key = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.inserted_seq)
                .map(|(entry_key, _)| entry_key.clone());
            let Some(oldest_key) = oldest_key else {
                break;
            };
            self.entries.remove(&oldest_key);
        }
        let inserted_seq = self.allocate_seq();
        self.entries.insert(
            key,
            CachedBearerToken {
                token,
                expires_at,
                inserted_seq,
            },
        );
    }

    fn clear_all(&mut self) {
        self.global_generation = self.global_generation.wrapping_add(1);
        self.client_generations.clear();
        self.entries.clear();
        self.in_flight.clear();
    }

    fn clear_client(&mut self, client_id: &str) {
        let next = self.client_generation(client_id).wrapping_add(1);
        self.client_generations.insert(client_id.to_owned(), next);
        self.entries.retain(|key, _| key.client_id != client_id);
        self.in_flight.retain(|key, _| key.client_id != client_id);
    }
}

/// Ensures an aborted/dropped leader cleans up its `in_flight` slot and releases
/// its `watch::Sender` so coalesced waiters immediately unblock with `Cancelled`.
struct InFlightCleanupGuard {
    state: Arc<Mutex<CacheState>>,
    key: CacheKey,
    flight_id: u64,
    tx: Option<watch::Sender<Option<ExchangeOutcome>>>,
}

impl InFlightCleanupGuard {
    fn complete(mut self, outcome: ExchangeOutcome) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Some(outcome));
        }
    }
}

impl Drop for InFlightCleanupGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            let mut state = self.state.lock();
            if state
                .in_flight
                .get(&self.key)
                .is_some_and(|flight| flight.id == self.flight_id)
            {
                state.in_flight.remove(&self.key);
            }
            drop(state);
            drop(tx);
        }
    }
}

enum TokenLookup {
    Hit(BearerToken),
    Wait(watch::Receiver<Option<ExchangeOutcome>>),
    Lead(InFlightCleanupGuard),
}

#[derive(Serialize)]
struct OpenIdExchangeRequestBody<'a> {
    access_token: &'a str,
    token_type: &'a str,
    matrix_server_name: &'a str,
    expires_in: u64,
}

/// Returns `true` only when `accounts.{client_id}.media.gif_search_matrix_auth` is
/// explicitly stored as boolean `true`. Fails closed for all missing, unscoped, false,
/// or non-boolean values.
pub(crate) fn is_gif_search_matrix_auth_enabled(
    preferences: &PreferenceStore,
    client_id: &str,
) -> bool {
    let scoped_key = format!(
        "accounts.{client_id}.{}",
        config::keys::GIF_SEARCH_MATRIX_AUTH
    );
    matches!(preferences.get(&scoped_key), PreferenceValue::Bool(true))
}

fn parse_gif_search_auth_mode_pref(
    preferences: &PreferenceStore,
    client_id: &str,
) -> Option<GifSearchAuthMode> {
    let scoped_key = format!(
        "accounts.{client_id}.{}",
        config::keys::GIF_SEARCH_AUTH_MODE
    );
    match preferences.get(&scoped_key) {
        PreferenceValue::String(raw) => match raw.as_str() {
            "none" => Some(GifSearchAuthMode::None),
            "api_key" => Some(GifSearchAuthMode::ApiKey),
            "matrix_openid" => Some(GifSearchAuthMode::MatrixOpenId),
            _ => None,
        },
        _ => None,
    }
}

fn gif_search_auth_mode_str(mode: GifSearchAuthMode) -> &'static str {
    match mode {
        GifSearchAuthMode::None => "none",
        GifSearchAuthMode::ApiKey => "api_key",
        GifSearchAuthMode::MatrixOpenId => "matrix_openid",
    }
}

fn is_matrix_auth_mode_active(preferences: &PreferenceStore, client_id: &str) -> bool {
    match parse_gif_search_auth_mode_pref(preferences, client_id) {
        Some(GifSearchAuthMode::MatrixOpenId) => true,
        Some(GifSearchAuthMode::None | GifSearchAuthMode::ApiKey) => false,
        None => is_gif_search_matrix_auth_enabled(preferences, client_id),
    }
}

fn write_gif_search_auth_mode_prefs(
    preferences: &PreferenceStore,
    client_id: &str,
    mode: GifSearchAuthMode,
) {
    let mode_key = format!(
        "accounts.{client_id}.{}",
        config::keys::GIF_SEARCH_AUTH_MODE
    );
    let matrix_key = format!(
        "accounts.{client_id}.{}",
        config::keys::GIF_SEARCH_MATRIX_AUTH
    );
    preferences.set(
        &mode_key,
        PreferenceValue::String(gif_search_auth_mode_str(mode).to_owned()),
    );
    preferences.set(
        &matrix_key,
        PreferenceValue::Bool(mode == GifSearchAuthMode::MatrixOpenId),
    );
}

/// Reads the saved GIF search URL matching `usePreference` lookup order:
/// `accounts.{client_id}.media.gif_search_url` first, falling back to legacy unscoped
/// `media.gif_search_url` only when the account-scoped key is absent/`Null`.
pub(crate) fn read_saved_gif_search_url(
    preferences: &PreferenceStore,
    client_id: &str,
) -> Option<String> {
    let scoped_key = format!("accounts.{client_id}.{}", config::keys::GIF_SEARCH_URL);
    match preferences.get(&scoped_key) {
        PreferenceValue::String(value) => Some(value),
        PreferenceValue::Null => match preferences.get(config::keys::GIF_SEARCH_URL) {
            PreferenceValue::String(value) => Some(value),
            _ => None,
        },
        _ => None,
    }
}

/// Parses and canonicalizes a public HTTPS GIF search base URL.
///
/// Rejects control characters, backslashes, embedded whitespace, non-`https` schemes,
/// credentials, query strings, fragments, IPv4/IPv6 literals, single-label hosts, and
/// private/loopback/local/reserved hosts. Normalizes host case, strips default `:443`,
/// resolves path dot-segments, removes trailing slashes, and preserves any non-root path prefix.
pub fn parse_canonical_https_gif_search_base_url(
    raw: &str,
) -> std::result::Result<String, GifSearchError> {
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'\\') || raw.chars().any(char::is_control)
    {
        return Err(GifSearchError::InvalidBaseUrl);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_BASE_URL_BYTES
        || trimmed.chars().any(char::is_whitespace)
        || trimmed.contains('?')
        || trimmed.contains('#')
    {
        return Err(GifSearchError::InvalidBaseUrl);
    }

    let url = Url::parse(trimmed).map_err(|_| GifSearchError::InvalidBaseUrl)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(GifSearchError::InvalidBaseUrl);
    }

    let Some(Host::Domain(domain)) = url.host() else {
        return Err(GifSearchError::BlockedHost);
    };
    if domain.is_empty()
        || domain.starts_with('.')
        || domain.ends_with('.')
        || domain.contains("..")
    {
        return Err(GifSearchError::InvalidBaseUrl);
    }

    validate_public_url(&url, "https").map_err(|_| GifSearchError::BlockedHost)?;

    let origin = url.origin().ascii_serialization();
    let clean_path = url.path().trim_end_matches('/');
    Ok(format!("{origin}{clean_path}"))
}

/// Deterministically resolves the Tenor v2-compatible API base URL from an
/// already-canonicalized base URL.
///
/// - If the path is `/v2` or ends with `/v2` on an exact segment boundary (such as
///   `/v2` or `/api/v2`, but NOT `/notv2`), the canonical base is preserved as-is.
/// - Otherwise, if the path is empty (`/`) and the host is `api.klipy.com`
///   (ASCII case-insensitive), `/v2` is appended.
/// - Otherwise, `/api/v2` is appended to preserve compatibility with `gif-proxy`
///   and custom reverse-proxy deployments.
pub fn resolve_api_v2_base(canonical_base: &str) -> std::result::Result<String, GifSearchError> {
    let url = Url::parse(canonical_base).map_err(|_| GifSearchError::InvalidBaseUrl)?;
    if url.query().is_some() || url.fragment().is_some() {
        return Err(GifSearchError::InvalidBaseUrl);
    }
    let normalized_base = canonical_base.trim_end_matches('/');
    let path = url.path().trim_end_matches('/');
    if path == "/v2" || path.ends_with("/v2") {
        Ok(normalized_base.to_owned())
    } else if path.is_empty()
        && url
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("api.klipy.com"))
    {
        Ok(format!("{normalized_base}/v2"))
    } else {
        Ok(format!("{normalized_base}/api/v2"))
    }
}

fn build_auth_exchange_url(canonical_base: &str) -> std::result::Result<Url, GifSearchError> {
    let api_v2_base = resolve_api_v2_base(canonical_base)?;
    let url = Url::parse(&format!("{api_v2_base}/auth/openid"))
        .map_err(|_| GifSearchError::InvalidBaseUrl)?;
    if url.query().is_some() || url.fragment().is_some() {
        return Err(GifSearchError::InvalidBaseUrl);
    }
    Ok(url)
}

fn build_endpoint_url(
    canonical_base: &str,
    endpoint: &GifSearchEndpointKind,
) -> std::result::Result<Url, GifSearchError> {
    let api_v2_base = resolve_api_v2_base(canonical_base)?;
    match endpoint {
        GifSearchEndpointKind::Categories => {
            let mut url = Url::parse(&format!("{api_v2_base}/categories"))
                .map_err(|_| GifSearchError::InvalidBaseUrl)?;
            url.query_pairs_mut().append_pair("type", "featured");
            Ok(url)
        }
        GifSearchEndpointKind::Search { query, limit, pos } => {
            if query.chars().any(char::is_control) {
                return Err(GifSearchError::InvalidRequest);
            }
            let trimmed_query = query.trim();
            if trimmed_query.is_empty() || trimmed_query.chars().count() > MAX_QUERY_CHARS {
                return Err(GifSearchError::InvalidRequest);
            }
            let clamped_limit = (*limit).clamp(1, MAX_SEARCH_LIMIT);
            let validated_pos = match pos.as_deref() {
                Some(raw_pos) => {
                    if raw_pos.chars().any(char::is_control) {
                        return Err(GifSearchError::InvalidRequest);
                    }
                    let trimmed_pos = raw_pos.trim();
                    if trimmed_pos.is_empty() || trimmed_pos.chars().count() > MAX_POS_CHARS {
                        return Err(GifSearchError::InvalidRequest);
                    }
                    Some(trimmed_pos)
                }
                None => None,
            };

            let mut url = Url::parse(&format!("{api_v2_base}/search"))
                .map_err(|_| GifSearchError::InvalidBaseUrl)?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("q", trimmed_query);
                pairs.append_pair("limit", &clamped_limit.to_string());
                if let Some(pos_value) = validated_pos {
                    pairs.append_pair("pos", pos_value);
                }
            }
            Ok(url)
        }
    }
}

fn parse_expires_in(value: Option<&serde_json::Value>) -> Duration {
    match value {
        None | Some(serde_json::Value::Null) => Duration::from_secs(DEFAULT_CACHE_TTL_SECS),
        Some(serde_json::Value::Number(num)) => {
            if let Some(secs) = num.as_u64() {
                if secs == 0 {
                    Duration::ZERO
                } else {
                    Duration::from_secs(secs.min(MAX_CACHE_TTL_SECS))
                }
            } else if let Some(secs) = num.as_f64() {
                if secs.is_finite() && secs > 0.0 {
                    let millis = (secs * 1000.0).floor();
                    if millis >= MAX_CACHE_TTL_MS as f64 {
                        Duration::from_secs(MAX_CACHE_TTL_SECS)
                    } else if millis >= 1.0 {
                        Duration::from_millis(millis as u64)
                    } else {
                        Duration::ZERO
                    }
                } else {
                    Duration::ZERO
                }
            } else {
                Duration::ZERO
            }
        }
        Some(_) => Duration::ZERO,
    }
}

fn parse_exchanged_bearer_response(
    bytes: &[u8],
) -> std::result::Result<(BearerToken, Duration), GifSearchError> {
    let payload: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| GifSearchError::InvalidExchangePayload)?;
    let Some(obj) = payload.as_object() else {
        return Err(GifSearchError::InvalidExchangePayload);
    };

    let raw_token = obj
        .get("access_token")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if raw_token.is_empty()
        || raw_token.len() > MAX_BEARER_TOKEN_LEN
        || !raw_token.bytes().all(|b| (0x21..=0x7e).contains(&b))
    {
        return Err(GifSearchError::InvalidExchangeToken);
    }

    if let Some(token_type) = obj.get("token_type") {
        let valid_type = token_type
            .as_str()
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("bearer"));
        if !valid_type {
            return Err(GifSearchError::UnsupportedExchangeTokenType);
        }
    }

    let ttl = parse_expires_in(obj.get("expires_in"));
    Ok((BearerToken(raw_token.to_owned()), ttl))
}

fn is_public_resolver_rejection(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(err) = current {
        if let Some(io_err) = err.downcast_ref::<io::Error>()
            && io_err.kind() == io::ErrorKind::PermissionDenied
            && matches!(
                io_err.to_string().as_str(),
                "Endpoint has a non-public address" | "Local host name"
            )
        {
            return true;
        }
        current = err.source();
    }
    false
}

fn classify_reqwest_error(error: &reqwest::Error) -> GifSearchError {
    if is_public_resolver_rejection(error) {
        GifSearchError::BlockedHost
    } else if error.is_timeout() {
        GifSearchError::Timeout
    } else if error.is_redirect() {
        GifSearchError::RedirectBlocked
    } else {
        GifSearchError::Network
    }
}

fn classify_read_limited_error(error: CoreError) -> GifSearchError {
    match error {
        CoreError::Network(message) if message.contains("size limit") => GifSearchError::TooLarge,
        CoreError::Network(message)
            if message.to_ascii_lowercase().contains("timed out")
                || message.to_ascii_lowercase().contains("timeout") =>
        {
            GifSearchError::Timeout
        }
        CoreError::Io(io_err) if io_err.kind() == io::ErrorKind::TimedOut => {
            GifSearchError::Timeout
        }
        _ => GifSearchError::Network,
    }
}

/// Builds a fresh, unpooled SSRF-hardened HTTP client so neither idle TCP sockets
/// nor rustls in-memory TLS session tickets can be reused across accounts or across
/// logout/re-login boundaries.
fn build_gif_search_http_client() -> std::result::Result<reqwest::Client, GifSearchError> {
    public_client_builder()
        .pool_max_idle_per_host(0)
        .build()
        .map_err(|_| GifSearchError::Network)
}

fn bearer_auth_header(token: &BearerToken) -> std::result::Result<HeaderValue, GifSearchError> {
    let mut header = HeaderValue::from_str(&format!("Bearer {}", token.as_str()))
        .map_err(|_| GifSearchError::InvalidExchangeToken)?;
    header.set_sensitive(true);
    Ok(header)
}

fn preference_key_target(key: &str) -> Option<Option<&str>> {
    if key == config::keys::GIF_SEARCH_MATRIX_AUTH
        || key == config::keys::GIF_SEARCH_AUTH_MODE
        || key == config::keys::GIF_SEARCH_URL
    {
        return Some(None);
    }
    let rest = key.strip_prefix("accounts.")?;
    let auth_suffix = format!(".{}", config::keys::GIF_SEARCH_MATRIX_AUTH);
    let mode_suffix = format!(".{}", config::keys::GIF_SEARCH_AUTH_MODE);
    let url_suffix = format!(".{}", config::keys::GIF_SEARCH_URL);
    let client_id = rest
        .strip_suffix(auth_suffix.as_str())
        .or_else(|| rest.strip_suffix(mode_suffix.as_str()))
        .or_else(|| rest.strip_suffix(url_suffix.as_str()))?;
    (!client_id.is_empty()).then_some(Some(client_id))
}

fn verify_saved_gif_search_config(
    preferences: &PreferenceStore,
    client_id: &str,
    expected_canonical: &str,
) -> std::result::Result<(), GifSearchError> {
    if !is_matrix_auth_mode_active(preferences, client_id) {
        return Err(GifSearchError::Disabled);
    }
    let saved_raw =
        read_saved_gif_search_url(preferences, client_id).ok_or(GifSearchError::InvalidBaseUrl)?;
    let saved_canonical = parse_canonical_https_gif_search_base_url(&saved_raw)?;
    if saved_canonical != expected_canonical {
        return Err(GifSearchError::UrlMismatch);
    }
    Ok(())
}

/// Application-scoped service holding the bounded in-memory Bearer token cache,
/// single-flight exchange state, and encrypted on-demand API key credential store
/// for GIF search.
pub struct GifSearchService {
    state: Arc<Mutex<CacheState>>,
    credentials: Arc<GifSearchCredentialStore>,
}

impl GifSearchService {
    pub fn new(credentials: Arc<GifSearchCredentialStore>) -> Self {
        Self {
            state: Arc::new(Mutex::new(CacheState::default())),
            credentials,
        }
    }

    #[cfg(test)]
    pub(crate) fn new_with_test_key(path: std::path::PathBuf, master_key: [u8; 32]) -> Self {
        Self::new(Arc::new(GifSearchCredentialStore::with_test_key(
            path,
            Zeroizing::new(master_key),
        )))
    }

    /// Clear all cached Bearer tokens and cancel acceptance of all in-flight exchanges.
    pub fn clear_all(&self) {
        self.state.lock().clear_all();
    }

    /// Clear cached Bearer tokens for one account and cancel acceptance of its in-flight exchanges.
    pub fn clear_client(&self, client_id: &str) {
        self.state.lock().clear_client(client_id);
    }

    /// Synchronously invalidate cached tokens when GIF search auth/URL preferences change.
    pub(crate) fn invalidate_for_preference_key(&self, key: &str) {
        match preference_key_target(key) {
            Some(None) => self.clear_all(),
            Some(Some(client_id)) => self.clear_client(client_id),
            None => {}
        }
    }

    /// Execute a Rust-authoritative GIF search or featured-categories request.
    ///
    /// Enforces strict public `https://` canonicalization and verifies `expected_base_url`
    /// against the saved `media.gif_search_url` preference. Resolves authentication strictly
    /// in Rust from `accounts.{client_id}.media.gif_search_auth_mode` (with legacy migration
    /// fallback when unset):
    /// - `MatrixOpenId`: Matrix OpenID Bearer exchange only (never consults saved API keys
    ///   or falls back to `?key=`).
    /// - `ApiKey`: Encrypted API key bound to the exact resolved API v2 base URL; fails closed
    ///   with [`GifSearchError::ApiKeyMissing`] if missing or URL-mismatched.
    /// - `None`: Unauthenticated public GET (never reads saved API keys or mints OpenID).
    pub async fn fetch(
        &self,
        clients: &ClientManager,
        preferences: &PreferenceStore,
        client_id: Option<&str>,
        expected_base_url: &str,
        endpoint: &GifSearchEndpointKind,
    ) -> std::result::Result<AuthenticatedGifSearchResponse, GifSearchError> {
        let expected_canonical = parse_canonical_https_gif_search_base_url(expected_base_url)?;
        let normalized_client_id = client_id.map(str::trim).filter(|id| !id.is_empty());
        let authenticated_client = match normalized_client_id {
            Some(raw_id) => Some(
                clients
                    .resolve_authenticated_client(Some(raw_id))
                    .map_err(|_| GifSearchError::ClientNotFound)?,
            ),
            None => None,
        };
        let resolved_client_id = authenticated_client
            .as_ref()
            .map(|client| client.client_id().to_owned());

        let saved_raw = match resolved_client_id.as_deref() {
            Some(id) => read_saved_gif_search_url(preferences, id),
            None => preferences.get_string(config::keys::GIF_SEARCH_URL),
        }
        .ok_or(GifSearchError::InvalidBaseUrl)?;
        let saved_canonical = parse_canonical_https_gif_search_base_url(&saved_raw)?;
        if saved_canonical != expected_canonical {
            return Err(GifSearchError::UrlMismatch);
        }

        let api_v2_base = resolve_api_v2_base(&saved_canonical)?;
        let auth_url = build_auth_exchange_url(&api_v2_base)?;
        let endpoint_url = build_endpoint_url(&api_v2_base, endpoint)?;
        validate_public_url(&auth_url, "https").map_err(|_| GifSearchError::BlockedHost)?;
        validate_public_url(&endpoint_url, "https").map_err(|_| GifSearchError::BlockedHost)?;

        self.execute_fetch_pipeline(
            preferences,
            resolved_client_id.as_deref(),
            &saved_canonical,
            &api_v2_base,
            &endpoint_url,
            &auth_url,
            |_| {
                let client = authenticated_client
                    .as_ref()
                    .ok_or(GifSearchError::ClientNotFound)?;
                Ok((client.client_id().to_owned(), client.clone()))
            },
            |client| {
                let client = client.clone();
                async move {
                    client
                        .request_openid_token()
                        .await
                        .map_err(|_| GifSearchError::OpenIdRequestFailed)
                }
            },
        )
        .await
    }

    /// Persist a validated API key bound to the currently saved GIF search URL for `client_id`.
    ///
    /// Fails closed when storage protection is unavailable or when `expected_base_url` does not
    /// match the account's saved canonical public `https://` GIF search URL.
    pub fn set_api_key(
        &self,
        clients: &ClientManager,
        preferences: &PreferenceStore,
        client_id: &str,
        expected_base_url: &str,
        api_key: Zeroizing<String>,
    ) -> std::result::Result<GifSearchAuthStatus, GifSearchError> {
        let client = clients
            .resolve_authenticated_client(Some(client_id))
            .map_err(|_| GifSearchError::ClientNotFound)?;
        let resolved_client_id = client.client_id().to_owned();

        let parsed_key = GifSearchApiKey::parse(api_key)?;

        let expected_canonical = parse_canonical_https_gif_search_base_url(expected_base_url)?;
        let saved_raw = read_saved_gif_search_url(preferences, &resolved_client_id)
            .ok_or(GifSearchError::InvalidBaseUrl)?;
        let saved_canonical = parse_canonical_https_gif_search_base_url(&saved_raw)?;
        if saved_canonical != expected_canonical {
            return Err(GifSearchError::UrlMismatch);
        }

        let bound_api_base_url = resolve_api_v2_base(&saved_canonical)?;
        self.credentials
            .set(&resolved_client_id, bound_api_base_url, parsed_key)?;
        write_gif_search_auth_mode_prefs(
            preferences,
            &resolved_client_id,
            GifSearchAuthMode::ApiKey,
        );
        self.clear_client(&resolved_client_id);

        self.auth_status_for_verified_client(preferences, &resolved_client_id)
    }

    /// Atomically switch the configured GIF search authentication mode for `client_id`.
    ///
    /// - `MatrixOpenId`: deletes any stored API key first (failing closed on storage errors),
    ///   then persists `matrix_openid` + legacy `gif_search_matrix_auth = true` and clears
    ///   cached Bearer tokens.
    /// - `None`: deletes any stored API key first (failing closed on storage errors),
    ///   then persists `none` + legacy `gif_search_matrix_auth = false` and clears cached
    ///   Bearer tokens.
    /// - `ApiKey`: requires an already-stored API key (creating/replacing a key goes through
    ///   [`Self::set_api_key`]), then persists `api_key` + legacy `gif_search_matrix_auth = false`
    ///   and clears cached Bearer tokens.
    pub fn set_auth_mode(
        &self,
        clients: &ClientManager,
        preferences: &PreferenceStore,
        client_id: &str,
        mode: GifSearchAuthMode,
    ) -> std::result::Result<GifSearchAuthStatus, GifSearchError> {
        let client = clients
            .resolve_authenticated_client(Some(client_id))
            .map_err(|_| GifSearchError::ClientNotFound)?;
        let resolved_client_id = client.client_id().to_owned();

        match mode {
            GifSearchAuthMode::MatrixOpenId | GifSearchAuthMode::None => {
                self.credentials.clear(&resolved_client_id)?;
                write_gif_search_auth_mode_prefs(preferences, &resolved_client_id, mode);
                self.clear_client(&resolved_client_id);
            }
            GifSearchAuthMode::ApiKey => {
                if self
                    .credentials
                    .bound_base_url(&resolved_client_id)?
                    .is_none()
                {
                    return Err(GifSearchError::InvalidRequest);
                }
                write_gif_search_auth_mode_prefs(
                    preferences,
                    &resolved_client_id,
                    GifSearchAuthMode::ApiKey,
                );
                self.clear_client(&resolved_client_id);
            }
        }

        self.auth_status_for_verified_client(preferences, &resolved_client_id)
    }

    /// Remove any saved API key for `client_id` and invalidate cached Bearer tokens.
    ///
    /// If the account was configured for `ApiKey`, transitions `configured_mode` to `None`.
    /// If the account was configured for `MatrixOpenId` (cleaning up a legacy unused key),
    /// preserves `MatrixOpenId`.
    pub fn clear_api_key(
        &self,
        clients: &ClientManager,
        preferences: &PreferenceStore,
        client_id: &str,
    ) -> std::result::Result<GifSearchAuthStatus, GifSearchError> {
        let client = clients
            .resolve_authenticated_client(Some(client_id))
            .map_err(|_| GifSearchError::ClientNotFound)?;
        let resolved_client_id = client.client_id().to_owned();

        let previous_mode =
            self.resolve_configured_gif_search_auth_mode(preferences, &resolved_client_id)?;
        self.credentials.clear(&resolved_client_id)?;
        if previous_mode == GifSearchAuthMode::ApiKey {
            write_gif_search_auth_mode_prefs(
                preferences,
                &resolved_client_id,
                GifSearchAuthMode::None,
            );
        }
        self.clear_client(&resolved_client_id);

        self.auth_status_for_verified_client(preferences, &resolved_client_id)
    }

    /// Resolve the authoritative configured GIF search auth mode for a verified client,
    /// applying legacy migration rules when `media.gif_search_auth_mode` is unset.
    fn resolve_configured_gif_search_auth_mode(
        &self,
        preferences: &PreferenceStore,
        client_id: &str,
    ) -> std::result::Result<GifSearchAuthMode, GifSearchError> {
        if let Some(mode) = parse_gif_search_auth_mode_pref(preferences, client_id) {
            return Ok(mode);
        }
        if is_gif_search_matrix_auth_enabled(preferences, client_id) {
            return Ok(GifSearchAuthMode::MatrixOpenId);
        }
        if self.credentials.bound_base_url(client_id)?.is_some() {
            return Ok(GifSearchAuthMode::ApiKey);
        }
        Ok(GifSearchAuthMode::None)
    }

    /// Return the non-secret GIF search authentication status for an authenticated `client_id`.
    pub fn auth_status(
        &self,
        clients: &ClientManager,
        preferences: &PreferenceStore,
        client_id: &str,
    ) -> std::result::Result<GifSearchAuthStatus, GifSearchError> {
        let client = clients
            .resolve_authenticated_client(Some(client_id))
            .map_err(|_| GifSearchError::ClientNotFound)?;
        let resolved_client_id = client.client_id().to_owned();

        self.auth_status_for_verified_client(preferences, &resolved_client_id)
    }

    fn auth_status_for_verified_client(
        &self,
        preferences: &PreferenceStore,
        client_id: &str,
    ) -> std::result::Result<GifSearchAuthStatus, GifSearchError> {
        let saved_api_base = read_saved_gif_search_url(preferences, client_id)
            .and_then(|raw| parse_canonical_https_gif_search_base_url(&raw).ok())
            .and_then(|canonical| resolve_api_v2_base(&canonical).ok());
        let bound = self.credentials.bound_base_url(client_id)?;
        let api_key_configured = bound.is_some();
        let api_key_matches_saved_url = bound.is_some() && bound == saved_api_base;
        let configured_mode = match parse_gif_search_auth_mode_pref(preferences, client_id) {
            Some(mode) => mode,
            None if is_gif_search_matrix_auth_enabled(preferences, client_id) => {
                GifSearchAuthMode::MatrixOpenId
            }
            None if api_key_configured => GifSearchAuthMode::ApiKey,
            None => GifSearchAuthMode::None,
        };
        let effective_auth = match configured_mode {
            GifSearchAuthMode::MatrixOpenId => GifSearchAuthMode::MatrixOpenId,
            GifSearchAuthMode::ApiKey if api_key_matches_saved_url => GifSearchAuthMode::ApiKey,
            GifSearchAuthMode::ApiKey | GifSearchAuthMode::None => GifSearchAuthMode::None,
        };
        Ok(GifSearchAuthStatus {
            configured_mode,
            effective_auth,
            api_key_configured,
            api_key_bound_base_url: bound,
            api_key_matches_saved_url,
        })
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "internal helper separating URL validation from auth precedence execution for unit testing"
    )]
    async fn execute_fetch_pipeline<Ctx, C, F, Fut>(
        &self,
        preferences: &PreferenceStore,
        client_id: Option<&str>,
        saved_canonical: &str,
        api_v2_base: &str,
        endpoint_url: &Url,
        auth_url: &Url,
        verify_client: C,
        mint_openid: F,
    ) -> std::result::Result<AuthenticatedGifSearchResponse, GifSearchError>
    where
        C: Fn(&str) -> std::result::Result<(String, Ctx), GifSearchError>,
        F: Fn(&Ctx) -> Fut,
        Fut: Future<Output = std::result::Result<MatrixOpenIdToken, GifSearchError>>,
    {
        let Some(raw_id) = client_id.map(str::trim).filter(|id| !id.is_empty()) else {
            let response = self.send_get(endpoint_url, None, None).await?;
            return Ok(response.into_wire_response(GifSearchAuthMode::None));
        };

        // Authenticate the client BEFORE reading account-scoped auth flags or decrypting
        // `gif-search-credentials.enc`, preventing premature decryption and differential probing
        // of soft-logged-out or arbitrary `client_id` values.
        let (resolved_client_id, ctx) = verify_client(raw_id)?;

        match self.resolve_configured_gif_search_auth_mode(preferences, &resolved_client_id)? {
            GifSearchAuthMode::MatrixOpenId => {
                // OpenID Bearer exchange only, fail closed, never reads credentials store.
                self.execute_authenticated_request(
                    &resolved_client_id,
                    api_v2_base,
                    auth_url,
                    endpoint_url,
                    || {
                        verify_saved_gif_search_config(
                            preferences,
                            &resolved_client_id,
                            saved_canonical,
                        )
                        .is_ok()
                    },
                    || mint_openid(&ctx),
                )
                .await
            }
            GifSearchAuthMode::ApiKey => {
                // Bound API key for this exact resolved API v2 base URL; fail closed if missing
                // or mismatched rather than silently downgrading to unauthenticated GET.
                let api_key = self
                    .credentials
                    .load_for_base_url(&resolved_client_id, api_v2_base)?
                    .ok_or(GifSearchError::ApiKeyMissing)?;
                let response = self.send_get(endpoint_url, None, Some(&api_key)).await?;
                Ok(response.into_wire_response(GifSearchAuthMode::ApiKey))
            }
            GifSearchAuthMode::None => {
                // Unauthenticated public GET (never reads credentials store or mints OpenID).
                let response = self.send_get(endpoint_url, None, None).await?;
                Ok(response.into_wire_response(GifSearchAuthMode::None))
            }
        }
    }

    async fn execute_authenticated_request<P, F, Fut>(
        &self,
        client_id: &str,
        canonical_base: &str,
        auth_url: &Url,
        endpoint_url: &Url,
        config_still_valid: P,
        mint_openid: F,
    ) -> std::result::Result<AuthenticatedGifSearchResponse, GifSearchError>
    where
        P: Fn() -> bool,
        F: Fn() -> Fut,
        Fut: Future<Output = std::result::Result<MatrixOpenIdToken, GifSearchError>>,
    {
        let (start_global_gen, start_client_gen) = self.state.lock().snapshot_generation(client_id);

        let token = match self
            .get_bearer_token(client_id, canonical_base, auth_url, None, &mint_openid)
            .await
        {
            Ok(token) => token,
            Err(GifSearchError::AuthExchangeRejected { status }) => {
                return Ok(AuthenticatedGifSearchResponse::AuthExchangeRejected { status });
            }
            Err(err) => return Err(err),
        };

        let first = self.send_authenticated_get(endpoint_url, &token).await?;
        if first.status != reqwest::StatusCode::UNAUTHORIZED.as_u16() {
            return Ok(first.into_wire_response(GifSearchAuthMode::MatrixOpenId));
        }

        let generation_current =
            self.state
                .lock()
                .is_generation_current(client_id, start_global_gen, start_client_gen);
        if !generation_current || !config_still_valid() {
            return Ok(first.into_wire_response(GifSearchAuthMode::MatrixOpenId));
        }

        let refreshed_token = match self
            .get_bearer_token(
                client_id,
                canonical_base,
                auth_url,
                Some(&token),
                &mint_openid,
            )
            .await
        {
            Ok(token) => token,
            Err(GifSearchError::AuthExchangeRejected { status }) => {
                return Ok(AuthenticatedGifSearchResponse::AuthExchangeRejected { status });
            }
            Err(err) => return Err(err),
        };

        let retry = self
            .send_authenticated_get(endpoint_url, &refreshed_token)
            .await?;
        Ok(retry.into_wire_response(GifSearchAuthMode::MatrixOpenId))
    }

    async fn get_bearer_token<F, Fut>(
        &self,
        client_id: &str,
        canonical_base: &str,
        auth_url: &Url,
        failed_token: Option<&BearerToken>,
        mint_openid: &F,
    ) -> ExchangeOutcome
    where
        F: Fn() -> Fut,
        Fut: Future<Output = std::result::Result<MatrixOpenIdToken, GifSearchError>>,
    {
        let key = CacheKey {
            client_id: client_id.to_owned(),
            canonical_base_url: canonical_base.to_owned(),
        };
        let now = Instant::now();

        let (start_global_gen, start_client_gen, lookup) = {
            let mut state = self.state.lock();
            let (global_gen, client_gen) = state.snapshot_generation(client_id);

            if let Some(bad_token) = failed_token
                && state
                    .entries
                    .get(&key)
                    .is_some_and(|entry| entry.token == *bad_token)
            {
                state.entries.remove(&key);
            }

            if let Some(entry) = state.entries.get(&key) {
                let not_expiring = now
                    .checked_add(EXPIRY_SKEW)
                    .is_some_and(|threshold| threshold < entry.expires_at);
                if not_expiring && failed_token != Some(&entry.token) {
                    (
                        global_gen,
                        client_gen,
                        TokenLookup::Hit(entry.token.clone()),
                    )
                } else {
                    if !not_expiring {
                        state.entries.remove(&key);
                    }
                    Self::join_or_lead(&self.state, &mut state, key.clone(), global_gen, client_gen)
                }
            } else {
                Self::join_or_lead(&self.state, &mut state, key.clone(), global_gen, client_gen)
            }
        };

        match lookup {
            TokenLookup::Hit(token) => Ok(token),
            TokenLookup::Wait(mut rx) => {
                let outcome = match rx.wait_for(Option::is_some).await {
                    Ok(guard) => guard.clone().unwrap_or(Err(GifSearchError::Cancelled)),
                    Err(_) => Err(GifSearchError::Cancelled),
                };
                if !self.state.lock().is_generation_current(
                    client_id,
                    start_global_gen,
                    start_client_gen,
                ) {
                    return Err(GifSearchError::Cancelled);
                }
                outcome
            }
            TokenLookup::Lead(guard) => {
                let exchange_result = self
                    .perform_openid_exchange(
                        client_id,
                        auth_url,
                        start_global_gen,
                        start_client_gen,
                        mint_openid,
                    )
                    .await;

                let final_outcome = {
                    let mut state = self.state.lock();
                    if state
                        .in_flight
                        .get(&key)
                        .is_some_and(|flight| flight.id == guard.flight_id)
                    {
                        state.in_flight.remove(&key);
                    }

                    if !state.is_generation_current(client_id, start_global_gen, start_client_gen) {
                        Err(GifSearchError::Cancelled)
                    } else {
                        match exchange_result {
                            Ok((token, ttl)) => {
                                if ttl > EXPIRY_SKEW + MIN_CACHEABLE_TTL
                                    && let Some(expires_at) = Instant::now().checked_add(ttl)
                                {
                                    state.insert_token(key, token.clone(), expires_at);
                                }
                                Ok(token)
                            }
                            Err(err) => Err(err),
                        }
                    }
                };

                guard.complete(final_outcome.clone());
                final_outcome
            }
        }
    }

    fn join_or_lead(
        shared_state: &Arc<Mutex<CacheState>>,
        state: &mut CacheState,
        key: CacheKey,
        global_gen: u64,
        client_gen: u64,
    ) -> (u64, u64, TokenLookup) {
        if let Some(existing) = state.in_flight.get(&key) {
            return (
                global_gen,
                client_gen,
                TokenLookup::Wait(existing.rx.clone()),
            );
        }
        let (tx, rx) = watch::channel(None);
        let flight_id = state.allocate_seq();
        state
            .in_flight
            .insert(key.clone(), InFlightExchange { id: flight_id, rx });
        let guard = InFlightCleanupGuard {
            state: Arc::clone(shared_state),
            key,
            flight_id,
            tx: Some(tx),
        };
        (global_gen, client_gen, TokenLookup::Lead(guard))
    }

    async fn perform_openid_exchange<F, Fut>(
        &self,
        client_id: &str,
        auth_url: &Url,
        start_global_gen: u64,
        start_client_gen: u64,
        mint_openid: &F,
    ) -> std::result::Result<(BearerToken, Duration), GifSearchError>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = std::result::Result<MatrixOpenIdToken, GifSearchError>>,
    {
        let openid = mint_openid().await?;
        if !self
            .state
            .lock()
            .is_generation_current(client_id, start_global_gen, start_client_gen)
        {
            return Err(GifSearchError::Cancelled);
        }

        let payload = OpenIdExchangeRequestBody {
            access_token: &openid.access_token,
            token_type: &openid.token_type,
            matrix_server_name: &openid.matrix_server_name,
            expires_in: openid.expires_in,
        };
        let mut serialized = serde_json::to_vec(&payload).map_err(|_| GifSearchError::Network)?;
        drop(openid);

        let http_client = build_gif_search_http_client()?;
        let body_bytes = serialized.clone();
        serialized.zeroize();

        let response = http_client
            .post(auth_url.clone())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json")
            .body(body_bytes)
            .send()
            .await
            .map_err(|err| classify_reqwest_error(&err))?;

        let status = response.status();
        if status.is_redirection() {
            return Err(GifSearchError::RedirectBlocked);
        }
        if !status.is_success() {
            return Err(GifSearchError::AuthExchangeRejected {
                status: status.as_u16(),
            });
        }

        let mut response_bytes = read_limited(response, MAX_AUTH_RESPONSE_BYTES)
            .await
            .map_err(classify_read_limited_error)?;
        let parsed = parse_exchanged_bearer_response(&response_bytes);
        response_bytes.zeroize();
        parsed
    }

    async fn send_authenticated_get(
        &self,
        endpoint_url: &Url,
        token: &BearerToken,
    ) -> std::result::Result<SearchHttpResponse, GifSearchError> {
        let auth_header = bearer_auth_header(token)?;
        self.send_get(endpoint_url, Some(auth_header), None).await
    }

    async fn send_get(
        &self,
        endpoint_url: &Url,
        auth_header: Option<HeaderValue>,
        api_key: Option<&GifSearchApiKey>,
    ) -> std::result::Result<SearchHttpResponse, GifSearchError> {
        debug_assert!(!(auth_header.is_some() && api_key.is_some()));
        if auth_header.is_some() && api_key.is_some() {
            return Err(GifSearchError::InvalidRequest);
        }

        let mut request_url = endpoint_url.clone();
        if let Some(key) = api_key {
            request_url
                .query_pairs_mut()
                .append_pair("key", key.as_str());
        }

        let http_client = build_gif_search_http_client()?;
        let mut request = http_client
            .get(request_url)
            .header(ACCEPT, "application/json");
        if let Some(auth_header) = auth_header {
            request = request.header(AUTHORIZATION, auth_header);
        }
        let response = request
            .send()
            .await
            .map_err(|err| classify_reqwest_error(&err))?;

        let status = response.status();
        if status.is_redirection() {
            return Err(GifSearchError::RedirectBlocked);
        }
        if !status.is_success() {
            return Ok(SearchHttpResponse {
                status: status.as_u16(),
                body: None,
            });
        }

        let bytes = read_limited(response, MAX_SEARCH_RESPONSE_BYTES)
            .await
            .map_err(classify_read_limited_error)?;
        let body = String::from_utf8(bytes).map_err(|_| GifSearchError::Network)?;
        Ok(SearchHttpResponse {
            status: status.as_u16(),
            body: Some(body),
        })
    }

    #[cfg(test)]
    pub(crate) fn cached_entry_count(&self) -> usize {
        self.state.lock().entries.len()
    }

    #[cfg(test)]
    pub(crate) fn in_flight_count(&self) -> usize {
        self.state.lock().in_flight.len()
    }

    #[cfg(test)]
    pub(crate) fn has_cached_token(&self, client_id: &str, canonical_base_url: &str) -> bool {
        self.state.lock().entries.contains_key(&CacheKey {
            client_id: client_id.to_owned(),
            canonical_base_url: canonical_base_url.to_owned(),
        })
    }

    #[cfg(test)]
    pub(crate) fn seed_cached_token_for_test(
        &self,
        client_id: &str,
        canonical_base_url: &str,
        token: &str,
        ttl: Duration,
    ) {
        let expires_at = Instant::now() + ttl;
        self.state.lock().insert_token(
            CacheKey {
                client_id: client_id.to_owned(),
                canonical_base_url: canonical_base_url.to_owned(),
            },
            BearerToken(token.to_owned()),
            expires_at,
        );
    }
}

struct SearchHttpResponse {
    status: u16,
    body: Option<String>,
}

impl SearchHttpResponse {
    fn into_wire_response(self, auth_mode: GifSearchAuthMode) -> AuthenticatedGifSearchResponse {
        AuthenticatedGifSearchResponse::Response {
            status: self.status,
            body: self.body,
            auth_mode,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio::sync::Notify;

    use super::*;

    fn sample_openid(token: &str) -> MatrixOpenIdToken {
        MatrixOpenIdToken {
            access_token: token.to_owned(),
            token_type: "Bearer".to_owned(),
            matrix_server_name: "matrix.tungstn.io".to_owned(),
            expires_in: 3600,
        }
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0_u8; 4096];
        let mut header_end = None;
        let mut content_length = 0_usize;
        loop {
            let n = stream.read(&mut chunk).await.expect("read request chunk");
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if header_end.is_none()
                && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
            {
                header_end = Some(pos + 4);
                let headers = String::from_utf8_lossy(&buf[..pos]);
                for line in headers.lines() {
                    if let Some((name, value)) = line.split_once(':')
                        && name.trim().eq_ignore_ascii_case("content-length")
                    {
                        content_length = value.trim().parse().unwrap_or(0);
                    }
                }
            }
            if let Some(end) = header_end
                && buf.len() >= end + content_length
            {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    async fn spawn_mock_server(
        responses: Vec<String>,
    ) -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback listener");
        let base = crate::testing::loopback_fixture::endpoint(
            listener.local_addr().expect("local addr"),
            false,
        );
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let recorded_clone = Arc::clone(&recorded);
        let handle = tokio::spawn(async move {
            for response in responses {
                let (mut stream, _) = listener.accept().await.expect("accept connection");
                let req = read_http_request(&mut stream).await;
                recorded_clone.lock().push(req);
                if let Err(err) = stream.write_all(response.as_bytes()).await
                    && !matches!(
                        err.kind(),
                        std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset
                    )
                {
                    panic!("write response: {err}");
                }
                let _ = stream.shutdown().await;
            }
        });
        (base, recorded, handle)
    }

    fn http_json(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[test]
    fn bearer_and_cached_token_debug_redact_secrets() {
        let token = BearerToken("super-secret-bearer-token-999".to_owned());
        let cached = CachedBearerToken {
            token: token.clone(),
            expires_at: Instant::now() + Duration::from_secs(60),
            inserted_seq: 1,
        };
        let token_debug = format!("{token:?}");
        let cached_debug = format!("{cached:?}");
        assert!(!token_debug.contains("super-secret-bearer-token-999"));
        assert!(token_debug.contains("[REDACTED]"));
        assert!(!cached_debug.contains("super-secret-bearer-token-999"));
        assert!(cached_debug.contains("[REDACTED]"));
    }

    #[test]
    fn openid_token_debug_redacts_access_token() {
        let token = sample_openid("secret-openid-token-value");
        let rendered = format!("{token:?}");
        assert!(!rendered.contains("secret-openid-token-value"));
        assert!(rendered.contains("[REDACTED]"));
        assert!(rendered.contains("matrix.tungstn.io"));
    }

    #[test]
    fn canonicalizes_valid_public_https_base_urls_and_preserves_path_prefixes() {
        assert_eq!(
            parse_canonical_https_gif_search_base_url("https://matrix.tungstn.io/gif-search///")
                .expect("valid base"),
            "https://matrix.tungstn.io/gif-search"
        );
        assert_eq!(
            parse_canonical_https_gif_search_base_url(
                "  https://MATRIX.TUNGSTN.IO:443/a/b/../gif-search/  "
            )
            .expect("mixed case + default port + dot segment"),
            "https://matrix.tungstn.io/a/gif-search"
        );
        assert_eq!(
            parse_canonical_https_gif_search_base_url("https://MATRIX.TUNGSTN.IO:443/")
                .expect("root path"),
            "https://matrix.tungstn.io"
        );
        assert_eq!(
            parse_canonical_https_gif_search_base_url("https://matrix.tungstn.io:8443/gif-search/")
                .expect("non-default port"),
            "https://matrix.tungstn.io:8443/gif-search"
        );
    }

    #[test]
    fn rejects_insecure_ip_literal_private_local_query_fragment_and_control_urls() {
        for bad in [
            "",
            "   ",
            "not-a-url",
            "http://matrix.tungstn.io/gif-search",
            "ftp://matrix.tungstn.io/gif-search",
            "https://user:pass@matrix.tungstn.io/gif-search",
            "https://user@matrix.tungstn.io/gif-search",
            "https://matrix.tungstn.io/gif-search?foo=bar",
            "https://matrix.tungstn.io/gif-search?",
            "https://matrix.tungstn.io/gif-search#frag",
            "https://matrix.tungstn.io/gif-search#",
            "https://matrix.tungstn.io\\gif-search",
            "https://matrix.tungstn.io/gif-search\n",
            "https://matrix.tungstn.io/gif-search\r",
            "https://matrix.tungstn.io/gif-search\u{0000}",
            "https://matrix.tungstn.io/gif search",
            "https://8.8.8.8/gif-search",
            "https://1.1.1.1/gif-search",
            "https://127.0.0.1/gif-search",
            "https://10.0.0.1/gif-search",
            "https://172.16.0.1/gif-search",
            "https://192.168.1.1/gif-search",
            "https://169.254.169.254/gif-search",
            "https://100.64.0.1/gif-search",
            "https://2130706433/gif-search",
            "https://0x7f000001/gif-search",
            "https://[2606:4700:4700::1111]/gif-search",
            "https://[::1]/gif-search",
            "https://[::ffff:127.0.0.1]/gif-search",
            "https://[fe80::1]/gif-search",
            "https://[fd00::1]/gif-search",
            "https://localhost/gif-search",
            "https://LOCALHOST/gif-search",
            "https://sub.localhost/gif-search",
            "https://printer.local/gif-search",
            "https://metadata.internal/gif-search",
            "https://home.arpa/gif-search",
            "https://router.home.arpa/gif-search",
            "https://intranet/gif-search",
            "https://matrix.tungstn.io./gif-search",
            "https://.matrix.tungstn.io/gif-search",
            "https://a..matrix.tungstn.io/gif-search",
        ] {
            assert!(
                parse_canonical_https_gif_search_base_url(bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn builds_strict_encoded_endpoint_urls_and_validates_query_limit_pos() {
        let base = "https://matrix.tungstn.io/gif-search";
        assert_eq!(
            build_endpoint_url(base, &GifSearchEndpointKind::Categories)
                .expect("categories url")
                .as_str(),
            "https://matrix.tungstn.io/gif-search/api/v2/categories?type=featured"
        );
        assert_eq!(
            build_endpoint_url(
                base,
                &GifSearchEndpointKind::Search {
                    query: "  cats & dogs  ".to_owned(),
                    limit: 99,
                    pos: Some(" next=2&x ".to_owned()),
                },
            )
            .expect("search url")
            .as_str(),
            "https://matrix.tungstn.io/gif-search/api/v2/search?q=cats+%26+dogs&limit=24&pos=next%3D2%26x"
        );
        assert_eq!(
            build_endpoint_url(
                base,
                &GifSearchEndpointKind::Search {
                    query: "hi".to_owned(),
                    limit: 0,
                    pos: None,
                },
            )
            .expect("clamped min limit")
            .as_str(),
            "https://matrix.tungstn.io/gif-search/api/v2/search?q=hi&limit=1"
        );

        let too_long = "a".repeat(MAX_QUERY_CHARS + 1);
        for invalid in [
            GifSearchEndpointKind::Search {
                query: "   ".to_owned(),
                limit: 24,
                pos: None,
            },
            GifSearchEndpointKind::Search {
                query: too_long.clone(),
                limit: 24,
                pos: None,
            },
            GifSearchEndpointKind::Search {
                query: "cat\ndog".to_owned(),
                limit: 24,
                pos: None,
            },
            GifSearchEndpointKind::Search {
                query: "cat".to_owned(),
                limit: 24,
                pos: Some("   ".to_owned()),
            },
            GifSearchEndpointKind::Search {
                query: "cat".to_owned(),
                limit: 24,
                pos: Some(too_long),
            },
            GifSearchEndpointKind::Search {
                query: "cat".to_owned(),
                limit: 24,
                pos: Some("bad\rpos".to_owned()),
            },
        ] {
            assert_eq!(
                build_endpoint_url(base, &invalid),
                Err(GifSearchError::InvalidRequest)
            );
        }
    }

    #[test]
    fn validates_exchanged_bearer_payload_and_clamps_expires_in() {
        let (tok, ttl) = parse_exchanged_bearer_response(
            br#"{"access_token":"v1.123.sub.sig","token_type":"bearer","expires_in":999999}"#,
        )
        .expect("valid clamped payload");
        assert_eq!(tok.as_str(), "v1.123.sub.sig");
        assert_eq!(ttl, Duration::from_secs(MAX_CACHE_TTL_SECS));

        let (_, default_ttl) = parse_exchanged_bearer_response(br#"{"access_token":"tok-no-exp"}"#)
            .expect("default ttl");
        assert_eq!(default_ttl, Duration::from_secs(DEFAULT_CACHE_TTL_SECS));

        let (_, zero_ttl) =
            parse_exchanged_bearer_response(br#"{"access_token":"tok-zero","expires_in":0}"#)
                .expect("zero ttl uncached");
        assert_eq!(zero_ttl, Duration::ZERO);

        assert_eq!(
            parse_exchanged_bearer_response(b"[]"),
            Err(GifSearchError::InvalidExchangePayload)
        );
        assert_eq!(
            parse_exchanged_bearer_response(br#"{"access_token":"bad token with space"}"#),
            Err(GifSearchError::InvalidExchangeToken)
        );
        assert_eq!(
            parse_exchanged_bearer_response(br#"{"access_token":"bad\r\ntoken"}"#),
            Err(GifSearchError::InvalidExchangeToken)
        );
        let oversized_tok = format!(r#"{{"access_token":"{}"}}"#, "x".repeat(513));
        assert_eq!(
            parse_exchanged_bearer_response(oversized_tok.as_bytes()),
            Err(GifSearchError::InvalidExchangeToken)
        );
        assert_eq!(
            parse_exchanged_bearer_response(br#"{"access_token":"valid","token_type":"Basic"}"#),
            Err(GifSearchError::UnsupportedExchangeTokenType)
        );
        assert_eq!(
            parse_exchanged_bearer_response(br#"{"access_token":"valid","token_type":null}"#),
            Err(GifSearchError::UnsupportedExchangeTokenType)
        );
    }

    fn test_service(dir: &tempfile::TempDir) -> GifSearchService {
        GifSearchService::new_with_test_key(
            dir.path().join("gif-search-credentials.enc"),
            [0x33u8; 32],
        )
    }

    fn test_api_key(value: &str) -> GifSearchApiKey {
        GifSearchApiKey::parse(Zeroizing::new(value.to_owned())).expect("valid test api key")
    }

    #[test]
    fn resolve_api_v2_base_handles_klipy_explicit_v2_proxy_and_segment_boundaries() {
        for (input, expected) in [
            ("https://api.klipy.com", "https://api.klipy.com/v2"),
            ("https://API.KLIPY.COM", "https://API.KLIPY.COM/v2"),
            ("https://api.klipy.com/v2", "https://api.klipy.com/v2"),
            (
                "https://matrix.tungstn.io/gif-search",
                "https://matrix.tungstn.io/gif-search/api/v2",
            ),
            (
                "https://proxy.example/api/v2",
                "https://proxy.example/api/v2",
            ),
            ("https://custom.example/v2", "https://custom.example/v2"),
            (
                "https://api.klipy.com/notv2",
                "https://api.klipy.com/notv2/api/v2",
            ),
            (
                "https://api.klipy.com/api/v2",
                "https://api.klipy.com/api/v2",
            ),
            ("https://tenor.example", "https://tenor.example/api/v2"),
            (
                "https://matrix.tungstn.io/gif-search/v2",
                "https://matrix.tungstn.io/gif-search/v2",
            ),
        ] {
            assert_eq!(
                resolve_api_v2_base(input).expect("valid canonical base"),
                expected,
                "resolve_api_v2_base({input:?})"
            );
        }

        // Verify both auth exchange and endpoint URLs honor resolve_api_v2_base and minimal params.
        assert_eq!(
            build_auth_exchange_url("https://api.klipy.com")
                .expect("klipy auth")
                .as_str(),
            "https://api.klipy.com/v2/auth/openid"
        );
        assert_eq!(
            build_auth_exchange_url("https://matrix.tungstn.io/gif-search")
                .expect("proxy auth")
                .as_str(),
            "https://matrix.tungstn.io/gif-search/api/v2/auth/openid"
        );
        assert_eq!(
            build_endpoint_url("https://api.klipy.com", &GifSearchEndpointKind::Categories)
                .expect("klipy categories")
                .as_str(),
            "https://api.klipy.com/v2/categories?type=featured"
        );
        assert_eq!(
            build_endpoint_url(
                "https://api.klipy.com/v2",
                &GifSearchEndpointKind::Search {
                    query: "wave".to_owned(),
                    limit: 12,
                    pos: None,
                },
            )
            .expect("klipy search")
            .as_str(),
            "https://api.klipy.com/v2/search?q=wave&limit=12"
        );
    }

    #[test]
    fn preference_scoping_and_invalidation_handle_dotted_client_ids() {
        let dir = tempfile::tempdir().expect("tempdir");
        let prefs = PreferenceStore::open(&dir.path().join("prefs.json")).expect("open prefs");
        let service = Arc::new(test_service(&dir));
        prefs.attach_gif_search(&service);

        let alice = "alice@matrix.example.org";
        let bob = "bob@matrix.example.org";

        // Unscoped auth=true or auth_mode="matrix_openid" must NEVER enable auth for an account (fail closed).
        prefs.set(
            config::keys::GIF_SEARCH_MATRIX_AUTH,
            PreferenceValue::Bool(true),
        );
        prefs.set(
            config::keys::GIF_SEARCH_AUTH_MODE,
            PreferenceValue::String("matrix_openid".to_owned()),
        );
        assert!(!is_gif_search_matrix_auth_enabled(&prefs, alice));
        assert!(!is_matrix_auth_mode_active(&prefs, alice));

        // Account-scoped non-boolean must fail closed.
        prefs.set(
            &format!("accounts.{alice}.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::String("true".to_owned()),
        );
        assert!(!is_gif_search_matrix_auth_enabled(&prefs, alice));

        // Explicit account-scoped Bool(true) enables only that account.
        prefs.set(
            &format!("accounts.{alice}.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::Bool(true),
        );
        assert!(is_gif_search_matrix_auth_enabled(&prefs, alice));
        assert!(!is_gif_search_matrix_auth_enabled(&prefs, bob));

        // Legacy unscoped URL fallback applies only when account-scoped URL is Null.
        prefs.set(
            config::keys::GIF_SEARCH_URL,
            PreferenceValue::String("https://legacy.example.org/gif".to_owned()),
        );
        assert_eq!(
            read_saved_gif_search_url(&prefs, alice).as_deref(),
            Some("https://legacy.example.org/gif")
        );
        prefs.set(
            &format!("accounts.{alice}.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://matrix.tungstn.io/gif-search".to_owned()),
        );
        assert_eq!(
            read_saved_gif_search_url(&prefs, alice).as_deref(),
            Some("https://matrix.tungstn.io/gif-search")
        );

        // Account-scoped preference writes evict ONLY that account's cached Bearer token.
        service.seed_cached_token_for_test(
            alice,
            "https://matrix.tungstn.io/gif-search",
            "tok-alice",
            Duration::from_secs(3600),
        );
        service.seed_cached_token_for_test(
            bob,
            "https://matrix.tungstn.io/gif-search",
            "tok-bob",
            Duration::from_secs(3600),
        );
        prefs.set(
            &format!("accounts.{alice}.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::Bool(false),
        );
        assert!(!service.has_cached_token(alice, "https://matrix.tungstn.io/gif-search"));
        assert!(service.has_cached_token(bob, "https://matrix.tungstn.io/gif-search"));

        // Account-scoped GIF_SEARCH_AUTH_MODE write evicts ONLY that account's cached token.
        service.seed_cached_token_for_test(
            alice,
            "https://matrix.tungstn.io/gif-search",
            "tok-alice-mode",
            Duration::from_secs(3600),
        );
        prefs.set(
            &format!("accounts.{alice}.{}", config::keys::GIF_SEARCH_AUTH_MODE),
            PreferenceValue::String("none".to_owned()),
        );
        assert!(!service.has_cached_token(alice, "https://matrix.tungstn.io/gif-search"));
        assert!(service.has_cached_token(bob, "https://matrix.tungstn.io/gif-search"));

        // Unscoped GIF_SEARCH_AUTH_MODE write evicts all cached tokens.
        service.seed_cached_token_for_test(
            alice,
            "https://matrix.tungstn.io/gif-search",
            "tok-alice-mode-2",
            Duration::from_secs(3600),
        );
        prefs.set(config::keys::GIF_SEARCH_AUTH_MODE, PreferenceValue::Null);
        assert_eq!(service.cached_entry_count(), 0);
        service.seed_cached_token_for_test(
            bob,
            "https://matrix.tungstn.io/gif-search",
            "tok-bob",
            Duration::from_secs(3600),
        );

        // Unrelated preference writes do not evict bob's token.
        prefs.set(
            &format!("accounts.{bob}.ui.theme"),
            PreferenceValue::String("light".to_owned()),
        );
        assert!(service.has_cached_token(bob, "https://matrix.tungstn.io/gif-search"));

        // Account-scoped URL edit evicts bob's token.
        prefs.set(
            &format!("accounts.{bob}.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://other.example.org".to_owned()),
        );
        assert!(!service.has_cached_token(bob, "https://matrix.tungstn.io/gif-search"));

        // Unscoped URL write evicts all cached tokens.
        service.seed_cached_token_for_test(
            alice,
            "https://matrix.tungstn.io/gif-search",
            "tok-alice-2",
            Duration::from_secs(3600),
        );
        service.seed_cached_token_for_test(
            bob,
            "https://matrix.tungstn.io/gif-search",
            "tok-bob-2",
            Duration::from_secs(3600),
        );
        prefs.set(config::keys::GIF_SEARCH_URL, PreferenceValue::Null);
        assert_eq!(service.cached_entry_count(), 0);
    }

    #[test]
    fn cache_evicts_oldest_entry_past_sixteen_entries() {
        let dir = tempfile::tempdir().expect("tempdir");
        let service = test_service(&dir);
        for i in 0..(MAX_AUTH_CACHE_ENTRIES + 3) {
            service.seed_cached_token_for_test(
                "alice",
                &format!("https://host-{i}.example.org"),
                &format!("tok-{i}"),
                Duration::from_secs(3600),
            );
        }
        assert_eq!(service.cached_entry_count(), MAX_AUTH_CACHE_ENTRIES);
        assert!(!service.has_cached_token("alice", "https://host-0.example.org"));
        assert!(!service.has_cached_token("alice", "https://host-2.example.org"));
        assert!(service.has_cached_token("alice", "https://host-3.example.org"));
        assert!(service.has_cached_token("alice", "https://host-18.example.org"));
    }

    #[tokio::test]
    async fn exchanges_openid_token_deduplicates_in_flight_caches_and_retries_once_on_401() {
        let (base, recorded, server) = spawn_mock_server(vec![
            http_json(
                "200 OK",
                r#"{"access_token":"tok-1","token_type":"Bearer","expires_in":3600}"#,
            ),
            http_json("200 OK", r#"{"tags":[]}"#),
            http_json("200 OK", r#"{"results":[]}"#),
            // Next call receives 401 -> refreshes once -> succeeds.
            http_json("401 Unauthorized", r#"{"detail":"secret-upstream-detail"}"#),
            http_json(
                "200 OK",
                r#"{"access_token":"tok-2","token_type":"Bearer","expires_in":3600}"#,
            ),
            http_json("200 OK", r#"{"results":[{"id":"1"}]}"#),
            // Persistent 401 -> retries once and stops with body: None.
            http_json("401 Unauthorized", r#"{"detail":"secret-1"}"#),
            http_json(
                "200 OK",
                r#"{"access_token":"tok-3","token_type":"Bearer","expires_in":3600}"#,
            ),
            http_json("401 Unauthorized", r#"{"detail":"secret-2"}"#),
        ])
        .await;

        let canonical_base = format!("{base}/gif-search");
        let auth_url = build_auth_exchange_url(&canonical_base).expect("auth url");
        let cat_url =
            build_endpoint_url(&canonical_base, &GifSearchEndpointKind::Categories).expect("cat");
        let search_url = build_endpoint_url(
            &canonical_base,
            &GifSearchEndpointKind::Search {
                query: "wave".to_owned(),
                limit: 24,
                pos: None,
            },
        )
        .expect("search");

        let dir = tempfile::tempdir().expect("tempdir");
        let service = Arc::new(test_service(&dir));
        let mint_count = Arc::new(AtomicUsize::new(0));
        let gate_entered = Arc::new(Notify::new());
        let gate_release = Arc::new(Notify::new());

        let s1 = Arc::clone(&service);
        let s2 = Arc::clone(&service);
        let mc1 = Arc::clone(&mint_count);
        let mc2 = Arc::clone(&mint_count);
        let ge1 = Arc::clone(&gate_entered);
        let gr1 = Arc::clone(&gate_release);
        let (cb1, au1, cu1) = (canonical_base.clone(), auth_url.clone(), cat_url.clone());
        let (cb2, au2, su2) = (canonical_base.clone(), auth_url.clone(), search_url.clone());

        let task1 = tokio::spawn(async move {
            s1.execute_authenticated_request(
                "alice",
                &cb1,
                &au1,
                &cu1,
                || true,
                || {
                    let mc = Arc::clone(&mc1);
                    let ge = Arc::clone(&ge1);
                    let gr = Arc::clone(&gr1);
                    async move {
                        let idx = mc.fetch_add(1, Ordering::SeqCst);
                        ge.notify_one();
                        gr.notified().await;
                        Ok(sample_openid(&format!("oid-{idx}")))
                    }
                },
            )
            .await
        });

        gate_entered.notified().await;

        let task2 = tokio::spawn(async move {
            s2.execute_authenticated_request(
                "alice",
                &cb2,
                &au2,
                &su2,
                || true,
                || {
                    let mc = Arc::clone(&mc2);
                    async move {
                        let idx = mc.fetch_add(1, Ordering::SeqCst);
                        Ok(sample_openid(&format!("oid-{idx}")))
                    }
                },
            )
            .await
        });

        tokio::task::yield_now().await;
        gate_release.notify_one();

        let r1 = task1.await.expect("task1").expect("r1 ok");
        let r2 = task2.await.expect("task2").expect("r2 ok");
        assert!(matches!(
            r1,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(_),
                auth_mode: GifSearchAuthMode::MatrixOpenId,
            }
        ));
        assert!(matches!(
            r2,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(_),
                auth_mode: GifSearchAuthMode::MatrixOpenId,
            }
        ));
        assert_eq!(mint_count.load(Ordering::SeqCst), 1, "single-flight dedup");

        // 401 -> single refresh -> 200.
        let refreshed = service
            .execute_authenticated_request(
                "alice",
                &canonical_base,
                &auth_url,
                &search_url,
                || true,
                || {
                    let mc = Arc::clone(&mint_count);
                    async move {
                        let idx = mc.fetch_add(1, Ordering::SeqCst);
                        Ok(sample_openid(&format!("oid-{idx}")))
                    }
                },
            )
            .await
            .expect("refreshed ok");
        assert_eq!(
            refreshed,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(r#"{"results":[{"id":"1"}]}"#.to_owned()),
                auth_mode: GifSearchAuthMode::MatrixOpenId,
            }
        );
        assert_eq!(mint_count.load(Ordering::SeqCst), 2);

        // Persistent 401 -> retries once and strips upstream error body.
        let denied = service
            .execute_authenticated_request(
                "alice",
                &canonical_base,
                &auth_url,
                &search_url,
                || true,
                || {
                    let mc = Arc::clone(&mint_count);
                    async move {
                        let idx = mc.fetch_add(1, Ordering::SeqCst);
                        Ok(sample_openid(&format!("oid-{idx}")))
                    }
                },
            )
            .await
            .expect("denied ok");
        assert_eq!(
            denied,
            AuthenticatedGifSearchResponse::Response {
                status: 401,
                body: None,
                auth_mode: GifSearchAuthMode::MatrixOpenId,
            }
        );
        assert_eq!(mint_count.load(Ordering::SeqCst), 3);

        server.await.expect("mock server finished");
        let reqs = recorded.lock();
        assert!(reqs[0].starts_with("POST /gif-search/api/v2/auth/openid HTTP/1.1"));
        assert!(
            reqs[0]
                .to_ascii_lowercase()
                .contains("content-type: application/json")
        );
        assert!(
            reqs[0]
                .to_ascii_lowercase()
                .contains("accept: application/json")
        );
        assert!(reqs[0].contains("\"access_token\":\"oid-0\""));
        assert!(reqs[0].contains("\"matrix_server_name\":\"matrix.tungstn.io\""));
    }

    #[tokio::test]
    async fn clearing_mid_flight_discards_stale_exchange_and_blocks_caching() {
        let dir = tempfile::tempdir().expect("tempdir");
        let service = Arc::new(test_service(&dir));
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let auth_url = Url::parse("https://matrix.tungstn.io/gif-search/api/v2/auth/openid")
            .expect("auth url");
        let endpoint_url =
            Url::parse("https://matrix.tungstn.io/gif-search/api/v2/categories?type=featured")
                .expect("endpoint url");

        let s = Arc::clone(&service);
        let e = Arc::clone(&entered);
        let r = Arc::clone(&release);
        let pending = tokio::spawn(async move {
            s.execute_authenticated_request(
                "alice",
                "https://matrix.tungstn.io/gif-search",
                &auth_url,
                &endpoint_url,
                || true,
                || {
                    let e = Arc::clone(&e);
                    let r = Arc::clone(&r);
                    async move {
                        e.notify_one();
                        r.notified().await;
                        Ok(sample_openid("oid-stale"))
                    }
                },
            )
            .await
        });

        entered.notified().await;
        service.clear_client("alice");
        release.notify_one();

        let result = pending.await.expect("join pending");
        assert_eq!(result, Err(GifSearchError::Cancelled));
        assert_eq!(service.cached_entry_count(), 0);
        assert_eq!(service.in_flight_count(), 0);
    }

    #[tokio::test]
    async fn failed_exchange_does_not_poison_cache_and_maps_rejection_status() {
        let (base, _recorded, server) = spawn_mock_server(vec![
            http_json("403 Forbidden", r#"{"detail":"secret"}"#),
            http_json("429 Too Many Requests", r#"{"detail":"slow down"}"#),
            http_json(
                "200 OK",
                r#"{"access_token":"tok-after-fail","token_type":"Bearer","expires_in":3600}"#,
            ),
            http_json("200 OK", r#"{"tags":[]}"#),
        ])
        .await;
        let auth_url = build_auth_exchange_url(&base).expect("auth url");
        let cat_url = build_endpoint_url(&base, &GifSearchEndpointKind::Categories).expect("cat");
        let dir = tempfile::tempdir().expect("tempdir");
        let service = test_service(&dir);

        let forbidden = service
            .execute_authenticated_request(
                "alice",
                &base,
                &auth_url,
                &cat_url,
                || true,
                || async { Ok(sample_openid("oid-1")) },
            )
            .await
            .expect("403 mapped");
        assert_eq!(
            forbidden,
            AuthenticatedGifSearchResponse::AuthExchangeRejected { status: 403 }
        );
        assert_eq!(service.cached_entry_count(), 0);
        assert_eq!(service.in_flight_count(), 0);

        let limited = service
            .execute_authenticated_request(
                "alice",
                &base,
                &auth_url,
                &cat_url,
                || true,
                || async { Ok(sample_openid("oid-2")) },
            )
            .await
            .expect("429 mapped");
        assert_eq!(
            limited,
            AuthenticatedGifSearchResponse::AuthExchangeRejected { status: 429 }
        );

        let recovered = service
            .execute_authenticated_request(
                "alice",
                &base,
                &auth_url,
                &cat_url,
                || true,
                || async { Ok(sample_openid("oid-3")) },
            )
            .await
            .expect("recovered ok");
        assert_eq!(
            recovered,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(r#"{"tags":[]}"#.to_owned()),
                auth_mode: GifSearchAuthMode::MatrixOpenId,
            }
        );
        assert!(service.has_cached_token("alice", &base));
        server.await.expect("server finished");
    }

    #[tokio::test]
    async fn blocks_redirects_and_oversized_responses() {
        let oversized_auth = format!(
            r#"{{"access_token":"tok","pad":"{}"}}"#,
            "a".repeat(MAX_AUTH_RESPONSE_BYTES + 16)
        );
        let (base, _recorded, server) = spawn_mock_server(vec![
            "HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_owned(),
            http_json("200 OK", &oversized_auth),
            http_json(
                "200 OK",
                r#"{"access_token":"tok-ok","token_type":"Bearer","expires_in":3600}"#,
            ),
            "HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_owned(),
        ])
        .await;
        let auth_url = build_auth_exchange_url(&base).expect("auth url");
        let cat_url = build_endpoint_url(&base, &GifSearchEndpointKind::Categories).expect("cat");
        let dir = tempfile::tempdir().expect("tempdir");
        let service = test_service(&dir);

        assert_eq!(
            service
                .execute_authenticated_request(
                    "alice",
                    &base,
                    &auth_url,
                    &cat_url,
                    || true,
                    || async { Ok(sample_openid("oid-1")) }
                )
                .await,
            Err(GifSearchError::RedirectBlocked)
        );
        assert_eq!(
            service
                .execute_authenticated_request(
                    "alice",
                    &base,
                    &auth_url,
                    &cat_url,
                    || true,
                    || async { Ok(sample_openid("oid-2")) }
                )
                .await,
            Err(GifSearchError::TooLarge)
        );
        assert_eq!(
            service
                .execute_authenticated_request(
                    "alice",
                    &base,
                    &auth_url,
                    &cat_url,
                    || true,
                    || async { Ok(sample_openid("oid-3")) }
                )
                .await,
            Err(GifSearchError::RedirectBlocked)
        );
        server.await.expect("server finished");
    }

    #[tokio::test]
    async fn short_ttl_tokens_are_not_cached_and_dropped_leader_wakes_waiter() {
        let dir = tempfile::tempdir().expect("tempdir");
        let service = Arc::new(test_service(&dir));
        let entered = Arc::new(Notify::new());
        let never_release = Arc::new(Notify::new());
        let auth_url = Url::parse("https://matrix.tungstn.io/api/v2/auth/openid").expect("url");

        let s1 = Arc::clone(&service);
        let e1 = Arc::clone(&entered);
        let nr = Arc::clone(&never_release);
        let au1 = auth_url.clone();
        let leader = tokio::spawn(async move {
            let mint = || {
                let e = Arc::clone(&e1);
                let nr = Arc::clone(&nr);
                async move {
                    e.notify_one();
                    nr.notified().await;
                    Ok(sample_openid("oid-never"))
                }
            };
            s1.get_bearer_token("alice", "https://matrix.tungstn.io", &au1, None, &mint)
                .await
        });
        entered.notified().await;

        let s2 = Arc::clone(&service);
        let au2 = auth_url.clone();
        let waiter = tokio::spawn(async move {
            let mint = || async { Ok(sample_openid("oid-waiter")) };
            s2.get_bearer_token("alice", "https://matrix.tungstn.io", &au2, None, &mint)
                .await
        });
        tokio::task::yield_now().await;

        leader.abort();
        let _ = leader.await;
        assert_eq!(
            waiter.await.expect("waiter completed"),
            Err(GifSearchError::Cancelled)
        );
        assert_eq!(service.in_flight_count(), 0);

        // Short TTL (<= 35s) is returned once without populating the cache.
        let (base, _recorded, server) = spawn_mock_server(vec![
            http_json(
                "200 OK",
                r#"{"access_token":"tok-short","token_type":"Bearer","expires_in":35}"#,
            ),
            http_json("200 OK", r#"{"tags":[]}"#),
        ])
        .await;
        let short_auth = build_auth_exchange_url(&base).expect("auth");
        let short_cat = build_endpoint_url(&base, &GifSearchEndpointKind::Categories).expect("cat");
        let resp = service
            .execute_authenticated_request(
                "alice",
                &base,
                &short_auth,
                &short_cat,
                || true,
                || async { Ok(sample_openid("oid-short")) },
            )
            .await
            .expect("short ttl ok");
        assert!(matches!(
            resp,
            AuthenticatedGifSearchResponse::Response { status: 200, .. }
        ));
        assert!(!service.has_cached_token("alice", &base));
        server.await.expect("server finished");
    }

    #[tokio::test]
    async fn expiry_skew_forces_refresh_and_logout_invalidation_clears_only_target_account() {
        let dir = tempfile::tempdir().expect("tempdir");
        let app = crate::App::new(dir.path().to_path_buf()).expect("open app");
        let base_url = "https://matrix.tungstn.io/gif-search";

        // Unknown client with Matrix auth enabled fails closed before touching network.
        app.preferences().set(
            &format!("accounts.missing-client.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String(base_url.to_owned()),
        );
        app.preferences().set(
            &format!(
                "accounts.missing-client.{}",
                config::keys::GIF_SEARCH_MATRIX_AUTH
            ),
            PreferenceValue::Bool(true),
        );
        assert_eq!(
            app.gif_search()
                .fetch(
                    app.clients().as_ref(),
                    app.preferences().as_ref(),
                    Some("missing-client"),
                    base_url,
                    &GifSearchEndpointKind::Categories,
                )
                .await,
            Err(GifSearchError::ClientNotFound)
        );

        // Logout invalidation clears only the target account's cached Bearer token.
        app.gif_search().seed_cached_token_for_test(
            "alice@example.org",
            base_url,
            "tok-alice",
            Duration::from_secs(3600),
        );
        app.gif_search().seed_cached_token_for_test(
            "bob@example.org",
            base_url,
            "tok-bob",
            Duration::from_secs(3600),
        );
        let _ = app.clients().logout("alice@example.org").await;
        assert!(
            !app.gif_search()
                .has_cached_token("alice@example.org", base_url)
        );
        assert!(
            app.gif_search()
                .has_cached_token("bob@example.org", base_url)
        );

        // Token inside the 30s expiry skew window is evicted and refreshed.
        let (base, _recorded, server) = spawn_mock_server(vec![
            http_json(
                "200 OK",
                r#"{"access_token":"tok-refreshed","token_type":"Bearer","expires_in":3600}"#,
            ),
            http_json("200 OK", r#"{"tags":[]}"#),
        ])
        .await;
        let auth_url = build_auth_exchange_url(&base).expect("auth url");
        let cat_url = build_endpoint_url(&base, &GifSearchEndpointKind::Categories).expect("cat");
        let service = test_service(&dir);
        service.seed_cached_token_for_test("alice", &base, "tok-expiring", Duration::from_secs(25));
        let mint_calls = Arc::new(AtomicUsize::new(0));
        let mc = Arc::clone(&mint_calls);
        let resp = service
            .execute_authenticated_request(
                "alice",
                &base,
                &auth_url,
                &cat_url,
                || true,
                || {
                    let mc = Arc::clone(&mc);
                    async move {
                        mc.fetch_add(1, Ordering::SeqCst);
                        Ok(sample_openid("oid-refresh"))
                    }
                },
            )
            .await
            .expect("refresh ok");
        assert!(matches!(
            resp,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                auth_mode: GifSearchAuthMode::MatrixOpenId,
                ..
            }
        ));
        assert_eq!(mint_calls.load(Ordering::SeqCst), 1);
        server.await.expect("server finished");
    }

    #[tokio::test]
    async fn does_not_retry_401_when_config_becomes_invalid_during_request() {
        let (base, _recorded, server) = spawn_mock_server(vec![http_json(
            "401 Unauthorized",
            r#"{"detail":"expired"}"#,
        )])
        .await;
        let auth_url = build_auth_exchange_url(&base).expect("auth url");
        let cat_url = build_endpoint_url(&base, &GifSearchEndpointKind::Categories).expect("cat");
        let dir = tempfile::tempdir().expect("tempdir");
        let service = test_service(&dir);
        service.seed_cached_token_for_test("alice", &base, "tok-cached", Duration::from_secs(3600));
        let mint_calls = Arc::new(AtomicUsize::new(0));
        let mc = Arc::clone(&mint_calls);

        let resp = service
            .execute_authenticated_request(
                "alice",
                &base,
                &auth_url,
                &cat_url,
                || false,
                || {
                    let mc = Arc::clone(&mc);
                    async move {
                        mc.fetch_add(1, Ordering::SeqCst);
                        Ok(sample_openid("oid-should-not-run"))
                    }
                },
            )
            .await
            .expect("returns initial 401");
        assert_eq!(
            resp,
            AuthenticatedGifSearchResponse::Response {
                status: 401,
                body: None,
                auth_mode: GifSearchAuthMode::MatrixOpenId,
            }
        );
        assert_eq!(mint_calls.load(Ordering::SeqCst), 0);
        server.await.expect("server finished");
    }

    #[tokio::test]
    async fn fetch_enforces_public_https_and_saved_preference_match() {
        let dir = tempfile::tempdir().expect("tempdir");
        let app = crate::App::new(dir.path().to_path_buf()).expect("open app");
        let prefs = app.preferences();
        let clients = app.clients();
        let service = app.gif_search();

        // Rejects insecure, IP-literal, loopback, and private URLs before consulting clients or preferences.
        for bad in [
            "http://tenor.example/gif",
            "https://127.0.0.1/gif",
            "https://192.168.1.5/gif",
            "https://localhost/gif",
            "https://intranet/gif",
        ] {
            let err = service
                .fetch(
                    clients.as_ref(),
                    prefs.as_ref(),
                    Some("alice"),
                    bad,
                    &GifSearchEndpointKind::Categories,
                )
                .await
                .expect_err("non-public or non-https URL must be rejected");
            assert!(
                matches!(
                    err,
                    GifSearchError::InvalidBaseUrl | GifSearchError::BlockedHost
                ),
                "unexpected error for {bad}: {err:?}"
            );
        }

        // Unauthenticated non-empty client_id is rejected before reading account preferences.
        assert_eq!(
            service
                .fetch(
                    clients.as_ref(),
                    prefs.as_ref(),
                    Some("alice"),
                    "https://tenor.example/gif",
                    &GifSearchEndpointKind::Categories,
                )
                .await,
            Err(GifSearchError::ClientNotFound)
        );

        // Register an authenticated mock Matrix client for alice to exercise preference matching.
        let mock = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = mock.client_builder().build().await;
        let session = Arc::new(crate::client::ClientSession::new(
            "alice".to_owned(),
            client,
            None,
        ));
        assert!(clients.try_insert_session(session).is_some());

        // Rejects when no saved preference exists.
        assert_eq!(
            service
                .fetch(
                    clients.as_ref(),
                    prefs.as_ref(),
                    Some("alice"),
                    "https://tenor.example/gif",
                    &GifSearchEndpointKind::Categories,
                )
                .await,
            Err(GifSearchError::InvalidBaseUrl)
        );

        // Rejects when expected_base_url differs from saved global preference.
        prefs.set(
            config::keys::GIF_SEARCH_URL,
            PreferenceValue::String("https://saved.example/gif/".to_owned()),
        );
        assert_eq!(
            service
                .fetch(
                    clients.as_ref(),
                    prefs.as_ref(),
                    None,
                    "https://other.example/gif",
                    &GifSearchEndpointKind::Categories,
                )
                .await,
            Err(GifSearchError::UrlMismatch)
        );

        // Rejects when account-scoped saved preference differs from expected_base_url,
        // even if the legacy global preference matches.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://alice-only.example/gif".to_owned()),
        );
        assert_eq!(
            service
                .fetch(
                    clients.as_ref(),
                    prefs.as_ref(),
                    Some("alice"),
                    "https://saved.example/gif",
                    &GifSearchEndpointKind::Categories,
                )
                .await,
            Err(GifSearchError::UrlMismatch)
        );

        // Rejects invalid request parameters (empty query) even when saved URL matches.
        assert_eq!(
            service
                .fetch(
                    clients.as_ref(),
                    prefs.as_ref(),
                    Some("alice"),
                    "https://ALICE-ONLY.EXAMPLE:443/gif///",
                    &GifSearchEndpointKind::Search {
                        query: "   ".to_owned(),
                        limit: 24,
                        pos: None,
                    },
                )
                .await,
            Err(GifSearchError::InvalidRequest)
        );
    }

    #[tokio::test]
    async fn unauthenticated_client_id_fails_closed_before_reading_prefs_or_decrypting_credentials()
    {
        let dir = tempfile::tempdir().expect("tempdir");
        let events = Arc::new(crate::event_bus::EventBus::new());
        let search = Arc::new(
            crate::search::SearchIndexService::open(dir.path().join("search.sqlite3"))
                .expect("open search"),
        );
        let clients = Arc::new(
            ClientManager::new(dir.path().to_path_buf(), events, search).expect("client manager"),
        );
        let prefs = PreferenceStore::open(&dir.path().join("prefs.json")).expect("open prefs");

        // Write a real encrypted credentials file on disk, then open it through a production
        // `GifSearchCredentialStore` (uninitialized `PROTECTION`): if any code path tries to read
        // or decrypt `gif-search-credentials.enc`, it returns `StorageProtectionUnavailable`
        // instead of `ClientNotFound`.
        let creds_path = dir.path().join("gif-search-credentials.enc");
        let test_store = GifSearchCredentialStore::with_test_key(
            creds_path.clone(),
            Zeroizing::new([0x5au8; 32]),
        );
        test_store
            .set(
                "soft-logged-out-alice",
                "https://api.klipy.com/v2".to_owned(),
                test_api_key("secret-klipy-key"),
            )
            .expect("seed encrypted key");

        let prod_service =
            GifSearchService::new(Arc::new(GifSearchCredentialStore::new(creds_path.clone())));

        // Configure saved URL + both Matrix auth on/off combinations for the unauthenticated user.
        prefs.set(
            &format!(
                "accounts.soft-logged-out-alice.{}",
                config::keys::GIF_SEARCH_URL
            ),
            PreferenceValue::String("https://api.klipy.com".to_owned()),
        );
        for (url_arg, matrix_auth) in [
            ("https://api.klipy.com", false),
            ("https://api.klipy.com", true),
            ("https://different-url.example/v2", false),
        ] {
            prefs.set(
                &format!(
                    "accounts.soft-logged-out-alice.{}",
                    config::keys::GIF_SEARCH_MATRIX_AUTH
                ),
                PreferenceValue::Bool(matrix_auth),
            );
            assert_eq!(
                prod_service
                    .fetch(
                        clients.as_ref(),
                        &prefs,
                        Some("soft-logged-out-alice"),
                        url_arg,
                        &GifSearchEndpointKind::Categories,
                    )
                    .await,
                Err(GifSearchError::ClientNotFound),
                "unauthenticated fetch must fail closed before reading prefs or decrypting credentials (url={url_arg}, matrix_auth={matrix_auth})"
            );
        }

        // Also verify `execute_fetch_pipeline` rejects unauthenticated client_id before touching
        // `gif-search-credentials.enc`, even when the account has no Matrix auth and no bound key.
        let klipy_v2 = "https://api.klipy.com/v2";
        let auth_url = build_auth_exchange_url(klipy_v2).expect("auth url");
        let cat_url =
            build_endpoint_url(klipy_v2, &GifSearchEndpointKind::Categories).expect("cat url");
        for target_id in ["soft-logged-out-alice", "bob-without-key"] {
            assert_eq!(
                prod_service
                    .execute_fetch_pipeline(
                        &prefs,
                        Some(target_id),
                        "https://api.klipy.com",
                        klipy_v2,
                        &cat_url,
                        &auth_url,
                        |_| Err::<(String, ()), _>(GifSearchError::ClientNotFound),
                        |()| async { panic!("must not mint openid for unauthenticated client") },
                    )
                    .await,
                Err(GifSearchError::ClientNotFound),
                "pipeline must fail closed identically for unauthenticated {target_id}"
            );
        }
    }

    #[tokio::test]
    async fn send_get_without_auth_returns_json_strips_error_body_and_blocks_redirects_and_oversize()
     {
        let oversized = format!(
            r#"{{"results":"{}"}}"#,
            "x".repeat(MAX_SEARCH_RESPONSE_BYTES + 64)
        );
        let (base, recorded, server) = spawn_mock_server(vec![
            http_json("200 OK", r#"{"results":[{"id":"1"}],"next":"2"}"#),
            http_json("401 Unauthorized", r#"{"detail":"secret-body"}"#),
            "HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_owned(),
            http_json("200 OK", &oversized),
        ])
        .await;

        let search_url = build_endpoint_url(
            &base,
            &GifSearchEndpointKind::Search {
                query: "cats".to_owned(),
                limit: 24,
                pos: Some("1".to_owned()),
            },
        )
        .expect("search url");
        let dir = tempfile::tempdir().expect("tempdir");
        let service = test_service(&dir);

        let ok = service
            .send_get(&search_url, None, None)
            .await
            .expect("200 ok")
            .into_wire_response(GifSearchAuthMode::None);
        assert_eq!(
            ok,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(r#"{"results":[{"id":"1"}],"next":"2"}"#.to_owned()),
                auth_mode: GifSearchAuthMode::None,
            }
        );

        let unauthorized = service
            .send_get(&search_url, None, None)
            .await
            .expect("401 mapped")
            .into_wire_response(GifSearchAuthMode::None);
        assert_eq!(
            unauthorized,
            AuthenticatedGifSearchResponse::Response {
                status: 401,
                body: None,
                auth_mode: GifSearchAuthMode::None,
            }
        );

        assert_eq!(
            service.send_get(&search_url, None, None).await.err(),
            Some(GifSearchError::RedirectBlocked)
        );
        assert_eq!(
            service.send_get(&search_url, None, None).await.err(),
            Some(GifSearchError::TooLarge)
        );

        server.await.expect("mock server finished");
        let reqs = recorded.lock();
        assert_eq!(reqs.len(), 4);
        assert!(reqs[0].starts_with("GET /api/v2/search?q=cats&limit=24&pos=1 HTTP/1.1"));
        assert!(
            !reqs[0].to_ascii_lowercase().contains("authorization:"),
            "unauthenticated GIF search must never send Authorization header: {}",
            reqs[0]
        );
        assert!(!reqs[0].contains("key="));
    }

    #[tokio::test]
    async fn unified_fetch_precedence_matrix_openid_overrides_api_key_and_url_mismatch_suppresses_key()
     {
        let (base, recorded, server) = spawn_mock_server(vec![
            // 1. Matrix OpenID overrides saved bound API key (POST auth/openid + GET with Bearer, no ?key=).
            http_json(
                "200 OK",
                r#"{"access_token":"bearer-tok-1","token_type":"Bearer","expires_in":3600}"#,
            ),
            http_json("200 OK", r#"{"tags":[{"name":"openid"}]}"#),
            // 2. Matrix OpenID exchange rejected -> fails closed with zero fallback to ?key=.
            http_json("403 Forbidden", r#"{"detail":"denied"}"#),
            // 3. Matrix OpenID disabled + matching bound API key -> sends ?key=, no Authorization.
            http_json("200 OK", r#"{"results":[{"id":"klipy-1"}]}"#),
            // 4. Explicit None mode sends unauthenticated GET even if URL differs.
            http_json("200 OK", r#"{"tags":[{"name":"public-none-mode"}]}"#),
            // 5. client_id: None -> never uses any account's Matrix auth or API key.
            http_json("200 OK", r#"{"tags":[{"name":"public-anon"}]}"#),
            // 6. Redirect during API-key request -> RedirectBlocked without leaking key in error.
            "HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_owned(),
        ])
        .await;

        let dir = tempfile::tempdir().expect("tempdir");
        let prefs = PreferenceStore::open(&dir.path().join("prefs.json")).expect("open prefs");
        let service = test_service(&dir);

        let v2_base = format!("{base}/v2");
        let api_v2_base = resolve_api_v2_base(&v2_base).expect("resolve v2 base");
        assert_eq!(api_v2_base, v2_base);
        let auth_url = build_auth_exchange_url(&api_v2_base).expect("auth url");
        let cat_url =
            build_endpoint_url(&api_v2_base, &GifSearchEndpointKind::Categories).expect("cat url");
        let search_url = build_endpoint_url(
            &api_v2_base,
            &GifSearchEndpointKind::Search {
                query: "cat".to_owned(),
                limit: 10,
                pos: None,
            },
        )
        .expect("search url");

        // Save bound API key for alice on `api_v2_base`.
        let secret_key = "klipy_SUPER_SECRET_API_KEY_12345";
        service
            .credentials
            .set("alice", api_v2_base.clone(), test_api_key(secret_key))
            .expect("store alice key");

        // 1. Enable Matrix OpenID -> MUST override saved API key and never append ?key=.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::Bool(true),
        );
        let openid_resp = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                &v2_base,
                &api_v2_base,
                &cat_url,
                &auth_url,
                |id| Ok((id.to_owned(), ())),
                |()| async { Ok(sample_openid("oid-priority-1")) },
            )
            .await
            .expect("openid response");
        assert_eq!(
            openid_resp,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(r#"{"tags":[{"name":"openid"}]}"#.to_owned()),
                auth_mode: GifSearchAuthMode::MatrixOpenId,
            }
        );

        // 2. Clear cached Bearer token and fail OpenID exchange with 403 -> MUST NOT fall back to ?key=.
        service.clear_client("alice");
        let rejected_resp = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                &v2_base,
                &api_v2_base,
                &cat_url,
                &auth_url,
                |id| Ok((id.to_owned(), ())),
                |()| async { Ok(sample_openid("oid-rejected")) },
            )
            .await
            .expect("403 mapped to AuthExchangeRejected");
        assert_eq!(
            rejected_resp,
            AuthenticatedGifSearchResponse::AuthExchangeRejected { status: 403 }
        );

        // OpenID mint failure also fails closed without falling back to ?key=.
        let mint_failed = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                &v2_base,
                &api_v2_base,
                &cat_url,
                &auth_url,
                |id| Ok((id.to_owned(), ())),
                |()| async { Err(GifSearchError::OpenIdRequestFailed) },
            )
            .await;
        assert_eq!(mint_failed, Err(GifSearchError::OpenIdRequestFailed));

        // 3. Disable Matrix OpenID -> bound API key becomes active!
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::Bool(false),
        );
        // Unauthenticated client with a saved API key MUST fail closed (never send ?key=).
        let unauth_key_err = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                &v2_base,
                &api_v2_base,
                &search_url,
                &auth_url,
                |_| Err::<(String, ()), _>(GifSearchError::ClientNotFound),
                |()| async { panic!("must not mint openid for api key path") },
            )
            .await;
        assert_eq!(unauth_key_err, Err(GifSearchError::ClientNotFound));

        let api_key_resp = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                &v2_base,
                &api_v2_base,
                &search_url,
                &auth_url,
                |id| Ok((id.to_owned(), ())),
                |()| async { panic!("must not mint openid when matrix auth is off") },
            )
            .await
            .expect("api key response");
        assert_eq!(
            api_key_resp,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(r#"{"results":[{"id":"klipy-1"}]}"#.to_owned()),
                auth_mode: GifSearchAuthMode::ApiKey,
            }
        );

        // 4. URL mismatch in ApiKey mode fails closed with ApiKeyMissing (never downgrades to public GET).
        let other_base = format!("{base}/other");
        let other_api_v2_base = resolve_api_v2_base(&other_base).expect("other api v2");
        let other_cat_url =
            build_endpoint_url(&other_api_v2_base, &GifSearchEndpointKind::Categories)
                .expect("other cat");
        let other_auth_url = build_auth_exchange_url(&other_api_v2_base).expect("other auth");
        let mismatch_err = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                &other_base,
                &other_api_v2_base,
                &other_cat_url,
                &other_auth_url,
                |id| Ok((id.to_owned(), ())),
                |()| async { panic!("must not mint openid") },
            )
            .await
            .expect_err("mismatch in ApiKey mode must fail closed");
        assert_eq!(mismatch_err, GifSearchError::ApiKeyMissing);

        // Explicit None mode sends unauthenticated GET without reading saved key or minting OpenID.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_AUTH_MODE),
            PreferenceValue::String("none".to_owned()),
        );
        let none_resp = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                &other_base,
                &other_api_v2_base,
                &other_cat_url,
                &other_auth_url,
                |id| Ok((id.to_owned(), ())),
                |()| async { panic!("must not mint openid in None mode") },
            )
            .await
            .expect("explicit None mode public response");
        assert_eq!(
            none_resp,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(r#"{"tags":[{"name":"public-none-mode"}]}"#.to_owned()),
                auth_mode: GifSearchAuthMode::None,
            }
        );

        // Restore ApiKey mode for step 6 redirect test.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_AUTH_MODE),
            PreferenceValue::String("api_key".to_owned()),
        );

        // 5. client_id: None never touches any account's Matrix auth or API key.
        let anon_resp = service
            .execute_fetch_pipeline(
                &prefs,
                None,
                &v2_base,
                &api_v2_base,
                &cat_url,
                &auth_url,
                |_| Err::<(String, ()), _>(GifSearchError::ClientNotFound),
                |()| async { panic!("must not mint openid") },
            )
            .await
            .expect("anonymous public response");
        assert_eq!(
            anon_resp,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(r#"{"tags":[{"name":"public-anon"}]}"#.to_owned()),
                auth_mode: GifSearchAuthMode::None,
            }
        );

        // 6. Redirect during API-key request returns RedirectBlocked and never leaks secret key.
        let redirect_err = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                &v2_base,
                &api_v2_base,
                &search_url,
                &auth_url,
                |id| Ok((id.to_owned(), ())),
                |()| async { panic!("must not mint openid") },
            )
            .await
            .expect_err("redirect blocked");
        assert_eq!(redirect_err, GifSearchError::RedirectBlocked);
        assert!(!redirect_err.to_string().contains(secret_key));
        assert!(!format!("{redirect_err:?}").contains(secret_key));

        server.await.expect("mock server finished");
        let reqs = recorded.lock();
        assert_eq!(reqs.len(), 7);

        // Req 0 & 1: Matrix OpenID exchange + Bearer GET with NO ?key=.
        assert!(reqs[0].starts_with("POST /v2/auth/openid HTTP/1.1"));
        assert!(reqs[1].starts_with("GET /v2/categories?type=featured HTTP/1.1"));
        assert!(
            reqs[1]
                .to_ascii_lowercase()
                .contains("authorization: bearer bearer-tok-1")
        );
        assert!(!reqs[1].contains("key="));
        assert!(!reqs[1].contains(secret_key));

        // Req 2: Rejected OpenID exchange (no follow-up GET with ?key=).
        assert!(reqs[2].starts_with("POST /v2/auth/openid HTTP/1.1"));

        // Req 3: API key GET with strictly minimal params + ?key=, NO Authorization header.
        assert!(
            reqs[3].starts_with(&format!(
                "GET /v2/search?q=cat&limit=10&key={secret_key} HTTP/1.1"
            )),
            "unexpected API key request line: {}",
            reqs[3]
        );
        assert!(!reqs[3].to_ascii_lowercase().contains("authorization:"));

        // Req 4: URL mismatch -> public GET with NO ?key= and NO Authorization.
        assert!(reqs[4].starts_with("GET /other/api/v2/categories?type=featured HTTP/1.1"));
        assert!(!reqs[4].contains("key="));
        assert!(!reqs[4].contains(secret_key));
        assert!(!reqs[4].to_ascii_lowercase().contains("authorization:"));

        // Req 5: client_id: None -> public GET with NO ?key= and NO Authorization.
        assert!(reqs[5].starts_with("GET /v2/categories?type=featured HTTP/1.1"));
        assert!(!reqs[5].contains("key="));
        assert!(!reqs[5].contains(secret_key));
        assert!(!reqs[5].to_ascii_lowercase().contains("authorization:"));
    }

    #[tokio::test]
    async fn set_clear_and_status_validate_client_url_key_and_fail_closed_without_protection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let events = Arc::new(crate::event_bus::EventBus::new());
        let search = Arc::new(
            crate::search::SearchIndexService::open(dir.path().join("search.sqlite3"))
                .expect("open search"),
        );
        let clients = Arc::new(
            ClientManager::new(dir.path().to_path_buf(), events, search).expect("client manager"),
        );
        let prefs = PreferenceStore::open(&dir.path().join("prefs.json")).expect("open prefs");
        let service = test_service(&dir);

        // Unauthenticated client rejected for auth_status, set_api_key, and clear_api_key.
        assert_eq!(
            service.auth_status(&clients, &prefs, "alice"),
            Err(GifSearchError::ClientNotFound)
        );
        assert_eq!(
            service.set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://api.klipy.com",
                Zeroizing::new("valid-key".to_owned()),
            ),
            Err(GifSearchError::ClientNotFound)
        );
        assert_eq!(
            service.clear_api_key(&clients, &prefs, "alice"),
            Err(GifSearchError::ClientNotFound)
        );

        // Register an authenticated mock Matrix client for alice.
        let mock = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = mock.client_builder().build().await;
        let session = Arc::new(crate::client::ClientSession::new(
            "alice".to_owned(),
            client,
            None,
        ));
        assert!(clients.try_insert_session(session).is_some());

        // Initially no URL and no key -> None.
        assert_eq!(
            service
                .auth_status(&clients, &prefs, "alice")
                .expect("initial status"),
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::None,
                effective_auth: GifSearchAuthMode::None,
                api_key_configured: false,
                api_key_bound_base_url: None,
                api_key_matches_saved_url: false,
            }
        );

        // Invalid API keys rejected before checking URL.
        assert_eq!(
            service.set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://api.klipy.com",
                Zeroizing::new("bad key with space".to_owned()),
            ),
            Err(GifSearchError::InvalidApiKey)
        );
        assert_eq!(
            service.set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://api.klipy.com",
                Zeroizing::new(String::new()),
            ),
            Err(GifSearchError::InvalidApiKey)
        );

        // Missing saved URL rejected.
        assert_eq!(
            service.set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://api.klipy.com",
                Zeroizing::new("klipy-secret-1".to_owned()),
            ),
            Err(GifSearchError::InvalidBaseUrl)
        );

        // Save Klipy root URL; mismatched expectedBaseUrl rejected.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://api.klipy.com".to_owned()),
        );
        assert_eq!(
            service.set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://other.example/gif",
                Zeroizing::new("klipy-secret-1".to_owned()),
            ),
            Err(GifSearchError::UrlMismatch)
        );

        // Seed a cached Bearer token to prove set_api_key invalidates it.
        service.seed_cached_token_for_test(
            "alice",
            "https://api.klipy.com/v2",
            "stale-bearer",
            Duration::from_secs(3600),
        );

        // Matching URL persists encrypted key bound to resolved /v2 base URL.
        let status = service
            .set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://API.KLIPY.COM:443/",
                Zeroizing::new("klipy-secret-1".to_owned()),
            )
            .expect("set api key");
        assert_eq!(
            status,
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::ApiKey,
                effective_auth: GifSearchAuthMode::ApiKey,
                api_key_configured: true,
                api_key_bound_base_url: Some("https://api.klipy.com/v2".to_owned()),
                api_key_matches_saved_url: true,
            }
        );
        assert!(!service.has_cached_token("alice", "https://api.klipy.com/v2"));

        // Explicit /v2 URL still matches the same bound API v2 base URL.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://api.klipy.com/v2".to_owned()),
        );
        assert_eq!(
            service
                .auth_status(&clients, &prefs, "alice")
                .expect("status with explicit /v2"),
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::ApiKey,
                effective_auth: GifSearchAuthMode::ApiKey,
                api_key_configured: true,
                api_key_bound_base_url: Some("https://api.klipy.com/v2".to_owned()),
                api_key_matches_saved_url: true,
            }
        );

        // Changing URL while configured_mode = ApiKey shows mismatch + effective_auth = None,
        // while keeping configured_mode = ApiKey.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://matrix.tungstn.io/gif-search".to_owned()),
        );
        assert_eq!(
            service
                .auth_status(&clients, &prefs, "alice")
                .expect("status after url change"),
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::ApiKey,
                effective_auth: GifSearchAuthMode::None,
                api_key_configured: true,
                api_key_bound_base_url: Some("https://api.klipy.com/v2".to_owned()),
                api_key_matches_saved_url: false,
            }
        );

        // Clear removes encrypted file, resets configured_mode to None, and invalidates Bearer cache.
        service.seed_cached_token_for_test(
            "alice",
            "https://matrix.tungstn.io/gif-search/api/v2",
            "stale-bearer-2",
            Duration::from_secs(3600),
        );
        let cleared = service
            .clear_api_key(&clients, &prefs, "alice")
            .expect("clear api key");
        assert_eq!(
            cleared,
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::None,
                effective_auth: GifSearchAuthMode::None,
                api_key_configured: false,
                api_key_bound_base_url: None,
                api_key_matches_saved_url: false,
            }
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_AUTH_MODE
            )),
            PreferenceValue::String("none".to_owned())
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_MATRIX_AUTH
            )),
            PreferenceValue::Bool(false)
        );
        assert!(!service.has_cached_token("alice", "https://matrix.tungstn.io/gif-search/api/v2"));
        assert!(!service.credentials.path().exists());

        // Production storage_protection backend fails closed when PROTECTION is uninitialized.
        let unprotected = GifSearchService::new(Arc::new(GifSearchCredentialStore::new(
            dir.path().join("unprotected-credentials.enc"),
        )));
        assert_eq!(
            unprotected.set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://matrix.tungstn.io/gif-search",
                Zeroizing::new("must-not-write-plaintext".to_owned()),
            ),
            Err(GifSearchError::StorageProtectionUnavailable)
        );
        assert!(!dir.path().join("unprotected-credentials.enc").exists());
    }

    #[tokio::test]
    async fn set_auth_mode_enforces_mutual_exclusivity_legacy_migration_and_fail_closed_storage() {
        let dir = tempfile::tempdir().expect("tempdir");
        let events = Arc::new(crate::event_bus::EventBus::new());
        let search = Arc::new(
            crate::search::SearchIndexService::open(dir.path().join("search.sqlite3"))
                .expect("open search"),
        );
        let clients = Arc::new(
            ClientManager::new(dir.path().to_path_buf(), events, search).expect("client manager"),
        );
        let prefs = PreferenceStore::open(&dir.path().join("prefs.json")).expect("open prefs");
        let service = test_service(&dir);

        // Unauthenticated client rejected for set_auth_mode.
        assert_eq!(
            service.set_auth_mode(&clients, &prefs, "alice", GifSearchAuthMode::MatrixOpenId),
            Err(GifSearchError::ClientNotFound)
        );

        let mock = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = mock.client_builder().build().await;
        let session = Arc::new(crate::client::ClientSession::new(
            "alice".to_owned(),
            client,
            None,
        ));
        assert!(clients.try_insert_session(session).is_some());

        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://api.klipy.com".to_owned()),
        );

        // Setting ApiKey mode without an existing key fails with InvalidRequest.
        assert_eq!(
            service.set_auth_mode(&clients, &prefs, "alice", GifSearchAuthMode::ApiKey),
            Err(GifSearchError::InvalidRequest)
        );

        // Legacy migration case A: gif_search_matrix_auth = true + stored key -> resolves MatrixOpenId.
        service
            .credentials
            .set(
                "alice",
                "https://api.klipy.com/v2".to_owned(),
                test_api_key("legacy-unused-key"),
            )
            .expect("seed legacy key");
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::Bool(true),
        );
        assert_eq!(
            service
                .auth_status(&clients, &prefs, "alice")
                .expect("legacy dual status"),
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::MatrixOpenId,
                effective_auth: GifSearchAuthMode::MatrixOpenId,
                api_key_configured: true,
                api_key_bound_base_url: Some("https://api.klipy.com/v2".to_owned()),
                api_key_matches_saved_url: true,
            }
        );

        // set_auth_mode(ApiKey) succeeds when a saved key already exists (e.g. legacy dual-configured
        // account), atomically disabling Matrix auth and clearing cached Bearer tokens.
        service.seed_cached_token_for_test(
            "alice",
            "https://api.klipy.com/v2",
            "legacy-dual-bearer",
            Duration::from_secs(3600),
        );
        let switched_to_existing_key = service
            .set_auth_mode(&clients, &prefs, "alice", GifSearchAuthMode::ApiKey)
            .expect("switch to ApiKey when saved key exists");
        assert_eq!(
            switched_to_existing_key,
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::ApiKey,
                effective_auth: GifSearchAuthMode::ApiKey,
                api_key_configured: true,
                api_key_bound_base_url: Some("https://api.klipy.com/v2".to_owned()),
                api_key_matches_saved_url: true,
            }
        );
        assert!(!service.has_cached_token("alice", "https://api.klipy.com/v2"));
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_MATRIX_AUTH
            )),
            PreferenceValue::Bool(false)
        );
        // Restore legacy dual-configured state (MatrixOpenId with unused key) for clear_api_key check.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_AUTH_MODE),
            PreferenceValue::Null,
        );
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::Bool(true),
        );

        // Clearing legacy unused key while in MatrixOpenId preserves MatrixOpenId!
        let cleaned_legacy = service
            .clear_api_key(&clients, &prefs, "alice")
            .expect("clear legacy unused key");
        assert_eq!(
            cleaned_legacy,
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::MatrixOpenId,
                effective_auth: GifSearchAuthMode::MatrixOpenId,
                api_key_configured: false,
                api_key_bound_base_url: None,
                api_key_matches_saved_url: false,
            }
        );
        assert!(!service.credentials.path().exists());

        // set_api_key while Matrix auth is active atomically switches to ApiKey, disables Matrix auth,
        // and clears cached Bearer tokens.
        service.seed_cached_token_for_test(
            "alice",
            "https://api.klipy.com/v2",
            "matrix-bearer-before-api-key",
            Duration::from_secs(3600),
        );
        let api_status = service
            .set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://api.klipy.com",
                Zeroizing::new("fresh-api-key".to_owned()),
            )
            .expect("set api key from matrix mode");
        assert_eq!(
            api_status,
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::ApiKey,
                effective_auth: GifSearchAuthMode::ApiKey,
                api_key_configured: true,
                api_key_bound_base_url: Some("https://api.klipy.com/v2".to_owned()),
                api_key_matches_saved_url: true,
            }
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_AUTH_MODE
            )),
            PreferenceValue::String("api_key".to_owned())
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_MATRIX_AUTH
            )),
            PreferenceValue::Bool(false)
        );
        assert!(!service.has_cached_token("alice", "https://api.klipy.com/v2"));

        // set_auth_mode(MatrixOpenId) atomically deletes the stored API key, enables Matrix auth,
        // and clears cached Bearer tokens.
        service.seed_cached_token_for_test(
            "alice",
            "https://api.klipy.com/v2",
            "stale-bearer-before-matrix",
            Duration::from_secs(3600),
        );
        let matrix_status = service
            .set_auth_mode(&clients, &prefs, "alice", GifSearchAuthMode::MatrixOpenId)
            .expect("switch to matrix");
        assert_eq!(
            matrix_status,
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::MatrixOpenId,
                effective_auth: GifSearchAuthMode::MatrixOpenId,
                api_key_configured: false,
                api_key_bound_base_url: None,
                api_key_matches_saved_url: false,
            }
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_AUTH_MODE
            )),
            PreferenceValue::String("matrix_openid".to_owned())
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_MATRIX_AUTH
            )),
            PreferenceValue::Bool(true)
        );
        assert!(!service.credentials.path().exists());
        assert!(!service.has_cached_token("alice", "https://api.klipy.com/v2"));

        // Re-save key, then set_auth_mode(None) atomically deletes the key and sets None.
        service
            .set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://api.klipy.com",
                Zeroizing::new("another-key".to_owned()),
            )
            .expect("re-save key");
        let none_status = service
            .set_auth_mode(&clients, &prefs, "alice", GifSearchAuthMode::None)
            .expect("switch to none");
        assert_eq!(
            none_status,
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::None,
                effective_auth: GifSearchAuthMode::None,
                api_key_configured: false,
                api_key_bound_base_url: None,
                api_key_matches_saved_url: false,
            }
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_AUTH_MODE
            )),
            PreferenceValue::String("none".to_owned())
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_MATRIX_AUTH
            )),
            PreferenceValue::Bool(false)
        );
        assert!(!service.credentials.path().exists());

        // Legacy migration case B: gif_search_auth_mode & gif_search_matrix_auth absent + stored key -> resolves ApiKey.
        let legacy_prefs =
            PreferenceStore::open(&dir.path().join("legacy-prefs.json")).expect("open legacy");
        legacy_prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_URL),
            PreferenceValue::String("https://api.klipy.com".to_owned()),
        );
        service
            .credentials
            .set(
                "alice",
                "https://api.klipy.com/v2".to_owned(),
                test_api_key("legacy-api-only-key"),
            )
            .expect("seed legacy api key");
        assert_eq!(
            service
                .auth_status(&clients, &legacy_prefs, "alice")
                .expect("legacy api only status"),
            GifSearchAuthStatus {
                configured_mode: GifSearchAuthMode::ApiKey,
                effective_auth: GifSearchAuthMode::ApiKey,
                api_key_configured: true,
                api_key_bound_base_url: Some("https://api.klipy.com/v2".to_owned()),
                api_key_matches_saved_url: true,
            }
        );

        // Storage-protection failure on set_auth_mode fails closed WITHOUT flipping preferences.
        let failing_creds_path = dir.path().join("failing-creds.enc");
        std::fs::write(&failing_creds_path, b"TGSGIFK1123456789012stubciphertext")
            .expect("write stub ciphertext");
        let unprotected =
            GifSearchService::new(Arc::new(GifSearchCredentialStore::new(failing_creds_path)));
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_AUTH_MODE),
            PreferenceValue::String("api_key".to_owned()),
        );
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::Bool(false),
        );
        assert_eq!(
            unprotected.set_auth_mode(&clients, &prefs, "alice", GifSearchAuthMode::MatrixOpenId),
            Err(GifSearchError::StorageProtectionUnavailable)
        );
        assert_eq!(
            unprotected.set_auth_mode(&clients, &prefs, "alice", GifSearchAuthMode::None),
            Err(GifSearchError::StorageProtectionUnavailable)
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_AUTH_MODE
            )),
            PreferenceValue::String("api_key".to_owned())
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_MATRIX_AUTH
            )),
            PreferenceValue::Bool(false)
        );

        // Storage-protection failure on set_api_key while in MatrixOpenId preserves MatrixOpenId.
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_AUTH_MODE),
            PreferenceValue::String("matrix_openid".to_owned()),
        );
        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_MATRIX_AUTH),
            PreferenceValue::Bool(true),
        );
        assert_eq!(
            unprotected.set_api_key(
                &clients,
                &prefs,
                "alice",
                "https://api.klipy.com",
                Zeroizing::new("must-not-flip-mode".to_owned()),
            ),
            Err(GifSearchError::StorageProtectionUnavailable)
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_AUTH_MODE
            )),
            PreferenceValue::String("matrix_openid".to_owned())
        );
        assert_eq!(
            prefs.get(&format!(
                "accounts.alice.{}",
                config::keys::GIF_SEARCH_MATRIX_AUTH
            )),
            PreferenceValue::Bool(true)
        );

        // Serialized GifSearchAuthStatus contains exact camelCase contract keys and zero secrets.
        let status_json = serde_json::to_value(&api_status).expect("serialize status");
        let obj = status_json.as_object().expect("status object");
        assert_eq!(obj.len(), 5);
        assert_eq!(
            obj.get("configuredMode"),
            Some(&serde_json::json!("api_key"))
        );
        assert_eq!(
            obj.get("effectiveAuth"),
            Some(&serde_json::json!("api_key"))
        );
        assert_eq!(obj.get("apiKeyConfigured"), Some(&serde_json::json!(true)));
        assert_eq!(
            obj.get("apiKeyBoundBaseUrl"),
            Some(&serde_json::json!("https://api.klipy.com/v2"))
        );
        assert_eq!(
            obj.get("apiKeyMatchesSavedUrl"),
            Some(&serde_json::json!(true))
        );
        let serialized_str = status_json.to_string();
        assert!(!serialized_str.contains("fresh-api-key"));
    }

    #[tokio::test]
    async fn execute_fetch_pipeline_fails_closed_when_api_key_mode_lacks_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let prefs = PreferenceStore::open(&dir.path().join("prefs.json")).expect("open prefs");
        let service = test_service(&dir);

        prefs.set(
            &format!("accounts.alice.{}", config::keys::GIF_SEARCH_AUTH_MODE),
            PreferenceValue::String("api_key".to_owned()),
        );
        let api_v2_base = "https://api.klipy.com/v2";
        let auth_url = build_auth_exchange_url(api_v2_base).expect("auth url");
        let cat_url =
            build_endpoint_url(api_v2_base, &GifSearchEndpointKind::Categories).expect("cat url");

        // No stored key at all -> must fail closed with ApiKeyMissing.
        let err = service
            .execute_fetch_pipeline(
                &prefs,
                Some("alice"),
                "https://api.klipy.com",
                api_v2_base,
                &cat_url,
                &auth_url,
                |id| Ok((id.to_owned(), ())),
                |()| async { panic!("must not mint openid") },
            )
            .await
            .expect_err("missing key in api_key mode must fail closed");
        assert_eq!(err, GifSearchError::ApiKeyMissing);
    }
}
