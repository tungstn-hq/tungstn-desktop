use std::{
    io,
    net::{IpAddr, SocketAddr},
    sync::{Arc, OnceLock},
    time::Duration,
};

use parking_lot::Mutex;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use url::{Host, Origin, Url};

use crate::error::{CoreError, Result};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MEDIA_STREAM_READ_TIMEOUT: Duration = Duration::from_secs(30);
const POOL_MAX_IDLE_PER_HOST: usize = 4;
const MAX_CACHED_MEDIA_STREAM_CLIENTS: usize = 16;

/// Minimum free disk space reserved on the download staging volume (1 GiB).
pub(crate) const FREE_DISK_RESERVE_BYTES: u64 = 1024 * 1024 * 1024;
/// Hard ceiling for streaming downloads when the server omits `Content-Length` (4 GiB).
pub(crate) const MAX_UNKNOWN_LENGTH_DOWNLOAD_BYTES: u64 = 4 * 1024 * 1024 * 1024;

const MEDIA_DOWNLOAD_PREFIXES: &[&str] = &[
    "/_matrix/client/v1/media/download/",
    "/_matrix/client/unstable/org.matrix.msc3916/media/download/",
    "/_matrix/media/v3/download/",
    "/_matrix/media/r0/download/",
];

pub(crate) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            a == 0
                || ip.is_loopback()
                || ip.is_private()
                || ip.is_link_local()
                || ip.is_multicast()
                || ip.is_documentation()
                || a >= 240
                || (a == 100 && (64..128).contains(&b))
                || (a == 198 && matches!(b, 18 | 19))
                || (a == 192 && ((b == 0 && c == 0) || (b == 88 && c == 99)))
        }
        IpAddr::V6(ip) => {
            // Only global unicast. Exclude special-purpose transition and
            // documentation prefixes, including 6to4's embedded IPv4 target.
            let [a, b, ..] = ip.segments();
            (a & 0xe000) != 0x2000
                || a == 0x2002
                || (a == 0x2001 && (b < 0x0200 || b == 0x0db8))
                || (a == 0x3fff && b < 0x1000)
        }
    }
}

fn blocked_name(name: &str) -> bool {
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    name.is_empty()
        || !name.contains('.')
        || name == "home.arpa"
        || name.ends_with(".home.arpa")
        || name.ends_with(".localhost")
        || name.ends_with(".local")
        || name.ends_with(".internal")
}

pub(crate) fn validate_public_url(url: &Url, scheme: &str) -> Result<()> {
    let valid_host = match url.host() {
        Some(Host::Ipv4(ip)) => !is_blocked_ip(ip.into()),
        Some(Host::Ipv6(ip)) => !is_blocked_ip(ip.into()),
        Some(Host::Domain(domain)) => !blocked_name(domain),
        None => false,
    };
    if !valid_host
        || url.scheme() != scheme
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(CoreError::Network(
            "A public, secure endpoint is required".into(),
        ));
    }
    Ok(())
}

fn public_addresses(addresses: impl Iterator<Item = SocketAddr>) -> io::Result<Vec<SocketAddr>> {
    let addresses: Vec<_> = addresses.collect();
    if addresses.is_empty() || addresses.iter().any(|address| is_blocked_ip(address.ip())) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Endpoint has a non-public address",
        ));
    }
    Ok(addresses)
}

async fn resolve_public(name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
    if blocked_name(name) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Local host name",
        ));
    }
    #[expect(
        clippy::disallowed_methods,
        reason = "Centralized SSRF DNS validation wrapper; all answers are filtered by public_addresses() before use"
    )]
    let addresses =
        tokio::time::timeout(REQUEST_TIMEOUT, tokio::net::lookup_host((name, port))).await??;
    public_addresses(addresses)
}

struct PublicResolver;

impl Resolve for PublicResolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses = resolve_public(name.as_str(), 0).await?;
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

/// Pin transports opened outside reqwest to the exact validated socket addresses.
pub(crate) async fn public_socket_addresses(url: &Url) -> Result<Vec<SocketAddr>> {
    let port = url
        .port_or_known_default()
        .ok_or_else(|| CoreError::Network("Missing endpoint port".into()))?;
    match url.host() {
        Some(Host::Domain(domain)) => Ok(resolve_public(domain, port).await?),
        Some(Host::Ipv4(ip)) if !is_blocked_ip(ip.into()) => {
            Ok(vec![SocketAddr::new(ip.into(), port)])
        }
        Some(Host::Ipv6(ip)) if !is_blocked_ip(ip.into()) => {
            Ok(vec![SocketAddr::new(ip.into(), port)])
        }
        _ => Err(CoreError::Network("A public endpoint is required".into())),
    }
}

