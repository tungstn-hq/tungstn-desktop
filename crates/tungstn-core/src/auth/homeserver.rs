use crate::error::{HomeserverUrlError, Result};
use matrix_sdk::ruma::{ServerName, UserId};
use tungstn_ipc_types::{HomeserverInfo, OAuthCapabilities, SsoFlow};

use super::client_factory::AuthenticationClientBuildRequest;
use crate::client::ClientManager;

/// Validate a homeserver URL: enforce HTTPS and reject private/loopback IPs.
pub(crate) fn validate_homeserver_url(raw: &str) -> Result<url::Url> {
    let url = url::Url::parse(raw).map_err(HomeserverUrlError::from)?;

    #[cfg(any(test, feature = "loopback-test-fixtures"))]
    if crate::testing::loopback_fixture::allows(&url) {
        return Ok(url);
    }
    match url.scheme() {
        "https" => {}
        "http" => return Err(HomeserverUrlError::RemoteHttp.into()),
        other => {
            return Err(HomeserverUrlError::UnsupportedScheme {
                scheme: other.to_owned(),
            }
            .into());
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(HomeserverUrlError::UrlCredentialsOrParameters.into());
    }
    if crate::net::ssrf::validate_public_url(&url, "https").is_err() {
        return Err(match url.host() {
            Some(url::Host::Ipv4(_)) => HomeserverUrlError::PrivateOrLoopbackIpv4,
            Some(url::Host::Ipv6(_)) => HomeserverUrlError::LoopbackOrUnspecifiedIpv6,
            _ => HomeserverUrlError::NonPublicHost,
        }
        .into());
    }
    Ok(url)
}

pub(super) fn validate_homeserver_base_url(raw: &str) -> Result<url::Url> {
    let url = validate_homeserver_url(raw)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(HomeserverUrlError::UrlCredentialsOrParameters.into());
    }
    Ok(url)
}

struct HomeserverSelection {
    request: AuthenticationClientBuildRequest,
    server_name: Option<String>,
    login_hint: Option<String>,
}

impl HomeserverSelection {
    fn parse(input: &str) -> Result<Self> {
        let input = input.trim();
        if input.contains("://") {
            return Ok(Self {
                request: AuthenticationClientBuildRequest::in_memory(validate_homeserver_base_url(
                    input,
                )?),
                server_name: None,
                login_hint: None,
            });
        }

        let (server_name, login_hint) = if input.starts_with('@') {
            let user =
                UserId::parse(input).map_err(|_| HomeserverUrlError::InvalidAccountOrServer)?;
            (user.server_name().to_owned(), Some(user.to_string()))
        } else {
            if input.contains('@') {
                return Err(HomeserverUrlError::EmailNeedsServer.into());
            }
            let server =
                ServerName::parse(input).map_err(|_| HomeserverUrlError::InvalidAccountOrServer)?;
            (server, None)
        };
        let url = validate_homeserver_base_url(&format!("https://{server_name}"))?;
        Ok(Self {
            request: AuthenticationClientBuildRequest::discovery(url),
            server_name: Some(server_name.to_string()),
            login_hint,
        })
    }
}

