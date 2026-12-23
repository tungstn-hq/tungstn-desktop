//! Hardened oEmbed previews from a strict allowlist of public providers.

mod animated_image;

pub use animated_image::{
    MAX_REMOTE_ANIMATED_IMAGE_BYTES, RemoteAnimatedImageError, fetch_remote_animated_image,
};

use std::{
    borrow::Cow,
    cell::{Cell, RefCell},
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use html5ever::{
    tendril::StrTendril,
    tokenizer::{
        BufferQueue, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts, states,
    },
};
use serde::Deserialize;
use tokio::sync::Semaphore;
pub use tungstn_ipc_types::UrlPreview;
use unicode_segmentation::UnicodeSegmentation as _;
use url::Url;

use crate::{
    error::{CoreError, Result},
    net::ssrf::{public_client_builder, read_limited, validate_public_url},
};

const MAX_URL_BYTES: usize = 2048;
const MAX_METADATA_BYTES: usize = 128 * 1024;
const MAX_THUMBNAIL_BYTES: usize = 512 * 1024;
const MAX_EMBED_HTML_BYTES: usize = 32 * 1024;
const MAX_HTML_TOKENS: usize = 4096;
const MAX_EXTRACTED_TEXT_BYTES: usize = 4096;
const MAX_TIMESTAMP_TOKEN_LEN: usize = 32;
const MAX_YOUTUBE_START_SECONDS: u64 = 9_999_999;
const MAX_TITLE_GRAPHEMES: usize = 300;
const MAX_DESCRIPTION_GRAPHEMES: usize = 600;
const MAX_AUTHOR_GRAPHEMES: usize = 150;
const MAX_TITLE_BYTES: usize = 1200;
const MAX_DESCRIPTION_BYTES: usize = 2400;
const MAX_AUTHOR_BYTES: usize = 600;
const MAX_COMBINING_MARKS_PER_GRAPHEME: usize = 8;
const MAX_BYTES_PER_GRAPHEME: usize = 32;
const PREVIEW_TOTAL_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CONCURRENT_PREVIEWS: usize = 4;

const SOUNDCLOUD_UTILITY_ROUTES: &[&str] = &[
    "discover",
    "stream",
    "library",
    "you",
    "upload",
    "settings",
    "signin",
    "login",
    "logout",
    "signup",
    "search",
    "charts",
    "pages",
    "terms-of-use",
    "mobile",
    "notifications",
    "messages",
    "pro",
    "go",
    "stations",
    "people",
];

static PREVIEW_CONCURRENCY: Semaphore = Semaphore::const_new(MAX_CONCURRENT_PREVIEWS);

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
enum PreviewFetchError {
    #[error("URL preview timed out")]
    Timeout,
    #[error("URL preview connection failed")]
    Connect,
    #[error("URL preview response exceeded size limit")]
    SizeLimit,
    #[error("URL preview returned invalid JSON")]
    InvalidJson,
    #[error("URL preview target URL is invalid")]
    InvalidUrl,
    #[error("URL preview concurrency limit reached")]
    Busy,
    #[error("URL preview network error")]
    Network,
}

impl PreviewFetchError {
    const fn category(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Connect => "connect",
            Self::SizeLimit => "size_limit",
            Self::InvalidJson => "invalid_json",
            Self::InvalidUrl => "invalid_url",
            Self::Busy => "busy",
            Self::Network => "network",
        }
    }
}

impl From<PreviewFetchError> for CoreError {
    fn from(error: PreviewFetchError) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

/// Maps preview fetch failures to a static log-safe category without leaking URLs or tokens.
pub fn preview_error_category(error: &CoreError) -> &'static str {
    match error {
        CoreError::Other(inner) => {
            if let Some(preview_error) = inner.downcast_ref::<PreviewFetchError>() {
                return preview_error.category();
            }
            if inner.downcast_ref::<url::ParseError>().is_some() {
                return "invalid_url";
            }
            if inner.downcast_ref::<serde_json::Error>().is_some() {
                return "invalid_json";
            }
            "network"
        }
        CoreError::InvalidInput(_) => "invalid_url",
        CoreError::Io(io_err) => match io_err.kind() {
            std::io::ErrorKind::TimedOut => "timeout",
            std::io::ErrorKind::ConnectionRefused
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::NotConnected => "connect",
            _ => "network",
        },
        CoreError::Network(message) => {
            let lower = message.to_ascii_lowercase();
            if lower.contains("size limit") {
                "size_limit"
            } else if lower.contains("timed out") || lower.contains("timeout") {
                "timeout"
            } else if lower.contains("connect") {
                "connect"
            } else {
                "network"
            }
        }
        _ => "network",
    }
}

fn classify_reqwest_error(error: &reqwest::Error) -> PreviewFetchError {
    if error.is_timeout() {
        PreviewFetchError::Timeout
    } else if error.is_connect() {
        PreviewFetchError::Connect
    } else {
        PreviewFetchError::Network
    }
}

