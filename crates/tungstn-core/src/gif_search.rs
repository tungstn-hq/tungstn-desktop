//! Scoped, SSRF-hardened execution and Matrix OpenID authentication for custom
//! Tenor-compatible GIF search endpoints.
//!
//! Both unauthenticated and Matrix-authenticated `GET /api/v2/categories` and
//! `GET /api/v2/search` requests — as well as Matrix OpenID token exchanges
//! (`POST /api/v2/auth/openid`) — execute entirely inside Rust using the
//! SSRF-hardened public HTTPS client, so neither raw Matrix OpenID tokens nor
//! exchanged Bearer tokens are ever exposed to the renderer process and the
//! renderer never issues direct network `fetch()` requests.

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
use tungstn_ipc_types::{AuthenticatedGifSearchResponse, GifSearchEndpointKind, PreferenceValue};
use url::{Host, Url};
use zeroize::Zeroize as _;

use crate::client::{ClientManager, MatrixOpenIdToken};
use crate::config::{self, PreferenceStore};
use crate::error::CoreError;
use crate::net::ssrf::{public_client_builder, read_limited, validate_public_url};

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

/// Typed, privacy-safe failure classification for authenticated GIF search requests.
///
/// Error messages and diagnostic codes intentionally exclude OpenID tokens, Bearer
/// tokens, search queries, pagination cursors, and custom endpoint URLs.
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