impl ClientManager {
    /// Discover a Matrix ID/server name, or probe an explicit URL override.
    pub async fn probe_homeserver(&self, homeserver_url: &str) -> Result<HomeserverInfo> {
        let selection = HomeserverSelection::parse(homeserver_url)?;
        let client = self
            .authentication_client_factory
            .build(selection.request)
            .await?;

        // Discovery and explicit overrides return the exact endpoint used for
        // authentication. Validate delegation before fetching any capabilities.
        let resolved_url = validate_homeserver_base_url(client.homeserver().as_str())?;

        let oauth_metadata = client.oauth().server_metadata().await;
        let oauth = oauth_metadata.as_ref().ok()
            .filter(|metadata| metadata.registration_endpoint.is_some())
            .map(|metadata| OAuthCapabilities { supports_signup: metadata.prompt_values_supported.contains(
                &matrix_sdk::ruma::api::client::discovery::get_authorization_server_metadata::v1::Prompt::Create) });
        let login_types = client.matrix_auth().get_login_types().await;
        if oauth.is_none()
            && let Err(error) = oauth_metadata
            && !error.is_not_supported()
            && login_types
                .as_ref()
                .map_or(true, |types| types.flows.is_empty())
        {
            return Err(crate::error::CoreError::msg(
                "Unable to check this provider's sign-in methods. Please retry.",
            ));
        }
        let flows = match login_types {
            Ok(types) => types.flows,
            Err(_) if oauth.is_some() => Vec::new(),
            Err(error) => return Err(error.into()),
        };
        let mut supports_password = false;
        let mut supports_sso = false;
        let mut sso_oauth_aware_preferred = false;
        let mut sso_flows = Vec::new();

        for login_type in flows {
            match login_type {
                matrix_sdk::ruma::api::client::session::get_login_types::v3::LoginType::Password(_) => {
                    supports_password = true;
                }
                matrix_sdk::ruma::api::client::session::get_login_types::v3::LoginType::Sso(sso) => {
                    supports_sso = true;
                    sso_oauth_aware_preferred |= sso.oauth_aware_preferred;
                    for provider in sso.identity_providers {
                        sso_flows.push(SsoFlow {
                            id: provider.id,
                            name: provider.name,
                            icon_url: provider.icon.map(|u| u.to_string()),
                        });
                    }
                }
                _ => {}
            }
        }

        Ok(HomeserverInfo {
            url: resolved_url.to_string(),
            server_name: selection.server_name,
            login_hint: selection.login_hint,
            supports_password_login: supports_password,
            supports_sso,
            sso_oauth_aware_preferred,
            sso_flows,
            oauth,
            sliding_sync_available: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use matrix_sdk::test_utils::mocks::MatrixMockServer;
    use serde_json::json;
    use wiremock::{Mock, ResponseTemplate, matchers::path};

    use super::*;
    use crate::{
        auth::test_support::{
            AuthenticationTestContext, RecordingAuthenticationClientFactory, accepted_local_url,
        },
        error::{CoreError, HomeserverUrlError},
    };

    fn assert_single_request(
        factory: &RecordingAuthenticationClientFactory,
        homeserver_url: &url::Url,
    ) {
        assert_eq!(
            factory.requests(),
            vec![AuthenticationClientBuildRequest::in_memory(
                homeserver_url.clone()
            )]
        );
    }

    #[test]
    fn homeserver_validation_messages_are_stable() {
        let cases = [
            ("not a URL", "relative URL without a base"),
            ("http://example.org", "Use HTTPS for your server."),
            (
                "ftp://example.org",
                "Unsupported URL scheme: ftp. Only HTTPS is allowed.",
            ),
            (
                "https://192.168.1.2",
                "Connections to private/loopback IP addresses are not allowed.",
            ),
            (
                "https://[::1]",
                "Connections to loopback/unspecified IPv6 addresses are not allowed.",
            ),
        ];

        for (raw, expected) in cases {
            let error = validate_homeserver_url(raw).expect_err(raw);
            assert_eq!(error.to_string(), expected, "{raw}");
        }
    }

    #[test]
    fn homeserver_validation_failures_are_typed_and_preserve_parse_sources() {
        assert!(matches!(
            validate_homeserver_url("http://example.org"),
            Err(CoreError::InvalidHomeserverUrl(
                HomeserverUrlError::RemoteHttp
            ))
        ));
        assert!(matches!(
            validate_homeserver_url("ftp://example.org"),
            Err(CoreError::InvalidHomeserverUrl(
                HomeserverUrlError::UnsupportedScheme { ref scheme }
            )) if scheme == "ftp"
        ));
        assert!(matches!(
            validate_homeserver_url("https://192.168.1.2"),
            Err(CoreError::InvalidHomeserverUrl(
                HomeserverUrlError::PrivateOrLoopbackIpv4
            ))
        ));
        assert!(matches!(
            validate_homeserver_url("https://[::1]"),
            Err(CoreError::InvalidHomeserverUrl(
                HomeserverUrlError::LoopbackOrUnspecifiedIpv6
            ))
        ));

        let parse_error = validate_homeserver_url("not a URL").expect_err("invalid URL");
        assert!(matches!(
            &parse_error,
            CoreError::InvalidHomeserverUrl(HomeserverUrlError::Parse(_))
        ));
        let source = std::error::Error::source(&parse_error).expect("typed homeserver URL source");
        assert_eq!(source.to_string(), "relative URL without a base");
        assert!(
            source.source().is_some(),
            "the URL parser failure remains in the causal chain"
        );
    }

    #[tokio::test]
    async fn probe_requests_client_for_exact_homeserver_url() -> Result<()> {
        let server = MatrixMockServer::new().await;
        server
            .oauth()
            .mock_server_metadata()
            .respond_with(
                ResponseTemplate::new(404)
                    .set_body_json(json!({"errcode":"M_UNRECOGNIZED", "error":"unsupported"})),
            )
            .mount()
            .await;
        let homeserver_url = url::Url::parse(&accepted_local_url(&server))?;
        let client = matrix_sdk::Client::builder()
            .homeserver_url(&homeserver_url)
            .server_versions([matrix_sdk::ruma::api::MatrixVersion::V1_11])
            .build()
            .await?;
        Mock::given(path("/_matrix/client/v3/login"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "flows": [] })))
            .expect(1)
            .mount(server.server())
            .await;

        let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(client)));
        let context = AuthenticationTestContext::with_factory(factory.clone())?;