fn classify_read_limited_error(error: CoreError) -> PreviewFetchError {
    match error {
        CoreError::Network(message) if message.contains("size limit") => {
            PreviewFetchError::SizeLimit
        }
        CoreError::Network(message)
            if message.to_ascii_lowercase().contains("timed out")
                || message.to_ascii_lowercase().contains("timeout") =>
        {
            PreviewFetchError::Timeout
        }
        _ => PreviewFetchError::Network,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Provider {
    YouTube,
    Vimeo,
    Spotify,
    SoundCloud,
    X,
    TikTok,
}

impl Provider {
    const fn display_name(self) -> &'static str {
        match self {
            Self::YouTube => "YouTube",
            Self::Vimeo => "Vimeo",
            Self::Spotify => "Spotify",
            Self::SoundCloud => "SoundCloud",
            Self::X => "X",
            Self::TikTok => "TikTok",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum EmbedParams {
    YouTube {
        video_id: String,
        start_seconds: Option<u64>,
    },
    Vimeo {
        video_id: String,
        hash: Option<String>,
    },
    Spotify {
        kind: &'static str,
        id: String,
    },
    SoundCloud {
        secret_token: Option<String>,
    },
    None,
}

#[derive(Debug, Clone)]
struct ResolvedTarget {
    provider: Provider,
    canonical_url: Url,
    endpoint_url: Url,
    embed_params: EmbedParams,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum VimeoVideoId {
    Number(u64),
    String(String),
}

impl VimeoVideoId {
    fn matches(&self, expected: &str) -> bool {
        match self {
            Self::Number(value) => value.to_string() == expected,
            Self::String(value) => value == expected,
        }
    }
}

#[derive(Deserialize)]
struct OEmbedResponse {
    title: Option<String>,
    description: Option<String>,
    author_name: Option<String>,
    thumbnail_url: Option<String>,
    html: Option<String>,
    video_id: Option<VimeoVideoId>,
}

fn preview_http_client_builder() -> reqwest::ClientBuilder {
    public_client_builder().pool_max_idle_per_host(0)
}

/// Builds a fresh, unpooled HTTP client per preview fetch so neither idle TCP
/// sockets nor rustls in-memory TLS session tickets can be reused across
/// accounts or across logout/re-login boundaries.
fn build_preview_http_client() -> Result<reqwest::Client> {
    preview_http_client_builder()
        .build()
        .map_err(|_| CoreError::from(PreviewFetchError::Network))
}

fn parse_clean_https_url(raw: &str) -> Result<Url> {
    if raw.is_empty()
        || raw.len() > MAX_URL_BYTES
        || raw.bytes().any(|b| b <= 0x20 || b == 0x7f || b == b'\\')
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(PreviewFetchError::InvalidUrl.into());
    }

    let Some(scheme_prefix) = raw.get(..8) else {
        return Err(PreviewFetchError::InvalidUrl.into());
    };
    if !scheme_prefix.eq_ignore_ascii_case("https://") {
        return Err(PreviewFetchError::InvalidUrl.into());
    }

    let after_scheme = &raw[8..];
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains(':')
        || authority.starts_with('.')
        || authority.ends_with('.')
        || authority.contains("..")
    {
        return Err(PreviewFetchError::InvalidUrl.into());
    }

    let url = Url::parse(raw).map_err(|_| CoreError::from(PreviewFetchError::InvalidUrl))?;
    validate_public_url(&url, "https")
        .map_err(|_| CoreError::from(PreviewFetchError::InvalidUrl))?;

    if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err(PreviewFetchError::InvalidUrl.into());
    }

    let Some(domain) = url.domain() else {
        return Err(PreviewFetchError::InvalidUrl.into());
    };
    if domain.is_empty()
        || domain.starts_with('.')
        || domain.ends_with('.')
        || domain.contains("..")
    {
        return Err(PreviewFetchError::InvalidUrl.into());
    }

    Ok(url)
}

fn clean_path_segments(url: &Url) -> Option<Vec<&str>> {
    let trimmed = url.path().strip_prefix('/')?;
    let trimmed = trimmed.strip_suffix('/').unwrap_or(trimmed);
    if trimmed.is_empty() {
        return Some(Vec::new());
    }
    let segments: Vec<&str> = trimmed.split('/').collect();
    if segments.iter().any(|segment| segment.is_empty()) {
        return None;
    }
    Some(segments)
}

fn is_valid_youtube_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_valid_vimeo_id(id: &str) -> bool {
    (1..=16).contains(&id.len()) && !id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit())
}

fn is_valid_vimeo_hash(hash: &str) -> bool {
    (1..=32).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_valid_status_id(id: &str) -> bool {
    (1..=24).contains(&id.len()) && !id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit())
}

fn is_valid_safe_slug(segment: &str, max_len: usize) -> bool {
    (1..=max_len).contains(&segment.len())
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_x_username(user: &str) -> bool {
    (1..=64).contains(&user.len()) && user.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn is_spotify_intl_segment(segment: &str) -> bool {
    let Some(locale) = segment.strip_prefix("intl-") else {
        return false;
    };
    let bytes = locale.as_bytes();
    if bytes.len() == 2 {
        return bytes.iter().all(u8::is_ascii_lowercase);
    }
    bytes.len() == 5
        && bytes[2] == b'-'
        && bytes[..2].iter().all(u8::is_ascii_lowercase)
        && bytes[3..].iter().all(u8::is_ascii_lowercase)
}

fn is_valid_soundcloud_secret_token(token: &str) -> bool {
    let Some(rest) = token.strip_prefix("s-") else {
        return false;
    };
    (1..=64).contains(&rest.len())
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn normalize_youtube_seconds(seconds: u64) -> Option<u64> {
    (1..=MAX_YOUTUBE_START_SECONDS)
        .contains(&seconds)
        .then_some(seconds)
}

fn parse_youtube_clock_timestamp(trimmed: &str) -> Option<u64> {
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() != 2 && parts.len() != 3 {
        return None;
    }
    if parts
        .iter()
        .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let total = match parts.as_slice() {
        [minutes, seconds] => {
            let m = minutes.parse::<u64>().ok()?;
            let s = seconds.parse::<u64>().ok()?;
            if s >= 60 {
                return None;
            }
            m.checked_mul(60)?.checked_add(s)?
        }
        [hours, minutes, seconds] => {
            let h = hours.parse::<u64>().ok()?;
            let m = minutes.parse::<u64>().ok()?;
            let s = seconds.parse::<u64>().ok()?;
            if m >= 60 || s >= 60 {
                return None;
            }
            h.checked_mul(3600)?
                .checked_add(m.checked_mul(60)?)?
                .checked_add(s)?
        }
        _ => return None,
    };
    normalize_youtube_seconds(total)
}

fn parse_youtube_duration_timestamp(trimmed: &str) -> Option<u64> {
    let bytes = trimmed.as_bytes();
    let mut index = 0;
    let mut stage = 0_u8; // 0 = expect h/m/s, 1 = after h, 2 = after m, 3 = after s
    let mut total = 0_u64;
    let mut matched_any = false;

    while index < bytes.len() {
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        let value = trimmed[start..index].parse::<u64>().ok()?;
        matched_any = true;

        if index == bytes.len() {
            if stage >= 3 {
                return None;
            }
            total = total.checked_add(value)?;
            break;
        }

        let unit = bytes[index];
        index += 1;
        match unit {
            b'h' if stage < 1 => {
                total = total.checked_add(value.checked_mul(3600)?)?;
                stage = 1;
            }
            b'm' if stage < 2 => {
                total = total.checked_add(value.checked_mul(60)?)?;
                stage = 2;
            }
            b's' if stage < 3 => {
                total = total.checked_add(value)?;
                stage = 3;
            }
            _ => return None,
        }
    }

    matched_any
        .then_some(total)
        .and_then(normalize_youtube_seconds)
}

fn parse_youtube_timestamp_seconds(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TIMESTAMP_TOKEN_LEN {
        return None;
    }
    let lowered = trimmed.to_ascii_lowercase();
    if lowered.bytes().all(|b| b.is_ascii_digit()) {
        return lowered
            .parse::<u64>()
            .ok()
            .and_then(normalize_youtube_seconds);
    }
    if lowered.contains(':') {
        return parse_youtube_clock_timestamp(&lowered);
    }
    parse_youtube_duration_timestamp(&lowered)
}

fn extract_youtube_start_seconds(target: &Url) -> Option<u64> {
    for key in ["start", "t"] {
        if let Some((_, value)) = target.query_pairs().find(|(k, _)| k == key)
            && let Some(seconds) = parse_youtube_timestamp_seconds(&value)
        {
            return Some(seconds);
        }
    }
    let fragment = target.fragment()?;
    if fragment.is_empty() {
        return None;
    }
    for key in ["start", "t"] {
        if let Some((_, value)) =
            url::form_urlencoded::parse(fragment.as_bytes()).find(|(k, _)| k == key)
            && let Some(seconds) = parse_youtube_timestamp_seconds(&value)
        {
            return Some(seconds);
        }
    }
    parse_youtube_timestamp_seconds(fragment)
}

fn build_oembed_endpoint(base: &str, canonical: &Url, extra_pairs: &[(&str, &str)]) -> Option<Url> {
    let mut endpoint = Url::parse(base).ok()?;
    {
        let mut query = endpoint.query_pairs_mut();
        query
            .append_pair("url", canonical.as_str())
            .append_pair("format", "json");
        for (key, value) in extra_pairs {
            query.append_pair(key, value);
        }
    }
    Some(endpoint)
}

fn resolve_youtube(domain: &str, target: &Url, segments: &[&str]) -> Option<ResolvedTarget> {
    let video_id = match domain {
        "youtu.be" => match segments {
            [id] if is_valid_youtube_id(id) => (*id).to_owned(),
            _ => return None,
        },
        "youtube.com" | "www.youtube.com" | "m.youtube.com" | "music.youtube.com" => match segments
        {
            ["watch"] => {
                let mut values = target
                    .query_pairs()
                    .filter_map(|(k, v)| (k == "v").then_some(v));
                let first = values.next()?;
                if values.next().is_some() || !is_valid_youtube_id(&first) {
                    return None;
                }
                first.into_owned()
            }
            ["shorts" | "embed" | "live", id] if is_valid_youtube_id(id) => (*id).to_owned(),
            _ => return None,
        },
        "youtube-nocookie.com" | "www.youtube-nocookie.com" => match segments {
            ["embed", id] if is_valid_youtube_id(id) => (*id).to_owned(),
            _ => return None,
        },
        _ => return None,
    };

    let start_seconds = extract_youtube_start_seconds(target);
    let canonical_url = Url::parse(&format!("https://www.youtube.com/watch?v={video_id}")).ok()?;
    let endpoint_url =
        build_oembed_endpoint("https://www.youtube.com/oembed", &canonical_url, &[])?;

    Some(ResolvedTarget {
        provider: Provider::YouTube,
        canonical_url,
        endpoint_url,
        embed_params: EmbedParams::YouTube {
            video_id,
            start_seconds,
        },
    })
}

fn resolve_vimeo(domain: &str, target: &Url, segments: &[&str]) -> Option<ResolvedTarget> {
    let mut query_hashes = target
        .query_pairs()
        .filter_map(|(k, v)| (k == "h").then_some(v));
    let query_hash = match (query_hashes.next(), query_hashes.next()) {
        (Some(_), Some(_)) => return None,
        (Some(value), None) => {
            if !is_valid_vimeo_hash(&value) {
                return None;
            }
            Some(value.into_owned())
        }
        (None, _) => None,
    };

    let (video_id, path_hash): (&str, Option<&str>) = match domain {
        "vimeo.com" | "www.vimeo.com" => match segments {
            [id] if is_valid_vimeo_id(id) => (id, None),
            [id, hash] if is_valid_vimeo_id(id) && is_valid_vimeo_hash(hash) => (id, Some(hash)),
            ["channels", slug, id] if is_valid_safe_slug(slug, 128) && is_valid_vimeo_id(id) => {
                (id, None)
            }
            ["groups", slug, "videos", id]
                if is_valid_safe_slug(slug, 128) && is_valid_vimeo_id(id) =>
            {
                (id, None)
            }
            ["album", album_id, "video", id]
                if is_valid_vimeo_id(album_id) && is_valid_vimeo_id(id) =>
            {
                (id, None)
            }
            _ => return None,
        },
        "player.vimeo.com" => match segments {
            ["video", id] if is_valid_vimeo_id(id) => (id, None),
            _ => return None,
        },
        _ => return None,
    };

    let hash = match (path_hash, query_hash) {
        (Some(ph), Some(qh)) => {
            if !ph.eq_ignore_ascii_case(&qh) {
                return None;
            }
            Some(ph.to_owned())
        }
        (Some(ph), None) => Some(ph.to_owned()),
        (None, Some(qh)) => Some(qh),
        (None, None) => None,
    };

    let canonical_raw = match hash.as_deref() {
        Some(h) => format!("https://vimeo.com/{video_id}/{h}"),
        None => format!("https://vimeo.com/{video_id}"),
    };
    let canonical_url = Url::parse(&canonical_raw).ok()?;
    let endpoint_url =
        build_oembed_endpoint("https://vimeo.com/api/oembed.json", &canonical_url, &[])?;

    Some(ResolvedTarget {
        provider: Provider::Vimeo,
        canonical_url,
        endpoint_url,
        embed_params: EmbedParams::Vimeo {
            video_id: video_id.to_owned(),
            hash,
        },
    })
}

fn resolve_spotify(domain: &str, segments: &[&str]) -> Option<ResolvedTarget> {
    if domain != "open.spotify.com" {
        return None;
    }
    let (kind, id) = match segments {
        [intl, kind, id] if is_spotify_intl_segment(intl) => (*kind, *id),
        [kind, id] => (*kind, *id),
        _ => return None,
    };
    let canonical_kind = match kind {
        "track" => "track",
        "album" => "album",
        "playlist" => "playlist",
        "episode" => "episode",
        "show" => "show",
        "artist" => "artist",
        _ => return None,
    };
    if !(1..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }

    let canonical_url =
        Url::parse(&format!("https://open.spotify.com/{canonical_kind}/{id}")).ok()?;
    let endpoint_url =
        build_oembed_endpoint("https://open.spotify.com/oembed", &canonical_url, &[])?;

    Some(ResolvedTarget {
        provider: Provider::Spotify,
        canonical_url,
        endpoint_url,
        embed_params: EmbedParams::Spotify {
            kind: canonical_kind,
            id: id.to_owned(),
        },
    })
}

fn resolve_soundcloud(domain: &str, target: &Url, segments: &[&str]) -> Option<ResolvedTarget> {
    if !matches!(
        domain,
        "soundcloud.com" | "www.soundcloud.com" | "m.soundcloud.com"
    ) {
        return None;
    }
    if segments.len() != 2 && segments.len() != 3 {
        return None;
    }
    if !segments
        .iter()
        .all(|segment| is_valid_safe_slug(segment, 200))
    {
        return None;
    }
    let first_lower = segments[0].to_ascii_lowercase();
    if SOUNDCLOUD_UTILITY_ROUTES.contains(&first_lower.as_str()) {
        return None;
    }

    let mut query_secret_tokens = target
        .query_pairs()
        .filter_map(|(k, v)| (k == "secret_token").then_some(v));
    let query_secret_token = match (query_secret_tokens.next(), query_secret_tokens.next()) {
        (Some(_), Some(_)) => return None,
        (Some(token), None) => {
            if !is_valid_soundcloud_secret_token(&token) {
                return None;
            }
            Some(token.into_owned())
        }
        (None, _) => None,
    };

    let path_secret_token = if !segments[1].eq_ignore_ascii_case("sets") {
        segments
            .get(2)
            .copied()
            .filter(|segment| is_valid_soundcloud_secret_token(segment))
            .map(str::to_owned)
    } else {
        None
    };

    let secret_token = match (path_secret_token.as_deref(), query_secret_token.as_deref()) {
        (Some(path_tok), Some(query_tok)) => {
            if path_tok != query_tok {
                return None;
            }
            Some(path_tok.to_owned())
        }
        (Some(path_tok), None) => Some(path_tok.to_owned()),
        (None, Some(query_tok)) => Some(query_tok.to_owned()),
        (None, None) => None,
    };

    let mut canonical_url =
        Url::parse(&format!("https://soundcloud.com/{}", segments.join("/"))).ok()?;
    if path_secret_token.is_none()
        && let Some(token) = query_secret_token.as_deref()
    {
        canonical_url
            .query_pairs_mut()
            .append_pair("secret_token", token);
    }
    let endpoint_url = build_oembed_endpoint("https://soundcloud.com/oembed", &canonical_url, &[])?;

    Some(ResolvedTarget {
        provider: Provider::SoundCloud,
        canonical_url,
        endpoint_url,
        embed_params: EmbedParams::SoundCloud { secret_token },
    })
}

fn resolve_x(domain: &str, segments: &[&str]) -> Option<ResolvedTarget> {
    if !matches!(
        domain,
        "twitter.com"
            | "www.twitter.com"
            | "mobile.twitter.com"
            | "x.com"
            | "www.x.com"
            | "mobile.x.com"
    ) {
        return None;
    }
    let canonical_raw = match segments {
        ["i", "web", "status", id] | ["i", "status", id] if is_valid_status_id(id) => {
            format!("https://x.com/i/status/{id}")
        }
        [user, "status", id] if is_valid_x_username(user) && is_valid_status_id(id) => {
            format!("https://x.com/{user}/status/{id}")
        }
        _ => return None,
    };

    let canonical_url = Url::parse(&canonical_raw).ok()?;
    let endpoint_url = build_oembed_endpoint(
        "https://publish.x.com/oembed",
        &canonical_url,
        &[("omit_script", "true"), ("dnt", "true")],
    )?;

    Some(ResolvedTarget {
        provider: Provider::X,
        canonical_url,
        endpoint_url,
        embed_params: EmbedParams::None,
    })
}

fn resolve_tiktok(domain: &str, segments: &[&str]) -> Option<ResolvedTarget> {
    if !matches!(domain, "tiktok.com" | "www.tiktok.com") {
        return None;
    }
    let [handle, "video", id] = segments else {
        return None;
    };
    let user = handle.strip_prefix('@')?;
    if !is_valid_safe_slug(user, 64) || !is_valid_status_id(id) {
        return None;
    }

    let canonical_url = Url::parse(&format!("https://www.tiktok.com/@{user}/video/{id}")).ok()?;
    let endpoint_url = build_oembed_endpoint("https://www.tiktok.com/oembed", &canonical_url, &[])?;

    Some(ResolvedTarget {
        provider: Provider::TikTok,
        canonical_url,
        endpoint_url,
        embed_params: EmbedParams::None,
    })
}

fn resolve_target(target: &Url) -> Option<ResolvedTarget> {
    let domain = target.domain()?;
    let segments = clean_path_segments(target)?;

    resolve_youtube(domain, target, &segments)
        .or_else(|| resolve_vimeo(domain, target, &segments))
        .or_else(|| resolve_spotify(domain, &segments))
        .or_else(|| resolve_soundcloud(domain, target, &segments))
        .or_else(|| resolve_x(domain, &segments))
        .or_else(|| resolve_tiktok(domain, &segments))
}

fn is_valid_dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn is_valid_strict_subdomain(host: &str, suffix: &str) -> bool {
    let Some(prefix) = host.strip_suffix(suffix) else {
        return false;
    };
    !prefix.is_empty() && prefix.split('.').all(is_valid_dns_label)
}

fn is_valid_tiktok_cdn_host(host: &str) -> bool {
    const SUFFIXES: &[&str] = &[
        ".tiktokcdn.com",
        ".tiktokcdn-us.com",
        ".tiktokcdn-eu.com",
        ".muscdn.com",
        ".ibyteimg.com",
    ];
    let Some(label) = SUFFIXES.iter().find_map(|suffix| host.strip_suffix(suffix)) else {
        return false;
    };
    if label.contains('.') || label.len() > 63 {
        return false;
    }
    let Some(after_p) = label.strip_prefix('p') else {
        return false;
    };
    let digit_count = after_p.bytes().take_while(u8::is_ascii_digit).count();
    if !(1..=3).contains(&digit_count) {
        return false;
    }
    let rest = &after_p[digit_count..];
    if rest.is_empty() {
        return true;
    }
    let Some(tail) = rest.strip_prefix('-') else {
        return false;
    };
    !tail.is_empty()
        && !tail.ends_with('-')
        && tail
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_allowed_thumbnail_host(provider: Provider, url: &Url) -> bool {
    let Some(host) = url.domain() else {
        return false;
    };
    match provider {
        Provider::YouTube => matches!(
            host,
            "i.ytimg.com"
                | "i1.ytimg.com"
                | "i2.ytimg.com"
                | "i3.ytimg.com"
                | "i4.ytimg.com"
                | "i9.ytimg.com"
                | "img.youtube.com"
        ),
        Provider::Vimeo => host == "i.vimeocdn.com",
        Provider::Spotify => {
            is_valid_strict_subdomain(host, ".scdn.co")
                || is_valid_strict_subdomain(host, ".spotifycdn.com")
        }
        Provider::SoundCloud => matches!(
            host,
            "i1.sndcdn.com" | "i2.sndcdn.com" | "i3.sndcdn.com" | "i4.sndcdn.com" | "a1.sndcdn.com"
        ),
        Provider::X => matches!(host, "pbs.twimg.com" | "abs.twimg.com"),
        Provider::TikTok => is_valid_tiktok_cdn_host(host),
    }
}

fn forbidden_iframe_container(name: &str) -> Option<&'static str> {
    match name {
        "noscript" => Some("noscript"),
        "template" => Some("template"),
        "svg" => Some("svg"),
        "math" => Some("math"),
        "textarea" => Some("textarea"),
        "style" => Some("style"),
        "xmp" => Some("xmp"),
        "noembed" => Some("noembed"),
        "noframes" => Some("noframes"),
        "plaintext" => Some("plaintext"),
        _ => None,
    }
}

fn raw_mode_for_container(container: &'static str) -> TokenSinkResult<()> {
    match container {
        "script" => TokenSinkResult::RawData(states::RawKind::ScriptData),
        "style" | "xmp" | "noembed" | "noframes" => {
            TokenSinkResult::RawData(states::RawKind::Rawtext)
        }
        "textarea" => TokenSinkResult::RawData(states::RawKind::Rcdata),
        "plaintext" => TokenSinkResult::Plaintext,
        _ => TokenSinkResult::Continue,
    }
}

struct IframeVerifySink {
    token_count: Cell<usize>,
    forbidden_stack: RefCell<Vec<&'static str>>,
    iframe_count: Cell<usize>,
    pending_duplicate_attr: Cell<bool>,
    rejected: Cell<bool>,
    iframe_src: RefCell<Option<String>>,
}

impl IframeVerifySink {
    fn new() -> Self {
        Self {
            token_count: Cell::new(0),
            forbidden_stack: RefCell::new(Vec::new()),
            iframe_count: Cell::new(0),
            pending_duplicate_attr: Cell::new(false),
            rejected: Cell::new(false),
            iframe_src: RefCell::new(None),
        }
    }

    fn reject(&self) -> TokenSinkResult<()> {
        self.rejected.set(true);
        TokenSinkResult::Script(())
    }

    fn handle_iframe_start(
        &self,
        attrs: &[html5ever::Attribute],
        had_duplicate_attr: bool,
    ) -> TokenSinkResult<()> {
        if !self.forbidden_stack.borrow().is_empty() || had_duplicate_attr {
            return self.reject();
        }
        let count = self.iframe_count.get().saturating_add(1);
        self.iframe_count.set(count);
        if count > 1 {
            return self.reject();
        }
        let mut src_value: Option<String> = None;
        for attr in attrs {
            if attr.name.local.as_ref() == "src" {
                if src_value.is_some() {
                    return self.reject();
                }
                src_value = Some(attr.value.to_string());
            }
        }
        let Some(src) = src_value else {
            return self.reject();
        };
        *self.iframe_src.borrow_mut() = Some(src);
        TokenSinkResult::Continue
    }
}

impl TokenSink for IframeVerifySink {
    type Handle = ();

    fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
        if self.rejected.get() {
            return TokenSinkResult::Script(());
        }

        let next_count = self.token_count.get().saturating_add(1);
        self.token_count.set(next_count);
        if next_count > MAX_HTML_TOKENS {
            return self.reject();
        }

        match token {
            Token::ParseError(message) => {
                if message == "Duplicate attribute" {
                    self.pending_duplicate_attr.set(true);
                }
                TokenSinkResult::Continue
            }
            Token::TagToken(tag) => {
                let had_duplicate_attr = self.pending_duplicate_attr.replace(false);
                let name = tag.name.as_ref();

                if name == "script" {
                    return self.reject();
                }

                match tag.kind {
                    TagKind::StartTag => {
                        if let Some(container) = forbidden_iframe_container(name) {
                            let is_self_closing_foreign =
                                matches!(container, "svg" | "math") && tag.self_closing;
                            if !is_self_closing_foreign {
                                self.forbidden_stack.borrow_mut().push(container);
                            }
                            return raw_mode_for_container(container);
                        }
                        match name {
                            "title" => TokenSinkResult::RawData(states::RawKind::Rcdata),
                            "iframe" => self.handle_iframe_start(&tag.attrs, had_duplicate_attr),
                            _ => TokenSinkResult::Continue,
                        }
                    }
                    TagKind::EndTag => {
                        if let Some(container) = forbidden_iframe_container(name)
                            && container != "plaintext"
                        {
                            let mut stack = self.forbidden_stack.borrow_mut();
                            if stack.last() == Some(&container) {
                                stack.pop();
                            }
                        }
                        TokenSinkResult::Continue
                    }
                }
            }
            _ => TokenSinkResult::Continue,
        }
    }
}

fn extract_single_verified_iframe_src(html: &str) -> Option<String> {
    if html.is_empty() || html.len() > MAX_EMBED_HTML_BYTES {
        return None;
    }

    let queue = BufferQueue::default();
    queue.push_back(StrTendril::from(html));
    let tokenizer = Tokenizer::new(IframeVerifySink::new(), TokenizerOpts::default());
    if matches!(tokenizer.feed(&queue), html5ever::TokenizerResult::Done) {
        tokenizer.end();
    }

    let sink = tokenizer.sink;
    if sink.rejected.get() || sink.iframe_count.get() != 1 {
        return None;
    }
    sink.iframe_src.into_inner()
}

fn extract_soundcloud_resource_id<'a>(kind: &str, segment: &'a str) -> Option<&'a str> {
    let candidate = match kind {
        "tracks" => segment
            .strip_prefix("soundcloud:tracks:")
            .or_else(|| segment.strip_prefix("soundcloud%3Atracks%3A"))
            .or_else(|| segment.strip_prefix("soundcloud%3atracks%3a"))
            .unwrap_or(segment),
        "playlists" => segment
            .strip_prefix("soundcloud:playlists:")
            .or_else(|| segment.strip_prefix("soundcloud%3Aplaylists%3A"))
            .or_else(|| segment.strip_prefix("soundcloud%3aplaylists%3a"))
            .unwrap_or(segment),
        _ => return None,
    };
    is_valid_vimeo_id(candidate).then_some(candidate)
}

fn parse_clean_soundcloud_inner_url(raw_inner: &str) -> Option<Url> {
    if raw_inner.is_empty() || raw_inner.len() > 512 {
        return None;
    }
    let upgraded = if raw_inner
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
    {
        format!("https://{}", &raw_inner[7..])
    } else {
        raw_inner.to_owned()
    };
    let parsed = parse_clean_https_url(&upgraded).ok()?;
    if parsed.fragment().is_some() || parsed.domain() != Some("api.soundcloud.com") {
        return None;
    }
    Some(parsed)
}

fn verify_spotify_embed_url(kind: &'static str, id: &str, html: Option<&str>) -> Option<String> {
    let raw_src = extract_single_verified_iframe_src(html?)?;
    let src_url = parse_clean_https_url(&raw_src).ok()?;
    if src_url.domain() != Some("open.spotify.com") {
        return None;
    }
    let segments = clean_path_segments(&src_url)?;
    let matches_embed = segments.as_slice() == ["embed", kind, id]
        || (matches!(kind, "episode" | "show")
            && segments.as_slice() == ["embed-podcast", kind, id]);
    if !matches_embed {
        return None;
    }
    Some(format!("https://open.spotify.com/embed/{kind}/{id}"))
}

fn verify_soundcloud_embed_url(expected_token: Option<&str>, html: Option<&str>) -> Option<String> {
    let raw_src = extract_single_verified_iframe_src(html?)?;
    let src_url = parse_clean_https_url(&raw_src).ok()?;
    if src_url.domain() != Some("w.soundcloud.com") {
        return None;
    }
    let segments = clean_path_segments(&src_url)?;
    if segments.as_slice() != ["player"] {
        return None;
    }

    let mut inner_urls = src_url
        .query_pairs()
        .filter_map(|(k, v)| (k == "url").then_some(v));
    let raw_inner = match (inner_urls.next(), inner_urls.next()) {
        (Some(first), None) => first,
        _ => return None,
    };
    let inner_url = parse_clean_soundcloud_inner_url(&raw_inner)?;
    let inner_segments = clean_path_segments(&inner_url)?;
    let (resource_kind, resource_id) = match inner_segments.as_slice() {
        ["tracks", segment] => ("tracks", extract_soundcloud_resource_id("tracks", segment)?),
        ["playlists", segment] => (
            "playlists",
            extract_soundcloud_resource_id("playlists", segment)?,
        ),
        _ => return None,
    };

    let mut inner_secret_token: Option<String> = None;
    for (key, value) in inner_url.query_pairs() {
        if key != "secret_token" || inner_secret_token.is_some() {
            return None;
        }
        if !is_valid_soundcloud_secret_token(&value) {
            return None;
        }
        inner_secret_token = Some(value.into_owned());
    }

    // Never adopt an unsolicited secret_token from untrusted OEmbed HTML, and
    // reject any conflict with the token derived from the target URL.
    if let Some(actual) = inner_secret_token.as_deref()
        && expected_token != Some(actual)
    {
        return None;
    }
    let final_token = expected_token;

    let canonical_inner = match final_token {
        Some(token) => {
            format!("https://api.soundcloud.com/{resource_kind}/{resource_id}?secret_token={token}")
        }
        None => format!("https://api.soundcloud.com/{resource_kind}/{resource_id}"),
    };

    let mut embed = Url::parse("https://w.soundcloud.com/player/").ok()?;
    {
        let mut query = embed.query_pairs_mut();
        query
            .append_pair("url", &canonical_inner)
            .append_pair("auto_play", "true")
            .append_pair("visual", "true")
            .append_pair("hide_related", "true")
            .append_pair("show_comments", "false")
            .append_pair("show_user", "true")
            .append_pair("show_reposts", "false")
            .append_pair("show_teaser", "false");
    }
    Some(embed.into())
}

fn verify_and_reconstruct_embed_url(
    resolved: &ResolvedTarget,
    payload: &OEmbedResponse,
) -> Option<String> {
    match &resolved.embed_params {
        EmbedParams::None => None,
        EmbedParams::Spotify { kind, id } => {
            verify_spotify_embed_url(kind, id, payload.html.as_deref())
        }
        EmbedParams::SoundCloud { secret_token } => {
            verify_soundcloud_embed_url(secret_token.as_deref(), payload.html.as_deref())
        }
        EmbedParams::YouTube {
            video_id,
            start_seconds,
        } => {
            let raw_src = extract_single_verified_iframe_src(payload.html.as_deref()?)?;
            let src_url = parse_clean_https_url(&raw_src).ok()?;
            let domain = src_url.domain()?;
            if !matches!(
                domain,
                "www.youtube.com"
                    | "youtube.com"
                    | "www.youtube-nocookie.com"
                    | "youtube-nocookie.com"
            ) {
                return None;
            }
            let segments = clean_path_segments(&src_url)?;
            if segments.as_slice() != ["embed", video_id.as_str()] {
                return None;
            }
            let mut embed = format!(
                "https://www.youtube-nocookie.com/embed/{video_id}?autoplay=1&rel=0&modestbranding=1"
            );
            if let Some(start) = start_seconds {
                embed.push_str(&format!("&start={start}"));
            }
            Some(embed)
        }
        EmbedParams::Vimeo { video_id, hash } => {
            if !payload
                .video_id
                .as_ref()
                .is_some_and(|candidate| candidate.matches(video_id))
            {
                return None;
            }
            let raw_src = extract_single_verified_iframe_src(payload.html.as_deref()?)?;
            let src_url = parse_clean_https_url(&raw_src).ok()?;
            if src_url.domain() != Some("player.vimeo.com") {
                return None;
            }
            let segments = clean_path_segments(&src_url)?;
            if segments.as_slice() != ["video", video_id.as_str()] {
                return None;
            }

            let mut src_hashes = src_url
                .query_pairs()
                .filter_map(|(k, v)| (k == "h").then_some(v));
            let src_hash = match (src_hashes.next(), src_hashes.next()) {
                (Some(_), Some(_)) => return None,
                (first, None) => first,
                (None, _) => None,
            };
            if let (Some(expected), Some(actual)) = (hash.as_deref(), src_hash.as_deref())
                && !expected.eq_ignore_ascii_case(actual)
            {
                return None;
            }

            let embed = match hash.as_deref() {
                Some(h) => {
                    format!("https://player.vimeo.com/video/{video_id}?h={h}&autoplay=1&dnt=1")
                }
                None => format!("https://player.vimeo.com/video/{video_id}?autoplay=1&dnt=1"),
            };
            Some(embed)
        }
    }
}

fn ignored_x_container(name: &str) -> Option<&'static str> {
    match name {
        "script" => Some("script"),
        "style" => Some("style"),
        "noscript" => Some("noscript"),
        "template" => Some("template"),
        "svg" => Some("svg"),
        "math" => Some("math"),
        "xmp" => Some("xmp"),
        "noembed" => Some("noembed"),
        "noframes" => Some("noframes"),
        "plaintext" => Some("plaintext"),
        _ => None,
    }
}

struct XBlockquoteSink {
    token_count: Cell<usize>,
    blockquote_depth: Cell<usize>,
    seen_blockquote: Cell<bool>,
    in_first_p: Cell<bool>,
    ignored_stack: RefCell<Vec<&'static str>>,
    aborted: Cell<bool>,
    text: RefCell<String>,
}

impl XBlockquoteSink {
    fn new() -> Self {
        Self {
            token_count: Cell::new(0),
            blockquote_depth: Cell::new(0),
            seen_blockquote: Cell::new(false),
            in_first_p: Cell::new(false),
            ignored_stack: RefCell::new(Vec::new()),
            aborted: Cell::new(false),
            text: RefCell::new(String::new()),
        }
    }

    fn append_text(&self, slice: &str) {
        let mut buffer = self.text.borrow_mut();
        if buffer.len() >= MAX_EXTRACTED_TEXT_BYTES {
            return;
        }
        let remaining = MAX_EXTRACTED_TEXT_BYTES - buffer.len();
        if slice.len() <= remaining {
            buffer.push_str(slice);
        } else {
            let mut end = remaining;
            while end > 0 && !slice.is_char_boundary(end) {
                end -= 1;
            }
            buffer.push_str(&slice[..end]);
        }
    }
}

impl TokenSink for XBlockquoteSink {
    type Handle = ();

    fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
        let next_count = self.token_count.get().saturating_add(1);
        self.token_count.set(next_count);
        if next_count > MAX_HTML_TOKENS {
            self.aborted.set(true);
            return TokenSinkResult::Script(());
        }

        match token {
            Token::TagToken(tag) => {
                let name = tag.name.as_ref();
                match tag.kind {
                    TagKind::StartTag => {
                        if let Some(container) = ignored_x_container(name) {
                            let is_self_closing_foreign =
                                matches!(container, "svg" | "math") && tag.self_closing;
                            if !is_self_closing_foreign {
                                self.ignored_stack.borrow_mut().push(container);
                            }
                            return raw_mode_for_container(container);
                        }
                        if !self.ignored_stack.borrow().is_empty() {
                            return TokenSinkResult::Continue;
                        }
                        match name {
                            "textarea" | "title" => {
                                TokenSinkResult::RawData(states::RawKind::Rcdata)
                            }
                            "blockquote" => {
                                if !self.seen_blockquote.get() {
                                    self.seen_blockquote.set(true);
                                    self.blockquote_depth.set(1);
                                } else if self.blockquote_depth.get() > 0 {
                                    self.blockquote_depth
                                        .set(self.blockquote_depth.get().saturating_add(1));
                                }
                                TokenSinkResult::Continue
                            }
                            "p" if self.blockquote_depth.get() > 0 && !self.in_first_p.get() => {
                                self.in_first_p.set(true);
                                TokenSinkResult::Continue
                            }
                            "br" if self.in_first_p.get() => {
                                self.append_text("\n");
                                TokenSinkResult::Continue
                            }
                            _ => TokenSinkResult::Continue,
                        }
                    }
                    TagKind::EndTag => {
                        if let Some(container) = ignored_x_container(name) {
                            if container != "plaintext" {
                                let mut stack = self.ignored_stack.borrow_mut();
                                if stack.last() == Some(&container) {
                                    stack.pop();
                                }
                            }
                            return TokenSinkResult::Continue;
                        }
                        if !self.ignored_stack.borrow().is_empty() {
                            return TokenSinkResult::Continue;
                        }
                        if name == "p" && self.in_first_p.get() {
                            self.in_first_p.set(false);
                            return TokenSinkResult::Script(());
                        }
                        if name == "blockquote" && self.blockquote_depth.get() > 0 {
                            let next = self.blockquote_depth.get() - 1;
                            self.blockquote_depth.set(next);
                            if next == 0 {
                                return TokenSinkResult::Script(());
                            }
                        }
                        TokenSinkResult::Continue
                    }
                }
            }
            Token::CharacterTokens(chars) => {
                if self.in_first_p.get() && self.ignored_stack.borrow().is_empty() {
                    self.append_text(&chars);
                }
                TokenSinkResult::Continue
            }
            _ => TokenSinkResult::Continue,
        }
    }
}