pub(crate) async fn validate_public_dns(url: &Url) -> Result<()> {
    public_socket_addresses(url).await.map(|_| ())
}

/// SDK-created OAuth, rendezvous and discovery URLs also pass through this hook.
/// It runs before Hyper's IP-literal fast path and before handing decoded bodies
/// to SDK consumers that collect the response into memory.
fn request_body_policy(url: &Url) -> Option<usize> {
    #[cfg(any(test, feature = "loopback-test-fixtures"))]
    let fixture = crate::testing::loopback_fixture::allows(url);
    #[cfg(not(any(test, feature = "loopback-test-fixtures")))]
    let fixture = false;
    if !fixture && validate_public_url(url, "https").is_err() {
        return None;
    }
    let path = url.path();
    let limit = if path.contains("/_matrix/media/") || path.contains("/_matrix/client/v1/media/") {
        64 * 1024 * 1024
    } else if path.contains("/.well-known/")
        || path.contains("/auth_metadata")
        || path.ends_with("/login")
        || path.ends_with("/versions")
    {
        1024 * 1024
    } else {
        32 * 1024 * 1024
    };
    Some(limit)
}

fn base_public_client_builder() -> reqwest::ClientBuilder {
    #[expect(
        clippy::disallowed_methods,
        reason = "Centralized SSRF-hardened reqwest client constructor enforcing HTTPS, PublicResolver, no-proxy, and redirect::Policy::none()"
    )]
    let builder = reqwest::Client::builder();
    // Each allowed mock origin is separately registered by its fixture.
    #[cfg(any(test, feature = "loopback-test-fixtures"))]
    let builder = builder.resolve("localhost", SocketAddr::from(([127, 0, 0, 1], 0)));
    builder
        .https_only(!cfg!(any(test, feature = "loopback-test-fixtures")))
        .tls_version_min(reqwest::tls::Version::TLS_1_2)
        .no_proxy()
        .referer(false)
        .dns_resolver(Arc::new(PublicResolver))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .pool_max_idle_per_host(POOL_MAX_IDLE_PER_HOST)
}

pub(crate) fn public_client_builder() -> reqwest::ClientBuilder {
    base_public_client_builder()
        .request_body_policy(request_body_policy)
        .timeout(REQUEST_TIMEOUT)
}

fn is_allowed_public_or_fixture_url(url: &Url) -> bool {
    #[cfg(any(test, feature = "loopback-test-fixtures"))]
    let fixture = crate::testing::loopback_fixture::allows(url);
    #[cfg(not(any(test, feature = "loopback-test-fixtures")))]
    let fixture = false;
    fixture || validate_public_url(url, "https").is_ok()
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct NormalizedHomeserver {
    origin: Origin,
    base_path: String,
}

fn normalize_homeserver(homeserver: &Url) -> Option<NormalizedHomeserver> {
    if !homeserver.username().is_empty()
        || homeserver.password().is_some()
        || homeserver.query().is_some()
        || homeserver.fragment().is_some()
        || !is_allowed_public_or_fixture_url(homeserver)
    {
        return None;
    }
    let origin = homeserver.origin();
    if !origin.is_tuple() {
        return None;
    }
    let base_path = homeserver.path().trim_end_matches('/').to_owned();
    Some(NormalizedHomeserver { origin, base_path })
}

fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn is_safe_media_path_segment(segment: &str) -> bool {
    if segment.is_empty() || segment == "." || segment == ".." {
        return false;
    }
    let bytes = segment.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        let byte = bytes[idx];
        if byte == b'/' || byte == b'\\' || byte <= 0x1f || byte == 0x7f {
            return false;
        }
        if byte == b'%' {
            let Some(&hi) = bytes.get(idx + 1) else {
                return false;
            };
            let Some(&lo) = bytes.get(idx + 2) else {
                return false;
            };
            let Some(hi) = decode_hex_nibble(hi) else {
                return false;
            };
            let Some(lo) = decode_hex_nibble(lo) else {
                return false;
            };
            let value = (hi << 4) | lo;
            if value == b'/' || value == b'\\' || value <= 0x1f || value == 0x7f {
                return false;
            }
            decoded.push(value);
            idx += 3;
        } else {
            decoded.push(byte);
            idx += 1;
        }
    }
    !decoded.is_empty() && decoded.as_slice() != b"." && decoded.as_slice() != b".."
}