        let info = context
            .manager
            .probe_homeserver(homeserver_url.as_str())
            .await?;

        assert_eq!(info.url, homeserver_url.as_str());
        assert_single_request(&factory, &homeserver_url);

        Ok(())
    }

    #[test]
    fn account_and_server_entries_select_discovery_or_explicit_override() -> Result<()> {
        for (input, expected_url, expected_server, expected_user) in [
            (" example.org ", "https://example.org/", "example.org", None),
            (
                "example.org:8448",
                "https://example.org:8448/",
                "example.org:8448",
                None,
            ),
            (
                "@alice:example.org",
                "https://example.org/",
                "example.org",
                Some("@alice:example.org"),
            ),
            (
                "@alice:example.org:8448",
                "https://example.org:8448/",
                "example.org:8448",
                Some("@alice:example.org:8448"),
            ),
        ] {
            let selection = HomeserverSelection::parse(input)?;
            assert_eq!(
                selection.request,
                AuthenticationClientBuildRequest::discovery(url::Url::parse(expected_url)?)
            );
            assert_eq!(selection.server_name.as_deref(), Some(expected_server));
            assert_eq!(selection.login_hint.as_deref(), expected_user);
        }
        let selection = HomeserverSelection::parse(" https://api.example.org/matrix/ ")?;
        assert_eq!(
            selection.request,
            AuthenticationClientBuildRequest::in_memory(url::Url::parse(
                "https://api.example.org/matrix/"
            )?)
        );
        assert!(selection.server_name.is_none());
        assert!(selection.login_hint.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn invalid_account_entries_do_not_contact_a_server() -> Result<()> {
        let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
        let context = AuthenticationTestContext::with_factory(factory.clone())?;
        for input in [
            "",
            "not a server",
            "@alice",
            "alice@example.org",
            "192.168.1.2",
            "@alice:127.0.0.1",
            "https://user:pass@example.org",
            "https://example.org/?token=secret",
            "https://example.org/#fragment",
            "ftp://example.org",
            "http://example.org",
        ] {
            assert!(
                context.manager.probe_homeserver(input).await.is_err(),
                "invalid input: {input}"
            );
        }
        assert!(factory.requests().is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn matrix_id_probe_preserves_identity_and_returns_delegated_capabilities() -> Result<()> {
        let server = MatrixMockServer::new().await;
        let endpoint = url::Url::parse(&accepted_local_url(&server))?;
        let client = matrix_sdk::Client::builder()
            .homeserver_url(&endpoint)
            .server_versions([matrix_sdk::ruma::api::MatrixVersion::V1_11])
            .build()
            .await?;
        Mock::given(path("/_matrix/client/v3/login"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({ "flows": [{"type": "m.login.password"}, {"type": "m.login.sso"}] }),
            ))
            .expect(1)
            .mount(server.server())
            .await;
        let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(client)));
        let context = AuthenticationTestContext::with_factory(factory.clone())?;
        let info = context
            .manager
            .probe_homeserver("@alice:example.org")
            .await?;
        assert_eq!(info.url, endpoint.as_str());
        assert_eq!(info.server_name.as_deref(), Some("example.org"));
        assert_eq!(info.login_hint.as_deref(), Some("@alice:example.org"));
        assert!(info.supports_password_login);
        assert!(info.supports_sso);
        assert_eq!(
            factory.requests(),
            vec![AuthenticationClientBuildRequest::discovery(
                url::Url::parse("https://example.org")?
            )]
        );
        Ok(())
    }

    #[tokio::test]
    async fn probe_propagates_factory_construction_error_unchanged() -> Result<()> {
        let homeserver_url = url::Url::parse("https://example.org")?;
        let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Err(
            CoreError::msg("authentication client construction failed"),
        )));
        let context = AuthenticationTestContext::with_factory(factory.clone())?;

        let result = context
            .manager
            .probe_homeserver(homeserver_url.as_str())
            .await;

        let Err(error) = result else {
            panic!("factory construction failure must propagate");
        };
        assert_eq!(
            error.to_string(),
            "authentication client construction failed"
        );
        assert_single_request(&factory, &homeserver_url);

        Ok(())
    }

    #[tokio::test]
    async fn invalid_probe_url_is_rejected_before_client_construction() -> Result<()> {
        let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
        let context = AuthenticationTestContext::with_factory(factory.clone())?;

        let result = context.manager.probe_homeserver("http://example.org").await;

        let Err(error) = result else {
            panic!("remote HTTP homeserver URL must be rejected");
        };
        assert_eq!(error.to_string(), "Use HTTPS for your server.");
        assert!(factory.requests().is_empty());

        Ok(())
    }
}
