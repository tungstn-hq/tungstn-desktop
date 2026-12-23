use std::sync::Arc;

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::json;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{body_json, method, path},
};

use crate::{
    auth::{
        client_factory::AuthenticationClientBuildRequest,
        test_support::{
            AuthenticationTestContext, RecordingAuthenticationClientFactory, accepted_local_url,
        },
    },
    error::Result,
};

#[tokio::test]
async fn probe_homeserver_projects_password_and_sso_capabilities() -> Result<()> {
    let context = AuthenticationTestContext::new()?;
    let server = MatrixMockServer::new().await;
    let homeserver_url = accepted_local_url(&server);

    server
        .oauth()
        .mock_server_metadata()
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_json(json!({"errcode":"M_UNRECOGNIZED", "error":"unsupported"})),
        )
        .mount()
        .await;
    // SDK refreshes its versions cache after the unsupported OAuth endpoint.
    server.mock_versions().ok().expect(2).mount().await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "flows": [
                {
                    "type": "m.login.password"
                },
                {
                    "type": "m.login.sso",
                    "oauth_aware_preferred": true,
                    "identity_providers": [
                        {
                            "id": "oidc-gitlab",
                            "name": "GitLab",
                            "icon": "mxc://example.org/gitlab-icon"
                        },
                        {
                            "id": "company",
                            "name": "Company"
                        }
                    ]
                }
            ]
        })))
        .expect(1)
        .mount(server.server())
        .await;

    let info = context.manager.probe_homeserver(&homeserver_url).await?;

    assert_eq!(info.url, url::Url::parse(&homeserver_url)?.as_str());
    assert!(info.supports_password_login);
    assert!(info.supports_sso);
    assert!(info.sso_oauth_aware_preferred);
    assert!(!info.sliding_sync_available);
    assert_eq!(info.sso_flows.len(), 2);
    assert_eq!(info.sso_flows[0].id, "oidc-gitlab");
    assert_eq!(info.sso_flows[0].name, "GitLab");
    assert_eq!(
        info.sso_flows[0].icon_url.as_deref(),
        Some("mxc://example.org/gitlab-icon")
    );
    assert_eq!(info.sso_flows[1].id, "company");
    assert_eq!(info.sso_flows[1].name, "Company");
    assert_eq!(info.sso_flows[1].icon_url, None);

    Ok(())
}

#[tokio::test]
async fn password_reset_email_preserves_request_fields_and_response() -> Result<()> {
    let server = MatrixMockServer::new().await;
    let homeserver_url = url::Url::parse(&accepted_local_url(&server))?;
    let client = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(client)));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let submit_url = "https://identity.example.org/submit-token";

    Mock::given(method("POST"))
        .and(path(
            "/_matrix/client/v3/account/password/email/requestToken",
        ))
        .and(body_json(json!({
            "client_secret": "client_secret_42",
            "email": "alice@example.org",
            "send_attempt": 7
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "sid": "password_reset_42",
            "submit_url": submit_url
        })))
        .expect(1)
        .mount(server.server())
        .await;

    let result = context
        .manager
        .request_password_reset_email(
            homeserver_url.as_str(),
            "alice@example.org",
            "client_secret_42",
            7,
        )
        .await?;

    assert_eq!(result.sid, "password_reset_42");
    assert_eq!(result.submit_url.as_deref(), Some(submit_url));
    assert_eq!(
        factory.requests(),
        vec![AuthenticationClientBuildRequest::in_memory(homeserver_url)]
    );

    Ok(())
}

#[tokio::test]
async fn invalid_password_reset_client_secret_is_rejected_before_client_construction() -> Result<()>
{
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let context = AuthenticationTestContext::with_factory(factory.clone())?;

    let result = context
        .manager
        .request_password_reset_email(
            "https://example.org",
            "alice@example.org",
            "invalid/secret",
            7,
        )
        .await;

    assert!(result.is_err());
    assert!(factory.requests().is_empty());

    Ok(())
}
