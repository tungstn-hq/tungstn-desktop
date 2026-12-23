use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::json;
use wiremock::{Mock, ResponseTemplate, matchers::path};

use super::*;
use crate::auth::test_support::{AuthenticationTestContext, accepted_local_url};

async fn delegate(server: &MatrixMockServer, target: &str) {
    Mock::given(path("/.well-known/matrix/client"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "m.homeserver": { "base_url": target }
        })))
        .expect(1)
        .mount(server.server())
        .await;
}

// Local HTTP is used only at this factory boundary to exercise the pinned SDK.
// Public Matrix-ID/hostname parsing always constructs HTTPS URLs.
#[tokio::test]
async fn sdk_discovery_delegates_before_capability_requests() -> Result<()> {
    let provider = MatrixMockServer::new().await;
    let api = MatrixMockServer::new().await;
    let endpoint = url::Url::parse(&accepted_local_url(&api))?;
    delegate(&provider, endpoint.as_str()).await;
    let client = SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::discovery(
            url::Url::parse(&accepted_local_url(&provider))?,
        ))
        .await?;
    assert_eq!(client.homeserver(), endpoint);
    assert!(
        api.server()
            .received_requests()
            .await
            .expect("recorded requests")
            .is_empty()
    );
    api.mock_versions().ok().expect(1).mount().await;
    Mock::given(path("/_matrix/client/v3/login"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"flows": [{"type": "m.login.password"}]})),
        )
        .expect(1)
        .mount(api.server())
        .await;
    let login = client.matrix_auth().get_login_types().await?;
    assert_eq!(login.flows.len(), 1);
    Ok(())
}

#[tokio::test]
async fn sdk_discovery_falls_back_to_the_entered_server() -> Result<()> {
    let server = MatrixMockServer::new().await;
    Mock::given(path("/.well-known/matrix/client"))
        .respond_with(ResponseTemplate::new(404))
        .expect(1)
        .mount(server.server())
        .await;
    server.mock_versions().ok().expect(1).mount().await;
    let endpoint = url::Url::parse(&accepted_local_url(&server))?;
    let client = SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::discovery(
            endpoint.clone(),
        ))
        .await?;
    assert_eq!(client.homeserver(), endpoint);
    Ok(())
}

#[tokio::test]
async fn discovery_rejects_delegated_targets_before_contacting_them() -> Result<()> {
    for target in [
        "http://example.org",
        "https://192.168.1.2",
        "https://[::1]",
        "https://user:secret@example.org",
        "https://example.org/?token=secret",
    ] {
        let server = MatrixMockServer::new().await;
        delegate(&server, target).await;
        let result = SdkAuthenticationClientFactory
            .build(AuthenticationClientBuildRequest::discovery(
                url::Url::parse(&accepted_local_url(&server))?,
            ))
            .await;
        assert!(
            matches!(
                result,
                Err(crate::error::CoreError::InvalidHomeserverUrl(_))
            ),
            "delegated target must be rejected"
        );
    }
    let server = MatrixMockServer::new().await;
    let blocked = MatrixMockServer::new().await;
    delegate(&server, &blocked.uri()).await;
    assert!(
        SdkAuthenticationClientFactory
            .build(AuthenticationClientBuildRequest::discovery(
                url::Url::parse(&accepted_local_url(&server))?
            ))
            .await
            .is_err()
    );
    assert!(
        blocked
            .server()
            .received_requests()
            .await
            .expect("recorded requests")
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn discovery_redirects_cannot_bypass_url_validation() -> Result<()> {
    let provider = MatrixMockServer::new().await;
    let blocked = MatrixMockServer::new().await;
    Mock::given(path("/.well-known/matrix/client"))
        .respond_with(
            ResponseTemplate::new(302)
                .insert_header("Location", format!("{}/well-known", blocked.uri())),
        )
        .mount(provider.server())
        .await;
    // The SDK may fall back to the original server after rejected discovery.
    provider.mock_versions().ok().mount().await;
    SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::discovery(
            url::Url::parse(&accepted_local_url(&provider))?,
        ))
        .await?;
    assert!(
        blocked
            .server()
            .received_requests()
            .await
            .expect("recorded requests")
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn explicit_override_never_follows_well_known_delegation() -> Result<()> {
    let server = MatrixMockServer::new().await;
    Mock::given(path("/.well-known/matrix/client"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(server.server())
        .await;
    // SDK refreshes its versions cache after the unsupported OAuth endpoint.
    server.mock_versions().ok().expect(2).mount().await;
    Mock::given(path("/_matrix/client/v3/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"flows": []})))
        .expect(1)
        .mount(server.server())
        .await;
    server
        .oauth()
        .mock_server_metadata()
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_json(json!({"errcode":"M_UNRECOGNIZED", "error":"unsupported"})),
        )
        .mount()
        .await;
    let context = AuthenticationTestContext::new()?;
    let endpoint = url::Url::parse(&accepted_local_url(&server))?;
    let info = context.manager.probe_homeserver(endpoint.as_str()).await?;
    assert_eq!(info.url, endpoint.as_str());
    assert!(info.server_name.is_none());
    assert!(info.login_hint.is_none());
    Ok(())
}