fn is_allowed_media_query(query: Option<&str>) -> bool {
    let Some(query) = query else {
        return true;
    };
    if query.is_empty() {
        return false;
    }
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            return false;
        };
        if value.is_empty() || !matches!(key, "allow_remote" | "timeout_ms") {
            return false;
        }
    }
    true
}

fn media_stream_policy_matches(expected: &NormalizedHomeserver, url: &Url) -> bool {
    if !is_allowed_public_or_fixture_url(url)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.origin() != expected.origin
        || !is_allowed_media_query(url.query())
    {
        return false;
    }
    let rel_path = if expected.base_path.is_empty() {
        url.path()
    } else {
        let Some(rest) = url.path().strip_prefix(expected.base_path.as_str()) else {
            return false;
        };
        if !rest.starts_with('/') {
            return false;
        }
        rest
    };
    let Some(remainder) = MEDIA_DOWNLOAD_PREFIXES
        .iter()
        .find_map(|prefix| rel_path.strip_prefix(prefix))
    else {
        return false;
    };
    let Some((server, media_id)) = remainder.split_once('/') else {
        return false;
    };
    if media_id.contains('/') {
        return false;
    }
    is_safe_media_path_segment(server) && is_safe_media_path_segment(media_id)
}

fn make_media_stream_body_policy(
    homeserver: &Url,
) -> impl Fn(&Url) -> Option<usize> + Send + Sync + 'static {
    let expected = normalize_homeserver(homeserver);
    move |url: &Url| {
        let expected = expected.as_ref()?;
        media_stream_policy_matches(expected, url).then_some(usize::MAX)
    }
}

/// Build an SSRF-hardened streaming media HTTP client pinned strictly to `homeserver`'s
/// origin, optional subpath prefix, and Matrix media download endpoints, with automatic
/// decompression disabled, unpooled idle connections, and a per-frame resettable read timeout.
pub(crate) fn media_stream_client_builder(homeserver: &Url) -> reqwest::ClientBuilder {
    base_public_client_builder()
        .request_body_policy(make_media_stream_body_policy(homeserver))
        .pool_max_idle_per_host(0)
        .no_gzip()
        .no_brotli()
        .no_zstd()
        .no_deflate()
        .read_timeout(MEDIA_STREAM_READ_TIMEOUT)
}

fn media_stream_client_cache() -> &'static Mutex<Vec<(NormalizedHomeserver, reqwest::Client)>> {
    static CACHE: OnceLock<Mutex<Vec<(NormalizedHomeserver, reqwest::Client)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

/// Return a cached streaming media client scoped to `homeserver`'s normalized origin + base path.
pub(crate) fn media_stream_client(homeserver: &Url) -> Result<reqwest::Client> {
    let key = normalize_homeserver(homeserver)
        .ok_or_else(|| CoreError::Network("A public, secure endpoint is required".into()))?;
    {
        let mut cache = media_stream_client_cache().lock();
        if let Some(pos) = cache.iter().position(|(cached_key, _)| *cached_key == key) {
            let entry = cache.remove(pos);
            let client = entry.1.clone();
            cache.push(entry);
            return Ok(client);
        }
    }

    let built = media_stream_client_builder(homeserver).build()?;
    let mut cache = media_stream_client_cache().lock();
    if let Some(pos) = cache.iter().position(|(cached_key, _)| *cached_key == key) {
        let entry = cache.remove(pos);
        let client = entry.1.clone();
        cache.push(entry);
        return Ok(client);
    }
    if cache.len() >= MAX_CACHED_MEDIA_STREAM_CLIENTS {
        cache.remove(0);
    }
    cache.push((key, built.clone()));
    Ok(built)
}

pub(crate) fn public_client() -> Result<reqwest::Client> {
    Ok(public_client_builder().build()?)
}

