use std::sync::Arc;

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::json;
use tokio::sync::Notify;
use tungstn_ipc_types::LoginResult;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path},
};

use super::*;
use crate::auth::test_support::{
    AuthenticationTestContext, RecordingAuthenticationClientFactory, accepted_local_url,
};

const REDIRECT: &str = "tungstn://sso/callback?state=synthetic-state";

async fn advertise(server: &MatrixMockServer, flow: serde_json::Value) {
    server.mock_versions().ok().mount().await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "flows": [flow] })))
        .mount(server)
        .await;
}

#[tokio::test]
async fn registration_requires_explicit_stable_capability_and_preserves_callback() -> Result<()> {
    for (flow, supported) in [
        (json!({"type":"m.login.password"}), false),
        (json!({"type":"m.login.sso"}), false),
        (
            json!({"type":"m.login.sso", "oauth_aware_preferred":false}),
            false,
        ),
        (
            json!({"type":"m.login.sso", "org.matrix.msc3824.delegated_oidc_compatibility":true}),
            false,
        ),
        (
            json!({"type":"m.login.sso", "oauth_aware_preferred":true}),
            true,
        ),
    ] {
        let server = MatrixMockServer::new().await;
        advertise(&server, flow).await;
        let context = AuthenticationTestContext::new()?;
        let attempt = context.manager.begin_sso_login();
        let result = context
            .manager
            .prepare_sso_login(&attempt, &accepted_local_url(&server), REDIRECT, None, true)
            .await;
        if supported {
            let url = url::Url::parse(&result?)?;
            let params = url
                .query_pairs()
                .collect::<std::collections::HashMap<_, _>>();
            assert_eq!(
                params.get("redirectUrl").map(|s| s.as_ref()),
                Some(REDIRECT)
            );
            assert_eq!(params.get("action").map(|s| s.as_ref()), Some("register"));
            assert_eq!(url.path(), "/_matrix/client/v3/login/sso/redirect");
        } else {
            assert!(
                result.is_err(),
                "registration must not be inferred from generic SSO"
            );
        }
        assert!(!context.data_dir().join("sessions.json").exists());
    }
    Ok(())
}

#[tokio::test]
async fn ordinary_sso_keeps_provider_selection_and_has_no_registration_action() -> Result<()> {
    let server = MatrixMockServer::new().await;
    advertise(&server, json!({"type":"m.login.sso", "identity_providers":[{"id":"company/provider","name":"Company"}]})).await;
    let context = AuthenticationTestContext::new()?;
    let attempt = context.manager.begin_sso_login();
    let redirect = "http://127.0.0.1:54321/sso/callback?state=synthetic-state";
    let url = url::Url::parse(
        &context
            .manager
            .prepare_sso_login(
                &attempt,
                &accepted_local_url(&server),
                redirect,
                Some("company/provider"),
                false,
            )
            .await?,
    )?;
    assert!(url.path().ends_with("/company%2Fprovider"));
    assert_eq!(
        url.query_pairs()
            .find(|(k, _)| k == "redirectUrl")
            .map(|(_, v)| v.into_owned())
            .as_deref(),
        Some(redirect)
    );
    assert!(!url.query_pairs().any(|(k, _)| k == "action"));
    Ok(())
}

#[tokio::test]
async fn invalid_callbacks_and_retired_attempts_are_rejected_without_client_construction()
-> Result<()> {
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let attempt = context.manager.begin_sso_login();
    for redirect in [
        "https://other.example/callback?state=s",
        "tungstn://sso/wrong?state=s",
        "tungstn://sso/callback",
        "tungstn://user@sso/callback?state=s",
        "tungstn://sso:123/callback?state=s",
        "tungstn://sso/callback?state=s#fragment",
        "tungstn://sso/callback?state=s&state=other",
        "tungstn://sso/callback?state=s&loginToken=unexpected",
        "http://localhost:54321/sso/callback?state=s",
        "http://127.0.0.1:0/sso/callback?state=s",
    ] {
        assert!(
            context
                .manager
                .prepare_sso_login(&attempt, "https://example.org", redirect, None, true)
                .await
                .is_err()
        );
    }
    context.manager.cancel_sso_login(&attempt);
    for id in [&attempt, "unsolicited"] {
        assert!(
            context
                .manager
                .prepare_sso_login(id, "https://example.org", REDIRECT, None, true)
                .await
                .is_err()
        );
    }
    assert!(factory.requests().is_empty());
    Ok(())
}