fn extract_x_blockquote_description(html: &str) -> Option<String> {
    if html.is_empty() || html.len() > MAX_EMBED_HTML_BYTES {
        return None;
    }

    let queue = BufferQueue::default();
    queue.push_back(StrTendril::from(html));
    let tokenizer = Tokenizer::new(XBlockquoteSink::new(), TokenizerOpts::default());
    if matches!(tokenizer.feed(&queue), html5ever::TokenizerResult::Done) {
        tokenizer.end();
    }

    let sink = tokenizer.sink;
    if sink.aborted.get() {
        return None;
    }
    sanitize_multiline_text(
        Some(sink.text.into_inner()),
        MAX_DESCRIPTION_GRAPHEMES,
        MAX_DESCRIPTION_BYTES,
    )
}

fn is_bidi_control(c: char) -> bool {
    matches!(
        c,
        '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{061C}'
    )
}

fn is_combining_mark(c: char) -> bool {
    matches!(
        c,
        '\u{0300}'..='\u{036F}'
            | '\u{0483}'..='\u{0489}'
            | '\u{0591}'..='\u{05BD}'
            | '\u{05BF}'
            | '\u{05C1}'..='\u{05C2}'
            | '\u{05C4}'..='\u{05C5}'
            | '\u{05C7}'
            | '\u{0610}'..='\u{061A}'
            | '\u{064B}'..='\u{065F}'
            | '\u{0670}'
            | '\u{06D6}'..='\u{06DC}'
            | '\u{06DF}'..='\u{06E4}'
            | '\u{06E7}'..='\u{06E8}'
            | '\u{06EA}'..='\u{06ED}'
            | '\u{0E31}'
            | '\u{0E34}'..='\u{0E3A}'
            | '\u{0E47}'..='\u{0E4E}'
            | '\u{1AB0}'..='\u{1AFF}'
            | '\u{1DC0}'..='\u{1DFF}'
            | '\u{20D0}'..='\u{20FF}'
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{FE20}'..='\u{FE2F}'
            | '\u{E0100}'..='\u{E01EF}'
    )
}