pub(crate) async fn read_limited(mut response: reqwest::Response, max: usize) -> Result<Vec<u8>> {
    let too_large = || CoreError::Network("Endpoint response exceeds the size limit".into());
    if response
        .content_length()
        .is_some_and(|length| length > max as u64)
    {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > max - bytes.len() {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sdk_transport_checks_generated_urls_before_connecting() {
        let client = public_client().expect("guarded client");
        for target in [
            "https://[::1]/",
            "https://[::ffff:127.0.0.1]/",
            "http://example.org/",
        ] {
            let err = client
                .get(target)
                .send()
                .await
                .expect_err("endpoint blocked before dispatch");
            assert!(err.is_builder(), "{target}");
        }
    }

    #[tokio::test]
    async fn sdk_body_collection_enforces_the_limit_for_chunked_responses() -> anyhow::Result<()> {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = Url::parse(&crate::testing::loopback_fixture::endpoint(
            listener.local_addr()?,
            false,
        ))?;
        let server = tokio::spawn(async move {
            let (mut peer, _) = listener.accept().await?;
            let mut request = [0; 2048];
            let _read = peer.read(&mut request).await?;
            peer.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n").await
        });
        let client = public_client_builder()
            .request_body_policy(|url| request_body_policy(url).map(|_| 3))
            .build()?;
        assert!(client.get(url).send().await?.bytes().await.is_err());
        server.await??;
        Ok(())
    }

    #[tokio::test]
    async fn streaming_limit_applies_without_a_content_length() {
        let chunks = futures_util::stream::iter([
            Ok::<_, io::Error>(b"ab".as_slice()),
            Ok(b"cd".as_slice()),
        ]);
        let response =
            matrix_sdk::ruma::exports::http::Response::new(reqwest::Body::wrap_stream(chunks));
        assert!(read_limited(response.into(), 3).await.is_err());
        let response = matrix_sdk::ruma::exports::http::Response::new("abc");
        assert_eq!(
            read_limited(response.into(), 3)
                .await
                .expect("within limit"),
            b"abc"
        );
    }

    #[test]
    fn rejects_mixed_dns_answers_and_restricted_addresses() {
        let public = SocketAddr::from(([8, 8, 8, 8], 443));
        assert!(public_addresses([public].into_iter()).is_ok());
        for address in [
            "0.1.2.3",
            "127.0.0.1",
            "10.3.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fe80::abcd",
            "fd00::2",
            "::ffff:127.0.0.1",
            "ff02::1",
            "2002:7f00:1::",
        ] {
            let restricted = SocketAddr::new(address.parse().expect("IP literal"), 443);
            assert!(
                public_addresses([public, restricted].into_iter()).is_err(),
                "{address}"
            );
        }
        assert!(public_addresses(std::iter::empty()).is_err());
    }

    #[test]
    fn validates_url_before_reqwest_can_skip_dns_for_literals() {
        for address in [
            "https://[::ffff:10.0.1.2]/",
            "https://127.0.0.1/",
            "https://localhost./",
            "https://a.localhost/",
            "https://a.LOCALHOST./",
            "https://printer.local/",
            "https://printer.LOCAL./",
            "https://metadata.internal/",
            "https://metadata.INTERNAL./",
            "https://home.arpa/",
            "https://HOME.ARPA./",
            "https://router.home.arpa/",
            "https://router.HOME.ARPA./",
            "http://example.org/",
            "https://user@example.org/",
        ] {
            assert!(
                validate_public_url(&Url::parse(address).expect("URL"), "https").is_err(),
                "{address}"
            );
        }
        for address in ["https://[2606:4700:4700::1111]/", "https://example.org/"] {
            assert!(validate_public_url(&Url::parse(address).expect("URL"), "https").is_ok());
        }
    }

    #[test]
    fn blocked_name_handles_mixed_case_and_reserved_local_suffixes() {
        for host in [
            "",
            ".",
            "localhost",
            "LOCALHOST.",
            "sub.LOCALHOST",
            "device.Local.",
            "service.INTERNAL",
            "home.arpa",
            "HOME.ARPA.",
            "gateway.home.arpa",
            "gateway.HOME.ARPA.",
        ] {
            assert!(blocked_name(host), "expected blocked: {host}");
        }
        for host in [
            "example.org",
            "not-home.arpa.example.org",
            "internal.example.org",
        ] {
            assert!(!blocked_name(host), "expected allowed: {host}");
        }
    }

    #[test]
    fn media_stream_policy_allows_four_ruma_prefixes_and_subpaths_and_fails_closed() {
        let root_hs = Url::parse("https://matrix.example.org/").expect("root homeserver");
        let root_policy = make_media_stream_body_policy(&root_hs);

        for allowed in [
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/abc123",
            "https://matrix.example.org/_matrix/client/unstable/org.matrix.msc3916/media/download/example.org/abc123",
            "https://matrix.example.org/_matrix/media/v3/download/example.org/abc123",
            "https://matrix.example.org/_matrix/media/r0/download/example.org/abc123",
            "https://matrix.example.org:443/_matrix/client/v1/media/download/other.example:8448/file_1.bin?allow_remote=true&timeout_ms=20000",
        ] {
            let url = Url::parse(allowed).expect("valid URL");
            assert_eq!(
                root_policy(&url),
                Some(usize::MAX),
                "expected allowed: {allowed}"
            );
        }

        for denied in [
            "https://evil.example/_matrix/client/v1/media/download/example.org/abc123",
            "https://evil.example/foo/_matrix/media/v3/download/example.org/abc123",
            "https://matrix.example.org/foo/_matrix/media/v3/download/example.org/abc123",
            "https://matrix.example.org/_matrix/client/v3/sync",
            "https://matrix.example.org/_matrix/media/v3/upload",
            "https://matrix.example.org/_matrix/client/v1/media/thumbnail/example.org/abc123",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/",
            "https://matrix.example.org/_matrix/client/v1/media/download//abc123",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/abc123/extra",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/%2e%2e",
            "https://matrix.example.org/_matrix/client/v1/media/download/%2E/abc123",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/a%2Fb",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/a%5Cb",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/a%00b",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/bad%2",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/abc123?token=secret",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/abc123?",
            "https://matrix.example.org/_matrix/client/v1/media/download/example.org/abc123#frag",
            "https://user@matrix.example.org/_matrix/client/v1/media/download/example.org/abc123",
            "http://matrix.example.org/_matrix/client/v1/media/download/example.org/abc123",
        ] {
            let url = Url::parse(denied).expect("valid URL");
            assert_eq!(root_policy(&url), None, "expected denied: {denied}");
        }

        // Subpath-hosted homeserver: requires exact subpath boundary.
        let subpath_hs = Url::parse("https://api.example.org/matrix/").expect("subpath homeserver");
        let subpath_policy = make_media_stream_body_policy(&subpath_hs);
        for allowed in [
            "https://api.example.org/matrix/_matrix/client/v1/media/download/example.org/id1",
            "https://api.example.org/matrix/_matrix/client/unstable/org.matrix.msc3916/media/download/example.org/id2",
            "https://api.example.org/matrix/_matrix/media/v3/download/example.org/id3",
            "https://api.example.org/matrix/_matrix/media/r0/download/example.org/id4",
        ] {
            let url = Url::parse(allowed).expect("valid URL");
            assert_eq!(
                subpath_policy(&url),
                Some(usize::MAX),
                "expected subpath allowed: {allowed}"
            );
        }
        for denied in [
            "https://api.example.org/_matrix/client/v1/media/download/example.org/id1",
            "https://api.example.org/matrix2/_matrix/client/v1/media/download/example.org/id1",
            "https://evil.example/matrix/_matrix/client/v1/media/download/example.org/id1",
            "https://api.example.org/matrix/extra/_matrix/media/v3/download/example.org/id1",
        ] {
            let url = Url::parse(denied).expect("valid URL");
            assert_eq!(
                subpath_policy(&url),
                None,
                "expected subpath denied: {denied}"
            );
        }
    }

    #[tokio::test]
    async fn media_stream_client_allows_usize_max_and_disables_auto_gzip_decompression()
    -> anyhow::Result<()> {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base_str = crate::testing::loopback_fixture::endpoint(listener.local_addr()?, false);
        let homeserver = Url::parse(&format!("{base_str}/matrix/"))?;

        let raw_payload = b"not-actually-gzip-bytes-must-not-decompress";
        let server = tokio::spawn(async move {
            let (mut peer, _) = listener.accept().await?;
            let mut request = [0u8; 2048];
            let _ = peer.read(&mut request).await?;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                raw_payload.len()
            );
            peer.write_all(header.as_bytes()).await?;
            peer.write_all(raw_payload).await
        });

        let client = media_stream_client(&homeserver)?;
        // Non-media URL on the same homeserver must be blocked before connect.
        let blocked = client
            .get(format!("{base_str}/matrix/_matrix/client/v3/sync"))
            .send()
            .await
            .expect_err("non-media endpoint must be rejected");
        assert!(blocked.is_builder());

        // Matching media download URL succeeds with usize::MAX Limited wrapper and raw bytes.
        let resp = client
            .get(format!(
                "{base_str}/matrix/_matrix/client/v1/media/download/example.org/test_gzip"
            ))
            .send()
            .await?;
        assert_eq!(
            resp.headers()
                .get(reqwest::header::CONTENT_ENCODING)
                .and_then(|v| v.to_str().ok()),
            Some("gzip")
        );
        let body = resp.bytes().await?;
        assert_eq!(body.as_ref(), raw_payload);

        server.await??;
        Ok(())
    }
}