#[tokio::test]
async fn cancellation_during_capability_check_cannot_return_a_browser_url() -> Result<()> {
    let server = MatrixMockServer::new().await;
    server.mock_versions().ok().mount().await;
    let arrived = Arc::new(Notify::new());
    let notify = arrived.clone();
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/login"))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            ResponseTemplate::new(200).set_body_json(
                json!({"flows":[{"type":"m.login.sso","oauth_aware_preferred":true}]}),
            )
        })
        .expect(1)
        .mount(&server)
        .await;
    let context = AuthenticationTestContext::new()?;
    let attempt = context.manager.begin_sso_login();
    let homeserver = accepted_local_url(&server);
    let preparation =
        context
            .manager
            .prepare_sso_login(&attempt, &homeserver, REDIRECT, None, true);
    tokio::pin!(preparation);
    tokio::select! {
        () = arrived.notified() => {},
        result = &mut preparation => panic!("preparation must reach capability check: {result:?}"),
    }
    context.manager.cancel_sso_login(&attempt);
    assert!(preparation.await.is_err());
    assert!(matches!(
        context
            .manager
            .complete_sso_login(&attempt, &homeserver, "unused")
            .await?,
        LoginResult::Cancelled
    ));
    Ok(())
}

#[tokio::test]
async fn concurrent_preparation_binds_once_and_rejects_exchange_for_another_provider() -> Result<()>
{
    let server = MatrixMockServer::new().await;
    advertise(
        &server,
        json!({"type":"m.login.sso","oauth_aware_preferred":true}),
    )
    .await;
    let context = AuthenticationTestContext::new()?;
    let attempt = context.manager.begin_sso_login();
    let homeserver = accepted_local_url(&server);
    let (one, two) = tokio::join!(
        context
            .manager
            .prepare_sso_login(&attempt, &homeserver, REDIRECT, None, true),
        context
            .manager
            .prepare_sso_login(&attempt, &homeserver, REDIRECT, None, true),
    );
    assert_ne!(one.is_ok(), two.is_ok());
    assert!(
        context
            .manager
            .complete_sso_login(&attempt, "https://different.example", "unused")
            .await
            .is_err()
    );
    assert!(matches!(
        context
            .manager
            .complete_sso_login(&attempt, &homeserver, "unused")
            .await?,
        LoginResult::Cancelled
    ));
    assert!(!context.data_dir().join("sessions.json").exists());
    Ok(())
}

#[tokio::test]
async fn prepared_registration_adopts_the_returned_account_once() -> Result<()> {
    let server = MatrixMockServer::new().await;
    advertise(
        &server,
        json!({"type":"m.login.sso","oauth_aware_preferred":true}),
    )
    .await;
    server.mock_upload_keys().ok().mount().await;
    server.mock_query_keys().ok().mount().await;
    Mock::given(method("POST")).and(path("/_matrix/client/v3/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "user_id":"@created:example.org", "device_id":"CREATED", "access_token":"synthetic-token"
        }))).expect(1).mount(&server).await;
    let context = AuthenticationTestContext::new()?;
    let homeserver = accepted_local_url(&server);
    let attempt = context.manager.begin_sso_login();
    context
        .manager
        .prepare_sso_login(&attempt, &homeserver, REDIRECT, None, true)
        .await?;
    assert!(
        matches!(context.manager.complete_sso_login(&attempt, &homeserver, "synthetic-callback").await?,
        LoginResult::Success { client_id } if client_id == "created@example.org")
    );
    assert!(context.manager.get_client("created@example.org").is_some());
    assert!(
        context
            .data_dir()
            .join("created@example.org/matrix-sdk-crypto.sqlite3")
            .is_file()
    );
    assert!(matches!(
        context
            .manager
            .complete_sso_login(&attempt, &homeserver, "synthetic-callback")
            .await?,
        LoginResult::Cancelled
    ));
    Ok(())
}