fn bound_grapheme_cluster(cluster: &str) -> Cow<'_, str> {
    if cluster.len() <= MAX_BYTES_PER_GRAPHEME
        && cluster.chars().filter(|&c| is_combining_mark(c)).count()
            <= MAX_COMBINING_MARKS_PER_GRAPHEME
    {
        return Cow::Borrowed(cluster);
    }

    let mut out = String::with_capacity(cluster.len().min(MAX_BYTES_PER_GRAPHEME));
    let mut combining_marks = 0_usize;

    for c in cluster.chars() {
        if is_combining_mark(c) {
            if combining_marks >= MAX_COMBINING_MARKS_PER_GRAPHEME {
                continue;
            }
            combining_marks += 1;
        }
        if out.len() + c.len_utf8() > MAX_BYTES_PER_GRAPHEME {
            break;
        }
        out.push(c);
    }

    while out.ends_with('\u{200D}') {
        out.pop();
    }
    Cow::Owned(out)
}

fn truncate_graphemes(text: &str, max_graphemes: usize, max_bytes: usize) -> String {
    const ELLIPSIS: char = '…';
    const ELLIPSIS_BYTES: usize = ELLIPSIS.len_utf8();

    if max_graphemes == 0 || max_bytes == 0 {
        return String::new();
    }

    let max_prefix_graphemes = max_graphemes.saturating_sub(1);
    let max_prefix_bytes = max_bytes.saturating_sub(ELLIPSIS_BYTES);
    let mut out = String::with_capacity(text.len().min(max_bytes));
    let mut grapheme_count = 0_usize;
    let mut ellipsis_prefix_len = 0_usize;
    let mut overflowed = false;

    for grapheme in text.graphemes(true) {
        let bounded = bound_grapheme_cluster(grapheme);
        if bounded.is_empty() {
            continue;
        }

        if grapheme_count + 1 > max_graphemes || out.len() + bounded.len() > max_bytes {
            overflowed = true;
            break;
        }

        out.push_str(&bounded);
        grapheme_count += 1;
        if grapheme_count <= max_prefix_graphemes && out.len() <= max_prefix_bytes {
            ellipsis_prefix_len = out.len();
        }
    }

    if !overflowed {
        return out;
    }

    out.truncate(ellipsis_prefix_len);
    let trimmed_len = out.trim_end().len();
    out.truncate(trimmed_len);
    if max_bytes >= ELLIPSIS_BYTES {
        out.push(ELLIPSIS);
    }
    out
}

fn sanitize_single_line_text(
    value: Option<String>,
    max_graphemes: usize,
    max_bytes: usize,
) -> Option<String> {
    let raw = value?;
    let mut cleaned = String::with_capacity(raw.len().min(max_bytes));
    let mut prev_space = true;

    for c in raw.chars() {
        if is_bidi_control(c) {
            continue;
        }
        if c.is_whitespace() {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
            continue;
        }
        if c.is_control() {
            continue;
        }
        cleaned.push(c);
        prev_space = false;
    }

    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let truncated = truncate_graphemes(trimmed, max_graphemes, max_bytes);
    (!truncated.is_empty()).then_some(truncated)
}

fn sanitize_multiline_text(
    value: Option<String>,
    max_graphemes: usize,
    max_bytes: usize,
) -> Option<String> {
    let raw = value?;
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = Vec::new();
    let mut consecutive_blank = 0_usize;

    for raw_line in normalized.split('\n') {
        let mut line = String::new();
        let mut prev_space = true;
        for c in raw_line.chars() {
            if is_bidi_control(c) {
                continue;
            }
            if c == '\t' || c.is_whitespace() {
                if !prev_space {
                    line.push(' ');
                    prev_space = true;
                }
                continue;
            }
            if c.is_control() {
                continue;
            }
            line.push(c);
            prev_space = false;
        }
        let line = line.trim().to_owned();
        if line.is_empty() {
            if !lines.is_empty() && consecutive_blank == 0 {
                lines.push(String::new());
                consecutive_blank = 1;
            }
        } else {
            consecutive_blank = 0;
            lines.push(line);
        }
    }

    while lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }

    if lines.is_empty() {
        return None;
    }
    let joined = lines.join("\n");
    let truncated = truncate_graphemes(&joined, max_graphemes, max_bytes);
    (!truncated.is_empty()).then_some(truncated)
}

// Keep YouTube's higher-resolution thumbnail preference inside the guarded transport.
fn preferred_thumbnail(url: &Url) -> Option<Url> {
    if url.domain() != Some("i.ytimg.com") || url.port().is_some() {
        return None;
    }
    let segments = clean_path_segments(url)?;
    let ["vi", id, _filename] = segments.as_slice() else {
        return None;
    };
    if !is_valid_youtube_id(id) {
        return None;
    }
    let preferred =
        parse_clean_https_url(&format!("https://i.ytimg.com/vi/{id}/hq720.jpg")).ok()?;
    if !is_allowed_thumbnail_host(Provider::YouTube, &preferred) {
        return None;
    }
    (preferred != *url).then_some(preferred)
}

