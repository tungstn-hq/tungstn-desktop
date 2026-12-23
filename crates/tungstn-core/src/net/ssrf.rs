use std::{
    io,
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use url::{Host, Url};

use crate::error::{CoreError, Result};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const POOL_MAX_IDLE_PER_HOST: usize = 4;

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

pub(crate) fn public_client_builder() -> reqwest::ClientBuilder {
    #[expect(
        clippy::disallowed_methods,
        reason = "Centralized SSRF-hardened reqwest client constructor enforcing HTTPS, PublicResolver, no-proxy, and redirect::Policy::none()"
    )]
    let builder = reqwest::Client::builder();
    // Each allowed mock origin is separately registered by its fixture.
    #[cfg(any(test, feature = "loopback-test-fixtures"))]
    let builder = builder.resolve("localhost", SocketAddr::from(([127, 0, 0, 1], 0)));
    builder
        .request_body_policy(request_body_policy)
        .https_only(!cfg!(any(test, feature = "loopback-test-fixtures")))
        .tls_version_min(reqwest::tls::Version::TLS_1_2)
        .no_proxy()
        .referer(false)
        .dns_resolver(Arc::new(PublicResolver))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .pool_max_idle_per_host(POOL_MAX_IDLE_PER_HOST)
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
}