fn build_auth_exchange_url(canonical_base: &str) -> std::result::Result<Url, GifSearchError> {
    let url = Url::parse(&format!("{canonical_base}/api/v2/auth/openid"))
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
    match endpoint {
        GifSearchEndpointKind::Categories => {
            let mut url = Url::parse(&format!("{canonical_base}/api/v2/categories"))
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

            let mut url = Url::parse(&format!("{canonical_base}/api/v2/search"))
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
    if key == config::keys::GIF_SEARCH_MATRIX_AUTH || key == config::keys::GIF_SEARCH_URL {
        return Some(None);
    }
    let rest = key.strip_prefix("accounts.")?;
    let auth_suffix = format!(".{}", config::keys::GIF_SEARCH_MATRIX_AUTH);
    let url_suffix = format!(".{}", config::keys::GIF_SEARCH_URL);
    let client_id = rest
        .strip_suffix(auth_suffix.as_str())
        .or_else(|| rest.strip_suffix(url_suffix.as_str()))?;
    (!client_id.is_empty()).then_some(Some(client_id))
}

fn verify_saved_gif_search_config(
    preferences: &PreferenceStore,
    client_id: &str,
    expected_canonical: &str,
) -> std::result::Result<(), GifSearchError> {
    if !is_gif_search_matrix_auth_enabled(preferences, client_id) {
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

/// Application-scoped service holding the bounded in-memory Bearer token cache and
/// single-flight exchange state for Matrix-authenticated GIF search.
#[derive(Default)]
pub struct GifSearchService {
    state: Arc<Mutex<CacheState>>,
}

impl GifSearchService {
    pub fn new() -> Self {
        Self::default()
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

    /// Execute an unauthenticated public GIF search or featured-categories request.
    ///
    /// Enforces strict public `https://` canonicalization, verifies `expected_base_url` against
    /// the saved GIF search preference so a compromised renderer cannot use the command as an
    /// arbitrary HTTPS proxy, and executes the request through the SSRF-hardened public client
    /// without minting OpenID tokens or sending `Authorization` headers.
    pub async fn fetch_public(
        &self,
        preferences: &PreferenceStore,
        client_id: Option<&str>,
        expected_base_url: &str,
        endpoint: &GifSearchEndpointKind,
    ) -> std::result::Result<AuthenticatedGifSearchResponse, GifSearchError> {
        let expected_canonical = parse_canonical_https_gif_search_base_url(expected_base_url)?;
        let saved_raw = match client_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => read_saved_gif_search_url(preferences, id),
            None => preferences.get_string(config::keys::GIF_SEARCH_URL),
        }
        .ok_or(GifSearchError::InvalidBaseUrl)?;
        let saved_canonical = parse_canonical_https_gif_search_base_url(&saved_raw)?;
        if saved_canonical != expected_canonical {
            return Err(GifSearchError::UrlMismatch);
        }

        let endpoint_url = build_endpoint_url(&saved_canonical, endpoint)?;
        validate_public_url(&endpoint_url, "https").map_err(|_| GifSearchError::BlockedHost)?;
        let response = self.send_get(&endpoint_url, None).await?;
        Ok(response.into_wire_response())
    }

    /// Execute an authenticated GIF search or featured-categories request for `client_id`.
    ///
    /// Verifies that the client session exists, `accounts.{client_id}.media.gif_search_matrix_auth`
    /// is explicitly boolean `true`, and `expected_base_url` matches the saved canonical public
    /// HTTPS `media.gif_search_url` before minting or exchanging any Matrix OpenID token.
    pub async fn fetch_authenticated(
        &self,
        clients: &ClientManager,
        preferences: &PreferenceStore,
        client_id: &str,
        expected_base_url: &str,
        endpoint: &GifSearchEndpointKind,
    ) -> std::result::Result<AuthenticatedGifSearchResponse, GifSearchError> {
        let client = clients
            .resolve_authenticated_client(Some(client_id))
            .map_err(|_| GifSearchError::ClientNotFound)?;
        let resolved_client_id = client.client_id().to_owned();

        if !is_gif_search_matrix_auth_enabled(preferences, &resolved_client_id) {
            return Err(GifSearchError::Disabled);
        }
        let saved_raw = read_saved_gif_search_url(preferences, &resolved_client_id)
            .ok_or(GifSearchError::InvalidBaseUrl)?;
        let saved_canonical = parse_canonical_https_gif_search_base_url(&saved_raw)?;
        let expected_canonical = parse_canonical_https_gif_search_base_url(expected_base_url)?;
        if saved_canonical != expected_canonical {
            return Err(GifSearchError::UrlMismatch);
        }

        let auth_url = build_auth_exchange_url(&saved_canonical)?;
        let endpoint_url = build_endpoint_url(&saved_canonical, endpoint)?;
        validate_public_url(&auth_url, "https").map_err(|_| GifSearchError::BlockedHost)?;
        validate_public_url(&endpoint_url, "https").map_err(|_| GifSearchError::BlockedHost)?;

        self.execute_authenticated_request(
            &resolved_client_id,
            &saved_canonical,
            &auth_url,
            &endpoint_url,
            || {
                verify_saved_gif_search_config(preferences, &resolved_client_id, &saved_canonical)
                    .is_ok()
            },
            || {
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
            return Ok(first.into_wire_response());
        }

        let generation_current =
            self.state
                .lock()
                .is_generation_current(client_id, start_global_gen, start_client_gen);
        if !generation_current || !config_still_valid() {
            return Ok(first.into_wire_response());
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
        Ok(retry.into_wire_response())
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
        self.send_get(endpoint_url, Some(auth_header)).await
    }

    async fn send_get(
        &self,
        endpoint_url: &Url,
        auth_header: Option<HeaderValue>,
    ) -> std::result::Result<SearchHttpResponse, GifSearchError> {
        let http_client = build_gif_search_http_client()?;
        let mut request = http_client
            .get(endpoint_url.clone())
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
    fn into_wire_response(self) -> AuthenticatedGifSearchResponse {
        AuthenticatedGifSearchResponse::Response {
            status: self.status,
            body: self.body,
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

    #[test]
    fn preference_scoping_and_invalidation_handle_dotted_client_ids() {
        let dir = tempfile::tempdir().expect("tempdir");
        let prefs = PreferenceStore::open(&dir.path().join("prefs.json")).expect("open prefs");
        let service = Arc::new(GifSearchService::new());
        prefs.attach_gif_search(&service);

        let alice = "alice@matrix.example.org";
        let bob = "bob@matrix.example.org";

        // Unscoped auth=true must NEVER enable auth for an account (fail closed).
        prefs.set(
            config::keys::GIF_SEARCH_MATRIX_AUTH,
            PreferenceValue::Bool(true),
        );
        assert!(!is_gif_search_matrix_auth_enabled(&prefs, alice));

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
        let service = GifSearchService::new();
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

        let service = Arc::new(GifSearchService::new());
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
                body: Some(_)
            }
        ));
        assert!(matches!(
            r2,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(_)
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
        let service = Arc::new(GifSearchService::new());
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
        let service = GifSearchService::new();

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
        let service = GifSearchService::new();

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
        let service = Arc::new(GifSearchService::new());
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

        // Unknown client fails closed before touching preferences or network.
        assert_eq!(
            app.gif_search()
                .fetch_authenticated(
                    app.clients().as_ref(),
                    app.preferences().as_ref(),
                    "missing-client",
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
        let service = GifSearchService::new();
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
            AuthenticatedGifSearchResponse::Response { status: 200, .. }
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
        let service = GifSearchService::new();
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
            }
        );
        assert_eq!(mint_calls.load(Ordering::SeqCst), 0);
        server.await.expect("server finished");
    }

    #[tokio::test]
    async fn fetch_public_enforces_public_https_and_saved_preference_match() {
        let dir = tempfile::tempdir().expect("tempdir");
        let prefs = PreferenceStore::open(&dir.path().join("prefs.json")).expect("open prefs");
        let service = GifSearchService::new();

        // Rejects insecure, IP-literal, loopback, and private URLs before consulting preferences.
        for bad in [
            "http://tenor.example/gif",
            "https://127.0.0.1/gif",
            "https://192.168.1.5/gif",
            "https://localhost/gif",
            "https://intranet/gif",
        ] {
            let err = service
                .fetch_public(
                    &prefs,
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

        // Rejects when no saved preference exists.
        assert_eq!(
            service
                .fetch_public(
                    &prefs,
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
                .fetch_public(
                    &prefs,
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
                .fetch_public(
                    &prefs,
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
                .fetch_public(
                    &prefs,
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
        let service = GifSearchService::new();

        let ok = service
            .send_get(&search_url, None)
            .await
            .expect("200 ok")
            .into_wire_response();
        assert_eq!(
            ok,
            AuthenticatedGifSearchResponse::Response {
                status: 200,
                body: Some(r#"{"results":[{"id":"1"}],"next":"2"}"#.to_owned()),
            }
        );

        let unauthorized = service
            .send_get(&search_url, None)
            .await
            .expect("401 mapped")
            .into_wire_response();
        assert_eq!(
            unauthorized,
            AuthenticatedGifSearchResponse::Response {
                status: 401,
                body: None,
            }
        );

        assert_eq!(
            service.send_get(&search_url, None).await.err(),
            Some(GifSearchError::RedirectBlocked)
        );
        assert_eq!(
            service.send_get(&search_url, None).await.err(),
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
    }
}