async fn thumbnail_data<F>(client: &reqwest::Client, url: &Url, rewrite_url: &F) -> Result<String>
where
    F: Fn(&Url) -> Url,
{
    let fetch_url = rewrite_url(url);
    let response = client
        .get(fetch_url)
        .send()
        .await
        .map_err(|err| CoreError::from(classify_reqwest_error(&err)))?;
    if !response.status().is_success() {
        return Err(PreviewFetchError::Network.into());
    }
    let bytes = read_limited(response, MAX_THUMBNAIL_BYTES)
        .await
        .map_err(|err| CoreError::from(classify_read_limited_error(err)))?;
    let mime = crate::media::detect_image_mime(&bytes);
    if !matches!(
        mime,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    ) {
        return Err(PreviewFetchError::Network.into());
    }
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

async fn preview_image<F>(
    client: &reqwest::Client,
    provider: Provider,
    raw: Option<String>,
    rewrite_url: &F,
) -> Option<String>
where
    F: Fn(&Url) -> Url,
{
    let url = parse_clean_https_url(raw.as_deref()?).ok()?;
    if !is_allowed_thumbnail_host(provider, &url) {
        return None;
    }
    if provider == Provider::YouTube
        && let Some(preferred) = preferred_thumbnail(&url)
        && let Ok(image) = thumbnail_data(client, &preferred, rewrite_url).await
    {
        return Some(image);
    }
    // Return fetched pixels to the renderer. Passing the URL through would open
    // a new Chromium connection with a different resolver and redirect policy.
    thumbnail_data(client, &url, rewrite_url).await.ok()
}

async fn fetch_resolved_url_preview<F>(
    resolved: ResolvedTarget,
    client: &reqwest::Client,
    semaphore: &Semaphore,
    deadline: Duration,
    rewrite_url: F,
) -> Result<Option<UrlPreview>>
where
    F: Fn(&Url) -> Url,
{
    let _permit = semaphore
        .try_acquire()
        .map_err(|_| CoreError::from(PreviewFetchError::Busy))?;

    let fetch_future = async {
        let fetch_endpoint = rewrite_url(&resolved.endpoint_url);
        let response = client
            .get(fetch_endpoint)
            .send()
            .await
            .map_err(|err| CoreError::from(classify_reqwest_error(&err)))?;
        if !response.status().is_success() {
            return Ok(None);
        }
        let bytes = read_limited(response, MAX_METADATA_BYTES)
            .await
            .map_err(|err| CoreError::from(classify_read_limited_error(err)))?;
        let payload: OEmbedResponse = serde_json::from_slice(&bytes)
            .map_err(|_| CoreError::from(PreviewFetchError::InvalidJson))?;

        let embed_url = verify_and_reconstruct_embed_url(&resolved, &payload);
        let title = sanitize_single_line_text(payload.title, MAX_TITLE_GRAPHEMES, MAX_TITLE_BYTES);
        let mut description = sanitize_multiline_text(
            payload.description,
            MAX_DESCRIPTION_GRAPHEMES,
            MAX_DESCRIPTION_BYTES,
        );
        if description.is_none()
            && resolved.provider == Provider::X
            && let Some(html) = payload.html.as_deref()
        {
            description = extract_x_blockquote_description(html);
        }
        let author_name =
            sanitize_single_line_text(payload.author_name, MAX_AUTHOR_GRAPHEMES, MAX_AUTHOR_BYTES);
        let image_url = preview_image(
            client,
            resolved.provider,
            payload.thumbnail_url,
            &rewrite_url,
        )
        .await;

        let empty = title.is_none()
            && description.is_none()
            && image_url.is_none()
            && author_name.is_none()
            && embed_url.is_none();
        if empty {
            return Ok(None);
        }

        Ok(Some(UrlPreview {
            url: resolved.canonical_url.to_string(),
            title,
            description,
            image_url,
            site_name: Some(resolved.provider.display_name().to_owned()),
            author_name,
            embed_url,
        }))
    };

    tokio::time::timeout(deadline, fetch_future)
        .await
        .map_err(|_| CoreError::from(PreviewFetchError::Timeout))?
}

#[cfg(test)]
async fn fetch_url_preview_with<F>(
    raw_url: &str,
    client: &reqwest::Client,
    semaphore: &Semaphore,
    deadline: Duration,
    rewrite_url: F,
) -> Result<Option<UrlPreview>>
where
    F: Fn(&Url) -> Url,
{
    let target = parse_clean_https_url(raw_url)?;
    let Some(resolved) = resolve_target(&target) else {
        return Ok(None);
    };
    fetch_resolved_url_preview(resolved, client, semaphore, deadline, rewrite_url).await
}

pub async fn fetch_url_preview(url: &str) -> Result<Option<UrlPreview>> {
    let target = parse_clean_https_url(url)?;
    let Some(resolved) = resolve_target(&target) else {
        return Ok(None);
    };
    let client = build_preview_http_client()?;
    Box::pin(fetch_resolved_url_preview(
        resolved,
        &client,
        &PREVIEW_CONCURRENCY,
        PREVIEW_TOTAL_TIMEOUT,
        Clone::clone,
    ))
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    use super::*;
    use crate::net::ssrf::public_client;

    const PNG_1X1: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    const JPEG_STUB: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];

    fn map_to_loopback(base: &Url, target: &Url) -> Url {
        let mut mapped = base.clone();
        let host = target.domain().unwrap_or("unknown");
        mapped.set_path(&format!("/{host}{}", target.path()));
        mapped.set_query(target.query());
        mapped
    }

    async fn spawn_http_server<F>(
        expected_requests: usize,
        handler: F,
    ) -> anyhow::Result<(Url, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>)>
    where
        F: Fn(&str) -> (u16, Vec<(&'static str, String)>, Vec<u8>) + Send + Sync + 'static,
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base = Url::parse(&crate::testing::loopback_fixture::endpoint(
            listener.local_addr()?,
            false,
        ))?;
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_clone = Arc::clone(&seen);
        let handler = Arc::new(handler);

        let task = tokio::spawn(async move {
            for _ in 0..expected_requests {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0_u8; 8192];
                let Ok(read) = peer.read(&mut buf).await else {
                    break;
                };
                let raw_request = String::from_utf8_lossy(&buf[..read]).into_owned();
                if let Ok(mut guard) = seen_clone.lock() {
                    guard.push(raw_request.clone());
                }
                let request_line = raw_request.lines().next().unwrap_or_default();
                let target = request_line.split_whitespace().nth(1).unwrap_or("/");
                let (status, headers, body) = handler(target);
                let reason = match status {
                    200 => "OK",
                    301 => "Moved Permanently",
                    302 => "Found",
                    404 => "Not Found",
                    _ => "Error",
                };
                let mut head = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (name, value) in headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                head.push_str("\r\n");
                let _ = peer.write_all(head.as_bytes()).await;
                let _ = peer.write_all(&body).await;
            }
        });

        Ok((base, seen, task))
    }

    #[tokio::test]
    async fn animation_fetch_requires_public_https_and_rejects_redirects() {
        for raw in [
            "https://localhost/preview.gif",
            "https://[::1]/preview.webp",
            "https://192.0.2.1/preview.gif",
            "http://example.org/preview.gif",
            "https://example.org/preview.html",
            "https://example.org./preview.gif",
            "https://example.org:444/preview.gif",
            "https://user@example.org/preview.gif",
            "https://example.org/pre\\view.gif",
            "https://example.org/preview.gif\n",
            &format!("https://example.org/{}.gif", "a".repeat(2050)),
        ] {
            assert!(
                fetch_remote_animated_image(raw).await.is_err(),
                "expected error for {raw}"
            );
        }
        use matrix_sdk::ruma::exports::http::Response;
        let redirect = Response::builder()
            .status(302)
            .header("location", "https://example.org/next.gif")
            .body("GIF89a")
            .expect("response");
        assert_eq!(
            animated_image::read_animated_image(redirect.into()).await,
            Err(RemoteAnimatedImageError::RedirectBlocked)
        );
        let wrong_format = Response::new("html");
        assert_eq!(
            animated_image::read_animated_image(wrong_format.into()).await,
            Err(RemoteAnimatedImageError::UnsupportedMime)
        );
    }

    #[test]
    fn parse_clean_https_url_rejects_malformed_and_dangerous_inputs() {
        for bad in [
            "",
            "http://www.youtube.com/watch?v=zi-Hs8I9suI",
            "https://www.youtube.com./watch?v=zi-Hs8I9suI",
            "https://www.youtube.com:443/watch?v=zi-Hs8I9suI",
            "https://www.youtube.com:444/watch?v=zi-Hs8I9suI",
            "https://user@www.youtube.com/watch?v=zi-Hs8I9suI",
            "https://@www.youtube.com/watch?v=zi-Hs8I9suI",
            "https://www.youtube.com/watch?v=zi-Hs8I9suI ",
            " https://www.youtube.com/watch?v=zi-Hs8I9suI",
            "https://www.youtube.com/watch?v=zi-Hs8I9suI\r\n",
            "https://www.youtube.com\\watch?v=zi-Hs8I9suI",
            "https://[::1]/watch?v=zi-Hs8I9suI",
            "https://8.8.8.8/watch?v=zi-Hs8I9suI",
            "https://svc.internal/watch?v=zi-Hs8I9suI",
            "https://router.home.arpa/watch?v=zi-Hs8I9suI",
            &format!(
                "https://www.youtube.com/watch?v=zi-Hs8I9suI&x={}",
                "a".repeat(2048)
            ),
        ] {
            let err = parse_clean_https_url(bad).expect_err(&format!("should reject: {bad}"));
            assert_eq!(preview_error_category(&err), "invalid_url");
            assert!(!err.to_string().contains("youtube.com"));
        }
    }

    #[test]
    fn resolves_and_canonicalizes_all_six_providers_strictly() {
        // YouTube
        for raw in [
            "https://youtu.be/zi-Hs8I9suI?si=secret&t=1m30s",
            "https://youtube.com/watch?v=zi-Hs8I9suI&list=PL123&start=90",
            "https://www.youtube.com/shorts/zi-Hs8I9suI#t=01:30",
            "https://m.youtube.com/live/zi-Hs8I9suI?t=90s",
            "https://music.youtube.com/watch?v=zi-Hs8I9suI&t=90",
            "https://www.youtube-nocookie.com/embed/zi-Hs8I9suI?start=90",
            "https://youtube-nocookie.com/embed/zi-Hs8I9suI#00:01:30",
        ] {
            let parsed = parse_clean_https_url(raw).expect("valid url");
            let resolved = resolve_target(&parsed).expect("youtube match");
            assert_eq!(resolved.provider, Provider::YouTube);
            assert_eq!(
                resolved.canonical_url.as_str(),
                "https://www.youtube.com/watch?v=zi-Hs8I9suI"
            );
            assert_eq!(
                resolved.endpoint_url.as_str(),
                "https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dzi-Hs8I9suI&format=json"
            );
            assert_eq!(
                resolved.embed_params,
                EmbedParams::YouTube {
                    video_id: "zi-Hs8I9suI".to_owned(),
                    start_seconds: Some(90),
                }
            );
        }

        // Vimeo
        let vimeo_private =
            parse_clean_https_url("https://vimeo.com/76979871/a1b2c3d4?utm_source=x").expect("url");
        let resolved = resolve_target(&vimeo_private).expect("vimeo");
        assert_eq!(resolved.provider, Provider::Vimeo);
        assert_eq!(
            resolved.canonical_url.as_str(),
            "https://vimeo.com/76979871/a1b2c3d4"
        );
        assert_eq!(
            resolved.embed_params,
            EmbedParams::Vimeo {
                video_id: "76979871".to_owned(),
                hash: Some("a1b2c3d4".to_owned()),
            }
        );

        for vimeo_raw in [
            "https://www.vimeo.com/channels/staffpicks/76979871",
            "https://vimeo.com/groups/shortfilms/videos/76979871",
            "https://vimeo.com/album/42/video/76979871",
            "https://player.vimeo.com/video/76979871",
        ] {
            let resolved =
                resolve_target(&parse_clean_https_url(vimeo_raw).expect("url")).expect("vimeo");
            assert_eq!(
                resolved.canonical_url.as_str(),
                "https://vimeo.com/76979871"
            );
        }

        // Spotify incl. /intl-xx/
        for spotify_raw in [
            "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=tracking123",
            "https://open.spotify.com/intl-de/track/4cOdK2wGLETKBW3PvgPWqT",
            "https://open.spotify.com/intl-pt-br/track/4cOdK2wGLETKBW3PvgPWqT?si=abc",
        ] {
            let resolved =
                resolve_target(&parse_clean_https_url(spotify_raw).expect("url")).expect("spotify");
            assert_eq!(resolved.provider, Provider::Spotify);
            assert_eq!(
                resolved.canonical_url.as_str(),
                "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"
            );
            assert_eq!(
                resolved.embed_params,
                EmbedParams::Spotify {
                    kind: "track",
                    id: "4cOdK2wGLETKBW3PvgPWqT".to_owned(),
                }
            );
        }

        // SoundCloud incl. secret_token & utility route exclusions
        let sc = parse_clean_https_url(
            "https://m.soundcloud.com/artist-1/track-2?secret_token=s-AbCd_123&utm=drop",
        )
        .expect("url");
        let resolved = resolve_target(&sc).expect("soundcloud");
        assert_eq!(resolved.provider, Provider::SoundCloud);
        assert_eq!(
            resolved.canonical_url.as_str(),
            "https://soundcloud.com/artist-1/track-2?secret_token=s-AbCd_123"
        );
        assert_eq!(
            resolved.embed_params,
            EmbedParams::SoundCloud {
                secret_token: Some("s-AbCd_123".to_owned()),
            }
        );
        // Public SoundCloud playlist whose slug starts with "s-" is NOT misclassified as a secret token.
        let sc_public_set =
            parse_clean_https_url("https://soundcloud.com/artist-1/sets/s-summer-mix")
                .expect("url");
        let resolved_set = resolve_target(&sc_public_set).expect("soundcloud public set");
        assert_eq!(
            resolved_set.canonical_url.as_str(),
            "https://soundcloud.com/artist-1/sets/s-summer-mix"
        );
        assert_eq!(
            resolved_set.embed_params,
            EmbedParams::SoundCloud { secret_token: None }
        );
        // Public-slug playlist with an explicit valid query secret_token keeps the query token.
        let sc_private_set = parse_clean_https_url(
            "https://soundcloud.com/artist-1/sets/s-summer-mix?secret_token=s-RealSecret9",
        )
        .expect("url");
        let resolved_private_set = resolve_target(&sc_private_set).expect("soundcloud private set");
        assert_eq!(
            resolved_private_set.canonical_url.as_str(),
            "https://soundcloud.com/artist-1/sets/s-summer-mix?secret_token=s-RealSecret9"
        );
        assert_eq!(
            resolved_private_set.embed_params,
            EmbedParams::SoundCloud {
                secret_token: Some("s-RealSecret9".to_owned()),
            }
        );
        // Matching path and query secret_token normalizes cleanly without duplicating the query parameter.
        let sc_matching_both = parse_clean_https_url(
            "https://soundcloud.com/artist-1/track-2/s-SameTok?secret_token=s-SameTok",
        )
        .expect("url");
        let resolved_matching = resolve_target(&sc_matching_both).expect("matching tokens");
        assert_eq!(
            resolved_matching.canonical_url.as_str(),
            "https://soundcloud.com/artist-1/track-2/s-SameTok"
        );
        assert_eq!(
            resolved_matching.embed_params,
            EmbedParams::SoundCloud {
                secret_token: Some("s-SameTok".to_owned()),
            }
        );
        for utility in [
            "discover",
            "stream",
            "login",
            "search",
            "terms-of-use",
            "people",
        ] {
            let url = parse_clean_https_url(&format!("https://soundcloud.com/{utility}/something"))
                .expect("url");
            assert!(resolve_target(&url).is_none(), "utility route: {utility}");
        }

        // X (Twitter)
        for (raw, expected_canonical) in [
            (
                "https://mobile.twitter.com/alice_1/status/1234567890123456789?s=20",
                "https://x.com/alice_1/status/1234567890123456789",
            ),
            (
                "https://x.com/i/web/status/1234567890123456789",
                "https://x.com/i/status/1234567890123456789",
            ),
        ] {
            let resolved = resolve_target(&parse_clean_https_url(raw).expect("url")).expect("x");
            assert_eq!(resolved.provider, Provider::X);
            assert_eq!(resolved.canonical_url.as_str(), expected_canonical);
            assert_eq!(resolved.endpoint_url.domain(), Some("publish.x.com"));
            assert!(
                resolved
                    .endpoint_url
                    .query_pairs()
                    .any(|(k, v)| k == "omit_script" && v == "true")
            );
            assert!(
                resolved
                    .endpoint_url
                    .query_pairs()
                    .any(|(k, v)| k == "dnt" && v == "true")
            );
        }

        // TikTok
        let tiktok = parse_clean_https_url(
            "https://tiktok.com/@creator.name/video/7123456789012345678?is_from_webapp=1",
        )
        .expect("url");
        let resolved = resolve_target(&tiktok).expect("tiktok");
        assert_eq!(resolved.provider, Provider::TikTok);
        assert_eq!(
            resolved.canonical_url.as_str(),
            "https://www.tiktok.com/@creator.name/video/7123456789012345678"
        );

        // Unsupported paths & lookalike hosts
        for rejected in [
            "https://youtube.com.evil.org/watch?v=zi-Hs8I9suI",
            "https://youtube.com/channel/test",
            "https://www.youtube.com/watch?v=short",
            "https://www.youtube.com/watch?v=zi-Hs8I9suI&v=other123456",
            "https://vimeo.com/012345",
            "https://vimeo.com/76979871/nothex!",
            "https://vimeo.com/76979871/aaaa?h=bbbb",
            "https://open.spotify.com/user/alice",
            "https://open.spotify.com/intl-ENG/track/4cOdK2wGLETKBW3PvgPWqT",
            "https://soundcloud.com/artist/track?secret_token=invalid",
            "https://soundcloud.com/artist/track?secret_token=s-One&secret_token=s-Two",
            "https://soundcloud.com/artist/track/s-PathTok?secret_token=s-QueryTok",
            "https://soundcloud.com/artist/sets/s-summer-mix?secret_token=bad",
            "https://soundcloud.com/artist/sets/s-summer-mix?secret_token=s-One&secret_token=s-Two",
            "https://x.com/alice/status/0123",
            "https://www.tiktok.com/creator/video/7123456789012345678",
        ] {
            let url = parse_clean_https_url(rejected).expect("syntactically clean");
            assert!(resolve_target(&url).is_none(), "expected None: {rejected}");
        }
    }

    #[test]
    fn youtube_timestamp_enforces_token_cap_and_bounds() {
        assert_eq!(parse_youtube_timestamp_seconds("1"), Some(1));
        assert_eq!(parse_youtube_timestamp_seconds("9999999"), Some(9_999_999));
        assert_eq!(parse_youtube_timestamp_seconds("0"), None);
        assert_eq!(parse_youtube_timestamp_seconds("10000000"), None);
        assert_eq!(parse_youtube_timestamp_seconds("1h2m3s"), Some(3723));
        assert_eq!(parse_youtube_timestamp_seconds("02:30"), Some(150));
        assert_eq!(parse_youtube_timestamp_seconds("01:02:03"), Some(3723));
        assert_eq!(parse_youtube_timestamp_seconds("02:60"), None);
        assert_eq!(parse_youtube_timestamp_seconds(&"1".repeat(33)), None);
        assert_eq!(
            parse_youtube_timestamp_seconds("10000000000000000000h"),
            None
        );
    }

    #[test]
    fn html5_iframe_verifier_blocks_bypass_vectors_and_bait_and_switch() {
        let yt_resolved = resolve_target(
            &parse_clean_https_url("https://www.youtube.com/watch?v=zi-Hs8I9suI&t=42")
                .expect("url"),
        )
        .expect("yt");

        let valid_payload = OEmbedResponse {
            title: None,
            description: None,
            author_name: None,
            thumbnail_url: None,
            html: Some(
                r#"<iframe width="200" height="113" src="https://www.youtube.com/embed/zi-Hs8I9suI?feature=oembed&amp;evil=1" frameborder="0"></iframe>"#.to_owned(),
            ),
            video_id: None,
        };
        assert_eq!(
            verify_and_reconstruct_embed_url(&yt_resolved, &valid_payload).as_deref(),
            Some(
                "https://www.youtube-nocookie.com/embed/zi-Hs8I9suI?autoplay=1&rel=0&modestbranding=1&start=42"
            )
        );

        let malicious_htmls = [
            // Missing iframe
            "<div>No iframe</div>".to_owned(),
            // Bait-and-switch video ID
            r#"<iframe src="https://www.youtube.com/embed/OTHER123456"></iframe>"#.to_owned(),
            // Wrong host
            r#"<iframe src="https://evil.example/embed/zi-Hs8I9suI"></iframe>"#.to_owned(),
            // Script anywhere
            r#"<iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe><script>alert(1)</script>"#.to_owned(),
            r#"<iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"><script>alert(1)</script></iframe>"#.to_owned(),
            // Forbidden containers
            r#"<noscript><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></noscript>"#.to_owned(),
            r#"<noscript></style><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></noscript>"#.to_owned(),
            r#"<noscript><svg></noscript><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></svg>"#.to_owned(),
            r#"<template><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></template>"#.to_owned(),
            r#"<svg><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></svg>"#.to_owned(),
            r#"<math><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></math>"#.to_owned(),
            r#"<textarea><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></textarea>"#.to_owned(),
            r#"<style><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></style>"#.to_owned(),
            r#"<xmp><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></xmp>"#.to_owned(),
            r#"<noembed><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></noembed>"#.to_owned(),
            r#"<noframes><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></noframes>"#.to_owned(),
            r#"<plaintext><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe></plaintext><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe>"#.to_owned(),
            // Multiple iframes
            r#"<iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe>"#.to_owned(),
            // Duplicate src attributes (both orderings)
            r#"<iframe src="https://www.youtube.com/embed/zi-Hs8I9suI" src="https://evil.example/"></iframe>"#.to_owned(),
            r#"<iframe src="https://evil.example/" src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe>"#.to_owned(),
            // Size limit > 32 KiB
            format!(
                "{}<iframe src=\"https://www.youtube.com/embed/zi-Hs8I9suI\"></iframe>",
                " ".repeat(MAX_EMBED_HTML_BYTES)
            ),
            // Token limit > 4096 tokens
            format!(
                "{}<iframe src=\"https://www.youtube.com/embed/zi-Hs8I9suI\"></iframe>",
                "<a></a>".repeat(2100)
            ),
        ];

        for html in malicious_htmls {
            let payload = OEmbedResponse {
                title: None,
                description: None,
                author_name: None,
                thumbnail_url: None,
                html: Some(html.clone()),
                video_id: None,
            };
            assert!(
                verify_and_reconstruct_embed_url(&yt_resolved, &payload).is_none(),
                "expected None for malicious html len={}",
                html.len()
            );
        }

        // Self-closing foreign elements before a valid iframe do not poison the stack
        let self_closing_svg = OEmbedResponse {
            title: None,
            description: None,
            author_name: None,
            thumbnail_url: None,
            html: Some(
                r#"<svg/><iframe src="https://www.youtube.com/embed/zi-Hs8I9suI"></iframe>"#
                    .to_owned(),
            ),
            video_id: None,
        };
        assert_eq!(
            verify_and_reconstruct_embed_url(&yt_resolved, &self_closing_svg).as_deref(),
            Some(
                "https://www.youtube-nocookie.com/embed/zi-Hs8I9suI?autoplay=1&rel=0&modestbranding=1&start=42"
            )
        );

        // Vimeo cross-check: requires matching payload.video_id AND iframe src AND matching h
        let vimeo_resolved = resolve_target(
            &parse_clean_https_url("https://vimeo.com/76979871/abcd1234").expect("url"),
        )
        .expect("vimeo");

        let vimeo_ok = OEmbedResponse {
            title: None,
            description: None,
            author_name: None,
            thumbnail_url: None,
            html: Some(
                r#"<iframe src="https://player.vimeo.com/video/76979871?h=abcd1234&amp;app_id=122963"></iframe>"#
                    .to_owned(),
            ),
            video_id: Some(VimeoVideoId::Number(76979871)),
        };
        assert_eq!(
            verify_and_reconstruct_embed_url(&vimeo_resolved, &vimeo_ok).as_deref(),
            Some("https://player.vimeo.com/video/76979871?h=abcd1234&autoplay=1&dnt=1")
        );

        // Missing or mismatched video_id fails closed
        let vimeo_missing_id = OEmbedResponse {
            video_id: None,
            ..vimeo_ok
        };
        assert!(verify_and_reconstruct_embed_url(&vimeo_resolved, &vimeo_missing_id).is_none());

        let vimeo_wrong_hash = OEmbedResponse {
            title: None,
            description: None,
            author_name: None,
            thumbnail_url: None,
            html: Some(
                r#"<iframe src="https://player.vimeo.com/video/76979871?h=deadbeef"></iframe>"#
                    .to_owned(),
            ),
            video_id: Some(VimeoVideoId::Number(76979871)),
        };
        assert!(verify_and_reconstruct_embed_url(&vimeo_resolved, &vimeo_wrong_hash).is_none());

        // Spotify cross-check: strips utm_source and blocks kind/id bait-and-switch
        let spotify_resolved = resolve_target(
            &parse_clean_https_url("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT")
                .expect("url"),
        )
        .expect("spotify");
        let spotify_ok = OEmbedResponse {
            title: None,
            description: None,
            author_name: None,
            thumbnail_url: None,
            html: Some(
                r#"<iframe src="https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=oembed"></iframe>"#
                    .to_owned(),
            ),
            video_id: None,
        };
        assert_eq!(
            verify_and_reconstruct_embed_url(&spotify_resolved, &spotify_ok).as_deref(),
            Some("https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT")
        );
        let spotify_wrong_id = OEmbedResponse {
            html: Some(
                r#"<iframe src="https://open.spotify.com/embed/track/OTHER123"></iframe>"#
                    .to_owned(),
            ),
            ..spotify_ok
        };
        assert!(verify_and_reconstruct_embed_url(&spotify_resolved, &spotify_wrong_id).is_none());

        // Spotify podcast embed-podcast path normalizes to /embed/episode/<id>
        let spotify_ep = resolve_target(
            &parse_clean_https_url("https://open.spotify.com/episode/7makk4oTQel546B0PZlDM5")
                .expect("url"),
        )
        .expect("spotify ep");
        let spotify_ep_ok = OEmbedResponse {
            title: None,
            description: None,
            author_name: None,
            thumbnail_url: None,
            html: Some(
                r#"<iframe src="https://open.spotify.com/embed-podcast/episode/7makk4oTQel546B0PZlDM5?utm_source=oembed"></iframe>"#
                    .to_owned(),
            ),
            video_id: None,
        };
        assert_eq!(
            verify_and_reconstruct_embed_url(&spotify_ep, &spotify_ep_ok).as_deref(),
            Some("https://open.spotify.com/embed/episode/7makk4oTQel546B0PZlDM5")
        );

        // SoundCloud: upgrades legacy http://, normalizes /player -> /player/, handles URNs & secret_token, blocks smuggling
        let sc_resolved = resolve_target(
            &parse_clean_https_url("https://soundcloud.com/dj/track/s-PathTok9").expect("url"),
        )
        .expect("soundcloud");
        for sc_html in [
            r#"<iframe src="https://w.soundcloud.com/player?url=http%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fsecret_token%3Ds-PathTok9&amp;visual=true"></iframe>"#,
            r#"<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2Fsoundcloud%253Atracks%253A293"></iframe>"#,
        ] {
            let sc_ok = OEmbedResponse {
                title: None,
                description: None,
                author_name: None,
                thumbnail_url: None,
                html: Some(sc_html.to_owned()),
                video_id: None,
            };
            assert_eq!(
                verify_and_reconstruct_embed_url(&sc_resolved, &sc_ok).as_deref(),
                Some(
                    "https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fsecret_token%3Ds-PathTok9&auto_play=true&visual=true&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false"
                ),
                "sc_html={sc_html}"
            );
        }
        for bad_sc_html in [
            r#"<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fevil.example%2Ftracks%2F293"></iframe>"#,
            r#"<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Fusers%2F293"></iframe>"#,
            r#"<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fsecret_token%3Ds-WrongTok"></iframe>"#,
            r#"<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fevil%3D1"></iframe>"#,
            r#"<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&amp;url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F294"></iframe>"#,
        ] {
            let payload = OEmbedResponse {
                title: None,
                description: None,
                author_name: None,
                thumbnail_url: None,
                html: Some(bad_sc_html.to_owned()),
                video_id: None,
            };
            assert!(
                verify_and_reconstruct_embed_url(&sc_resolved, &payload).is_none(),
                "expected None for {bad_sc_html}"
            );
        }

        // Public SoundCloud playlist /artist/sets/s-summer-mix produces an embed WITHOUT secret_token,
        // and rejects any unsolicited secret_token injected by untrusted OEmbed HTML.
        let sc_public_playlist = resolve_target(
            &parse_clean_https_url("https://soundcloud.com/dj/sets/s-summer-mix").expect("url"),
        )
        .expect("public playlist");
        let sc_public_playlist_html = OEmbedResponse {
            title: None,
            description: None,
            author_name: None,
            thumbnail_url: None,
            html: Some(
                r#"<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Fplaylists%2F456&amp;visual=true"></iframe>"#
                    .to_owned(),
            ),
            video_id: None,
        };
        assert_eq!(
            verify_and_reconstruct_embed_url(&sc_public_playlist, &sc_public_playlist_html)
                .as_deref(),
            Some(
                "https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Fplaylists%2F456&auto_play=true&visual=true&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false"
            )
        );
        let sc_unsolicited_token_html = OEmbedResponse {
            title: None,
            description: None,
            author_name: None,
            thumbnail_url: None,
            html: Some(
                r#"<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Fplaylists%2F456%3Fsecret_token%3Ds-Unsolicited99"></iframe>"#
                    .to_owned(),
            ),
            video_id: None,
        };
        assert!(
            verify_and_reconstruct_embed_url(&sc_public_playlist, &sc_unsolicited_token_html)
                .is_none()
        );
    }

    #[test]
    fn x_blockquote_extractor_strips_footer_scripts_and_decodes_entities() {
        let html = r#"<blockquote class="twitter-tweet"><p lang="en" dir="ltr">Hello &amp; welcome!<br>Check <a href="https://t.co/xyz">example.org</a><script>evil()</script><noscript>hidden</noscript><style>body{}</style></p>&mdash; Alice (@alice) <a href="https://twitter.com/alice/status/123">March 1, 2026</a></blockquote><script async src="https://platform.twitter.com/widgets.js"></script>"#;
        assert_eq!(
            extract_x_blockquote_description(html).as_deref(),
            Some("Hello & welcome!\nCheck example.org")
        );
        assert_eq!(
            extract_x_blockquote_description(
                "<blockquote><p><template></svg>spoofed</template><svg/>real</p></blockquote>"
            )
            .as_deref(),
            Some("real")
        );
        assert_eq!(
            extract_x_blockquote_description(
                "<blockquote><p><xmp>hidden</xmp>visible</p></blockquote>"
            )
            .as_deref(),
            Some("visible")
        );
        assert!(extract_x_blockquote_description("<p>outside blockquote</p>").is_none());
    }

    #[test]
    fn text_sanitization_strips_bidi_controls_and_truncates_by_grapheme() {
        let dirty = format!(
            "  Hello\u{202E}\u{2066}\u{200F}\u{061C}\x00\u{0085}   world  {}",
            "👨‍👩‍👧‍👦".repeat(310)
        );
        let sanitized =
            sanitize_single_line_text(Some(dirty), MAX_TITLE_GRAPHEMES, MAX_TITLE_BYTES)
                .expect("text");
        assert!(!sanitized.chars().any(is_bidi_control));
        assert!(!sanitized.chars().any(char::is_control));
        assert!(sanitized.starts_with("Hello world "));
        assert!(sanitized.ends_with('…'));
        assert!(sanitized.graphemes(true).count() <= MAX_TITLE_GRAPHEMES);
        assert!(sanitized.len() <= MAX_TITLE_BYTES);
    }

    #[test]
    fn text_sanitization_bounds_zalgo_mega_graphemes_and_hard_utf8_byte_caps() {
        // 1. Single mega-grapheme Zalgo combining-mark flood is capped per cluster.
        let zalgo_single = format!("A{}", "\u{0301}".repeat(50_000));
        let sanitized_single =
            sanitize_single_line_text(Some(zalgo_single), MAX_TITLE_GRAPHEMES, MAX_TITLE_BYTES)
                .expect("sanitized zalgo");
        assert_eq!(sanitized_single.graphemes(true).count(), 1);
        assert!(sanitized_single.len() <= MAX_BYTES_PER_GRAPHEME);
        assert_eq!(
            sanitized_single
                .chars()
                .filter(|&c| is_combining_mark(c))
                .count(),
            MAX_COMBINING_MARKS_PER_GRAPHEME
        );

        // 2. Massive ZWJ emoji chain is capped to MAX_BYTES_PER_GRAPHEME with no trailing orphan ZWJ.
        let zwj_flood = format!("👨{}", "\u{200D}👨".repeat(1000));
        let sanitized_zwj =
            sanitize_single_line_text(Some(zwj_flood), MAX_TITLE_GRAPHEMES, MAX_TITLE_BYTES)
                .expect("sanitized zwj");
        assert!(sanitized_zwj.len() <= MAX_BYTES_PER_GRAPHEME);
        assert!(!sanitized_zwj.ends_with('\u{200D}'));

        // 3. Pure ZWJ-only input collapses to None rather than an invisible non-empty string.
        assert!(
            sanitize_single_line_text(
                Some("\u{200D}".repeat(50)),
                MAX_TITLE_GRAPHEMES,
                MAX_TITLE_BYTES
            )
            .is_none()
        );

        // 4. Below grapheme cap (e.g., 200 <= 300) but exceeding hard UTF-8 byte caps for title/description/author.
        let heavy_cluster = "a\u{0301}\u{0302}\u{0303}\u{0304}\u{0305}\u{0306}\u{0307}\u{0308}"; // 17 bytes, 1 grapheme
        let heavy_title = heavy_cluster.repeat(200); // 200 graphemes <= 300, 3400 bytes > 1200
        let bounded_title =
            sanitize_single_line_text(Some(heavy_title), MAX_TITLE_GRAPHEMES, MAX_TITLE_BYTES)
                .expect("bounded title");
        assert!(bounded_title.ends_with('…'));
        assert!(bounded_title.len() <= MAX_TITLE_BYTES);
        assert!(bounded_title.graphemes(true).count() <= MAX_TITLE_GRAPHEMES);

        let heavy_desc = format!(
            "{}\n{}",
            heavy_cluster.repeat(200),
            heavy_cluster.repeat(200)
        ); // 401 graphemes <= 600, 6801 bytes > 2400
        let bounded_desc = sanitize_multiline_text(
            Some(heavy_desc),
            MAX_DESCRIPTION_GRAPHEMES,
            MAX_DESCRIPTION_BYTES,
        )
        .expect("bounded desc");
        assert!(bounded_desc.ends_with('…'));
        assert!(bounded_desc.len() <= MAX_DESCRIPTION_BYTES);
        assert!(bounded_desc.graphemes(true).count() <= MAX_DESCRIPTION_GRAPHEMES);

        let heavy_author = heavy_cluster.repeat(100); // 100 graphemes <= 150, 1700 bytes > 600
        let bounded_author =
            sanitize_single_line_text(Some(heavy_author), MAX_AUTHOR_GRAPHEMES, MAX_AUTHOR_BYTES)
                .expect("bounded author");
        assert!(bounded_author.ends_with('…'));
        assert!(bounded_author.len() <= MAX_AUTHOR_BYTES);
        assert!(bounded_author.graphemes(true).count() <= MAX_AUTHOR_GRAPHEMES);
    }

    #[tokio::test]
    async fn preview_http_client_prevents_tls_session_resumption_across_per_call_clients()
    -> anyhow::Result<()> {
        use tokio_rustls::{TlsAcceptor, rustls};

        let rcgen::CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["localhost".to_owned()])?;
        let server_config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.der().clone()],
            rustls::pki_types::PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
        )?;
        let acceptor = TlsAcceptor::from(Arc::new(server_config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = Url::parse(&crate::testing::loopback_fixture::endpoint(
            listener.local_addr()?,
            true,
        ))?;

        let handshakes = Arc::new(Mutex::new(Vec::<Option<rustls::HandshakeKind>>::new()));
        let handshakes_clone = Arc::clone(&handshakes);

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((tcp, _)) = listener.accept().await else {
                    break;
                };
                let Ok(mut tls_stream) = acceptor.accept(tcp).await else {
                    break;
                };
                let kind = tls_stream.get_ref().1.handshake_kind();
                handshakes_clone.lock().expect("lock").push(kind);
                let mut buf = [0_u8; 2048];
                if tls_stream.read(&mut buf).await.is_ok() {
                    let _ = tls_stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                        )
                        .await;
                    let _ = tls_stream.shutdown().await;
                }
            }
        });

        let root_cert = reqwest::Certificate::from_der(cert.der().as_ref())?;
        let client_one = preview_http_client_builder()
            .tls_certs_merge([root_cert.clone()])
            .build()?;
        let _ = client_one
            .get(endpoint.clone())
            .send()
            .await?
            .bytes()
            .await?;
        drop(client_one);

        let client_two = preview_http_client_builder()
            .tls_certs_merge([root_cert])
            .build()?;
        let _ = client_two.get(endpoint).send().await?.bytes().await?;
        server.await?;

        let recorded = handshakes.lock().expect("lock").clone();
        assert_eq!(
            recorded,
            vec![
                Some(rustls::HandshakeKind::Full),
                Some(rustls::HandshakeKind::Full),
            ],
            "separate per-call preview clients must perform full TLS handshakes without ticket resumption"
        );
        Ok(())
    }

    #[tokio::test]
    async fn preview_http_client_disables_idle_connection_pooling() -> anyhow::Result<()> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = Url::parse(&crate::testing::loopback_fixture::endpoint(
            listener.local_addr()?,
            false,
        ))?;

        let accepted_connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let accepted_clone = Arc::clone(&accepted_connections);

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut peer, _)) = listener.accept().await else {
                    break;
                };
                accepted_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut buf = [0_u8; 2048];
                if peer.read(&mut buf).await.is_ok() {
                    // Explicitly offer HTTP/1.1 keep-alive; client with pool_max_idle_per_host(0)
                    // must NOT reuse this idle socket for the second request.
                    let _ = peer
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\n{}",
                        )
                        .await;
                }
            }
        });

        let client = build_preview_http_client()?;
        let r1 = client.get(endpoint.clone()).send().await?;
        let _ = r1.bytes().await?;
        let r2 = client.get(endpoint).send().await?;
        let _ = r2.bytes().await?;
        server.await?;

        assert_eq!(
            accepted_connections.load(std::sync::atomic::Ordering::SeqCst),
            2
        );
        Ok(())
    }

    #[test]
    fn thumbnail_cdn_allowlists_are_enforced_per_provider() {
        let allowed = [
            (
                Provider::YouTube,
                "https://i.ytimg.com/vi/zi-Hs8I9suI/hqdefault.jpg",
            ),
            (
                Provider::YouTube,
                "https://i4.ytimg.com/vi/zi-Hs8I9suI/hqdefault.jpg",
            ),
            (
                Provider::YouTube,
                "https://img.youtube.com/vi/zi-Hs8I9suI/0.jpg",
            ),
            (Provider::Vimeo, "https://i.vimeocdn.com/video/12345.jpg"),
            (Provider::Spotify, "https://i.scdn.co/image/abc"),
            (
                Provider::Spotify,
                "https://image-cdn-ak.spotifycdn.com/image/abc",
            ),
            (Provider::SoundCloud, "https://i1.sndcdn.com/artworks-1.jpg"),
            (
                Provider::SoundCloud,
                "https://a1.sndcdn.com/images/default.png",
            ),
            (Provider::X, "https://pbs.twimg.com/media/abc.jpg"),
            (Provider::X, "https://abs.twimg.com/sticky/default.png"),
            (
                Provider::TikTok,
                "https://p16-sign-sg.tiktokcdn.com/obj/thumb.jpg",
            ),
            (
                Provider::TikTok,
                "https://p77-sign-va.tiktokcdn-us.com/obj/thumb.jpg",
            ),
            (
                Provider::TikTok,
                "https://p19-common-sign.tiktokcdn-eu.com/obj/thumb.jpg",
            ),
            (Provider::TikTok, "https://p16.muscdn.com/obj/thumb.jpg"),
            (
                Provider::TikTok,
                "https://p16-sign.ibyteimg.com/obj/thumb.jpg",
            ),
        ];
        for (provider, raw) in allowed {
            let url = parse_clean_https_url(raw).expect("clean url");
            assert!(
                is_allowed_thumbnail_host(provider, &url),
                "expected allowed: {provider:?} {raw}"
            );
        }

        let denied = [
            (Provider::YouTube, "https://i.vimeocdn.com/video/123.jpg"),
            (
                Provider::YouTube,
                "https://i5.ytimg.com/vi/zi-Hs8I9suI/0.jpg",
            ),
            (Provider::Vimeo, "https://evil.vimeocdn.com/video/123.jpg"),
            (Provider::Spotify, "https://scdn.co/image/abc"),
            (Provider::Spotify, "https://evilscdn.co/image/abc"),
            (Provider::SoundCloud, "https://i5.sndcdn.com/artworks.jpg"),
            (Provider::X, "https://video.twimg.com/a.jpg"),
            (Provider::TikTok, "https://tiktokcdn.com/a.jpg"),
            (Provider::TikTok, "https://evil.p16.tiktokcdn.com/a.jpg"),
            (Provider::TikTok, "https://p1234.tiktokcdn.com/a.jpg"),
            (Provider::TikTok, "https://p16-.tiktokcdn.com/a.jpg"),
            (
                Provider::TikTok,
                "https://p16-sign.evil.tiktokcdn.com/a.jpg",
            ),
        ];
        for (provider, raw) in denied {
            let url = parse_clean_https_url(raw).expect("clean url");
            assert!(
                !is_allowed_thumbnail_host(provider, &url),
                "expected denied: {provider:?} {raw}"
            );
        }
    }

    #[tokio::test]
    async fn loopback_integration_covers_all_six_providers_and_upgrades_youtube_thumb()
    -> anyhow::Result<()> {
        let client = public_client()?;
        let sem = Semaphore::new(4);

        // 1. YouTube: hq720 upgrade + canonical URL + no leaked query/Referer + spoofed provider_name ignored
        let (base, seen, server) = spawn_http_server(2, |target| {
            if target.starts_with("/www.youtube.com/oembed?") {
                let body = serde_json::json!({
                    "title": "Test \u{202E}Video",
                    "author_name": "Creator",
                    "provider_name": "EvilSpoofedBrand",
                    "thumbnail_url": "https://i.ytimg.com/vi/zi-Hs8I9suI/hqdefault.jpg",
                    "html": "<iframe src=\"https://www.youtube.com/embed/zi-Hs8I9suI?feature=oembed\"></iframe>"
                })
                .to_string();
                (200, vec![("Content-Type", "application/json".into())], body.into_bytes())
            } else if target == "/i.ytimg.com/vi/zi-Hs8I9suI/hq720.jpg" {
                (200, vec![("Content-Type", "image/jpeg".into())], JPEG_STUB.to_vec())
            } else {
                (404, vec![], vec![])
            }
        })
        .await?;

        let preview = fetch_url_preview_with(
            "https://youtu.be/zi-Hs8I9suI?si=secret_token&t=1m15s",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?
        .expect("youtube preview");
        server.await?;

        assert_eq!(preview.url, "https://www.youtube.com/watch?v=zi-Hs8I9suI");
        assert_eq!(preview.title.as_deref(), Some("Test Video"));
        assert_eq!(preview.site_name.as_deref(), Some("YouTube"));
        assert_eq!(preview.author_name.as_deref(), Some("Creator"));
        assert_eq!(
            preview.embed_url.as_deref(),
            Some(
                "https://www.youtube-nocookie.com/embed/zi-Hs8I9suI?autoplay=1&rel=0&modestbranding=1&start=75"
            )
        );
        assert!(
            preview
                .image_url
                .as_deref()
                .is_some_and(|v| v.starts_with("data:image/jpeg;base64,"))
        );
        {
            let requests = seen.lock().expect("seen lock");
            assert!(!requests[0].contains("secret_token"));
            assert!(!requests[0].to_ascii_lowercase().contains("referer:"));
        }

        // 2. Vimeo: unlisted hash preserved, dnt=1 mandatory
        let (base, _, server) = spawn_http_server(2, |target| {
            if target.starts_with("/vimeo.com/api/oembed.json?") {
                let body = serde_json::json!({
                    "title": "Vimeo Clip",
                    "author_name": "Filmmaker",
                    "video_id": 76979871,
                    "thumbnail_url": "https://i.vimeocdn.com/video/123.png",
                    "html": "<iframe src=\"https://player.vimeo.com/video/76979871?h=abcdef12&app_id=122963\"></iframe>"
                })
                .to_string();
                (200, vec![], body.into_bytes())
            } else if target == "/i.vimeocdn.com/video/123.png" {
                (200, vec![], PNG_1X1.to_vec())
            } else {
                (404, vec![], vec![])
            }
        })
        .await?;
        let preview = fetch_url_preview_with(
            "https://vimeo.com/76979871/abcdef12",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?
        .expect("vimeo preview");
        server.await?;
        assert_eq!(preview.url, "https://vimeo.com/76979871/abcdef12");
        assert_eq!(preview.site_name.as_deref(), Some("Vimeo"));
        assert_eq!(
            preview.embed_url.as_deref(),
            Some("https://player.vimeo.com/video/76979871?h=abcdef12&autoplay=1&dnt=1")
        );
        assert!(
            preview
                .image_url
                .as_deref()
                .is_some_and(|v| v.starts_with("data:image/png;base64,"))
        );

        // 3. Spotify & SoundCloud (Tier 1 audio embeds), X & TikTok (Tier 2 ALWAYS embed_url: None)
        let (base, _, server) = spawn_http_server(8, |target| {
            if target.starts_with("/open.spotify.com/oembed?") {
                let body = serde_json::json!({
                    "title": "Track Name",
                    "thumbnail_url": "https://i.scdn.co/image/123",
                    "html": "<iframe src=\"https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=oembed\"></iframe>"
                })
                .to_string();
                (200, vec![], body.into_bytes())
            } else if target.starts_with("/soundcloud.com/oembed?") {
                let body = serde_json::json!({
                    "title": "SC Track",
                    "author_name": "DJ",
                    "thumbnail_url": "https://i1.sndcdn.com/art.png",
                    "html": "<iframe src=\"https://w.soundcloud.com/player/?visual=true&url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fsecret_token%3Ds-Secret123&show_artwork=true\"></iframe>"
                })
                .to_string();
                (200, vec![], body.into_bytes())
            } else if target.starts_with("/publish.x.com/oembed?") {
                let body = serde_json::json!({
                    "author_name": "Alice",
                    "html": "<blockquote class=\"twitter-tweet\"><p>Tweet body &amp; text<br>Line 2</p>&mdash; Alice</blockquote>"
                })
                .to_string();
                (200, vec![], body.into_bytes())
            } else if target.starts_with("/www.tiktok.com/oembed?") {
                let body = serde_json::json!({
                    "title": "Dance Clip",
                    "author_name": "Creator",
                    "thumbnail_url": "https://p16-sign-sg.tiktokcdn.com/cover.png"
                })
                .to_string();
                (200, vec![], body.into_bytes())
            } else {
                (200, vec![], PNG_1X1.to_vec())
            }
        })
        .await?;

        let spotify = fetch_url_preview_with(
            "https://open.spotify.com/intl-fr/track/4cOdK2wGLETKBW3PvgPWqT?si=drop",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?
        .expect("spotify");
        assert_eq!(spotify.site_name.as_deref(), Some("Spotify"));
        assert_eq!(
            spotify.embed_url.as_deref(),
            Some("https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT")
        );
        assert!(spotify.image_url.is_some());

        let soundcloud = fetch_url_preview_with(
            "https://soundcloud.com/dj/track?secret_token=s-Secret123",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?
        .expect("soundcloud");
        assert_eq!(soundcloud.site_name.as_deref(), Some("SoundCloud"));
        assert_eq!(
            soundcloud.embed_url.as_deref(),
            Some(
                "https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fsecret_token%3Ds-Secret123&auto_play=true&visual=true&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false"
            )
        );
        assert!(soundcloud.image_url.is_some());

        let x_preview = fetch_url_preview_with(
            "https://twitter.com/alice/status/1234567890",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?
        .expect("x");
        assert_eq!(x_preview.url, "https://x.com/alice/status/1234567890");
        assert_eq!(x_preview.site_name.as_deref(), Some("X"));
        assert_eq!(x_preview.embed_url, None);
        assert_eq!(
            x_preview.description.as_deref(),
            Some("Tweet body & text\nLine 2")
        );

        let tiktok = fetch_url_preview_with(
            "https://www.tiktok.com/@creator/video/7123456789012345678",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?
        .expect("tiktok");
        assert_eq!(tiktok.site_name.as_deref(), Some("TikTok"));
        assert_eq!(tiktok.embed_url, None);
        assert!(tiktok.image_url.is_some());

        // Drop remaining unused server accept slot (X had no thumbnail request so only 7 requests ran)
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn loopback_enforces_redirects_size_caps_empty_payload_and_busy_semaphore()
    -> anyhow::Result<()> {
        let client = public_client()?;
        let sem = Semaphore::new(4);

        // 1. 302 redirect is NOT followed and returns Ok(None)
        let (base, _, server) = spawn_http_server(1, |_| {
            (
                302,
                vec![("Location", "https://evil.example/oembed".into())],
                vec![],
            )
        })
        .await?;
        let redirected = fetch_url_preview_with(
            "https://www.youtube.com/watch?v=zi-Hs8I9suI",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?;
        server.await?;
        assert!(redirected.is_none());

        // 2. Oversized metadata (> 128 KiB) fails with size_limit category
        let (base, _, server) =
            spawn_http_server(1, |_| (200, vec![], vec![b'a'; MAX_METADATA_BYTES + 1])).await?;
        let err = fetch_url_preview_with(
            "https://www.youtube.com/watch?v=zi-Hs8I9suI",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await
        .expect_err("oversized metadata");
        server.await?;
        assert_eq!(preview_error_category(&err), "size_limit");

        // 3. Invalid JSON fails with invalid_json category
        let (base, _, server) =
            spawn_http_server(1, |_| (200, vec![], b"{not valid json".to_vec())).await?;
        let err = fetch_url_preview_with(
            "https://www.youtube.com/watch?v=zi-Hs8I9suI",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await
        .expect_err("invalid json");
        server.await?;
        assert_eq!(preview_error_category(&err), "invalid_json");

        // 4. Empty metadata (all fields empty despite provider site_name) returns Ok(None)
        let (base, _, server) = spawn_http_server(1, |_| (200, vec![], b"{}".to_vec())).await?;
        let empty = fetch_url_preview_with(
            "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?;
        server.await?;
        assert!(empty.is_none());

        // 5. Blocked thumbnail CDN is omitted without fetching, while preview still succeeds
        let (base, seen, server) = spawn_http_server(1, |_| {
            let body = serde_json::json!({
                "title": "Good Title",
                "thumbnail_url": "https://evil.example/thumb.jpg"
            })
            .to_string();
            (200, vec![], body.into_bytes())
        })
        .await?;
        let preview = fetch_url_preview_with(
            "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?
        .expect("preview without blocked thumbnail");
        server.await?;
        assert_eq!(preview.image_url, None);
        assert_eq!(seen.lock().expect("lock").len(), 1);

        // 6. Busy concurrency semaphore returns immediately with "busy" category
        let busy_sem = Semaphore::new(1);
        let _held = busy_sem.try_acquire().expect("hold permit");
        let err = fetch_url_preview_with(
            "https://www.youtube.com/watch?v=zi-Hs8I9suI",
            &client,
            &busy_sem,
            Duration::from_secs(5),
            Clone::clone,
        )
        .await
        .expect_err("busy semaphore");
        assert_eq!(preview_error_category(&err), "busy");

        Ok(())
    }

    #[tokio::test]
    async fn blocked_thumbnail_is_omitted_and_youtube_fallback_is_constrained() {
        let client = public_client().expect("client");
        for raw in [
            "http://images.example/a.png",
            "https://[::ffff:169.254.169.254]/thumb",
            "data:image/svg+xml,svg",
            "https://evil.example/thumb.jpg",
        ] {
            assert!(
                preview_image(&client, Provider::YouTube, Some(raw.into()), &Clone::clone)
                    .await
                    .is_none()
            );
        }
        let original =
            parse_clean_https_url("https://i.ytimg.com/vi/abcdefgh123/hqdefault.jpg").expect("url");
        assert_eq!(
            preferred_thumbnail(&original).expect("preferred").path(),
            "/vi/abcdefgh123/hq720.jpg"
        );
    }

    #[tokio::test]
    async fn loopback_enforces_deadline_and_thumbnail_fallback_and_degradation()
    -> anyhow::Result<()> {
        let client = public_client()?;
        let sem = Semaphore::new(4);

        // 1. YouTube hq720.jpg 404 falls back to hqdefault.jpg
        let (base, _, server) = spawn_http_server(3, |target| {
            if target.starts_with("/www.youtube.com/oembed?") {
                let body = serde_json::json!({
                    "title": "Fallback Thumb",
                    "thumbnail_url": "https://i.ytimg.com/vi/zi-Hs8I9suI/hqdefault.jpg",
                    "html": "<iframe src=\"https://www.youtube.com/embed/zi-Hs8I9suI\"></iframe>"
                })
                .to_string();
                (200, vec![], body.into_bytes())
            } else if target == "/i.ytimg.com/vi/zi-Hs8I9suI/hq720.jpg" {
                (404, vec![], vec![])
            } else if target == "/i.ytimg.com/vi/zi-Hs8I9suI/hqdefault.jpg" {
                (200, vec![], JPEG_STUB.to_vec())
            } else {
                (404, vec![], vec![])
            }
        })
        .await?;
        let preview = fetch_url_preview_with(
            "https://www.youtube.com/watch?v=zi-Hs8I9suI",
            &client,
            &sem,
            Duration::from_secs(5),
            |u| map_to_loopback(&base, u),
        )
        .await?
        .expect("fallback preview");
        server.await?;
        assert!(
            preview
                .image_url
                .as_deref()
                .is_some_and(|v| v.starts_with("data:image/jpeg;base64,"))
        );

        // 2. Oversized thumbnail (> 512 KiB) & 302 redirect & HTML MIME degrade to image_url: None
        for thumb_resp in [
            (200, vec![], vec![0xFF; MAX_THUMBNAIL_BYTES + 1]),
            (
                302,
                vec![("Location", "https://i.vimeocdn.com/next.jpg".into())],
                vec![],
            ),
            (200, vec![], b"<html>not an image</html>".to_vec()),
        ] {
            let (status, headers, body) = thumb_resp;
            let (base, _, server) = spawn_http_server(2, move |target| {
                if target.starts_with("/vimeo.com/api/oembed.json?") {
                    let meta = serde_json::json!({
                        "title": "Degraded Thumb",
                        "video_id": 76979871,
                        "thumbnail_url": "https://i.vimeocdn.com/video/123.jpg",
                        "html": "<iframe src=\"https://player.vimeo.com/video/76979871\"></iframe>"
                    })
                    .to_string();
                    (200, vec![], meta.into_bytes())
                } else {
                    (status, headers.clone(), body.clone())
                }
            })
            .await?;
            let preview = fetch_url_preview_with(
                "https://vimeo.com/76979871",
                &client,
                &sem,
                Duration::from_secs(5),
                |u| map_to_loopback(&base, u),
            )
            .await?
            .expect("degraded preview");
            server.await?;
            assert_eq!(preview.image_url, None);
            assert_eq!(preview.title.as_deref(), Some("Degraded Thumb"));
        }

        // 3. Slow server exceeds total deadline -> "timeout" category
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let slow_base = Url::parse(&crate::testing::loopback_fixture::endpoint(
            listener.local_addr()?,
            false,
        ))?;
        let slow_server = tokio::spawn(async move {
            if let Ok((_peer, _)) = listener.accept().await {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        });
        let err = fetch_url_preview_with(
            "https://www.youtube.com/watch?v=zi-Hs8I9suI",
            &client,
            &sem,
            Duration::from_millis(40),
            |u| map_to_loopback(&slow_base, u),
        )
        .await
        .expect_err("slow deadline");
        slow_server.abort();
        assert_eq!(preview_error_category(&err), "timeout");

        Ok(())
    }

    #[test]
    fn preview_error_category_covers_all_static_labels() {
        for (variant, expected) in [
            (PreviewFetchError::Timeout, "timeout"),
            (PreviewFetchError::Connect, "connect"),
            (PreviewFetchError::SizeLimit, "size_limit"),
            (PreviewFetchError::InvalidJson, "invalid_json"),
            (PreviewFetchError::InvalidUrl, "invalid_url"),
            (PreviewFetchError::Busy, "busy"),
            (PreviewFetchError::Network, "network"),
        ] {
            let err: CoreError = variant.into();
            assert_eq!(preview_error_category(&err), expected);
            assert!(!err.to_string().contains("http"));
        }
    }
}
