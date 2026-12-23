use super::*;

#[test]
fn callbacks_require_exact_target_state_issuer_and_unambiguous_response() -> Result<()> {
    let redirect = callback::redirect("http://127.0.0.1:54321/oauth/callback")?;
    let valid = "http://127.0.0.1:54321/oauth/callback?state=synthetic-state&iss=https%3A%2F%2Fissuer.example%2F&code=synthetic-code";
    assert!(
        callback::validate(
            valid,
            &redirect,
            "synthetic-state",
            "https://issuer.example/"
        )
        .is_ok()
    );
    for invalid in [
        valid.replace(":54321/", ":54322/"),
        valid.replace("/oauth/callback?", "/other?"),
        valid.replace("127.0.0.1", "localhost"),
        valid.replace("state=synthetic-state", "state=other"),
        valid.replace("issuer.example", "other.example"),
        valid.replace("&iss=https%3A%2F%2Fissuer.example%2F", ""),
        valid.replace("synthetic-code", ""),
        format!("{valid}&state=synthetic-state"),
        format!("{valid}&iss=https%3A%2F%2Fissuer.example%2F"),
        format!("{valid}&code=other"),
        format!("{valid}&error=access_denied"),
        format!("{valid}&error_description=untrusted"),
        format!("{valid}#fragment"),
        valid.replace("http://", "http://user@"),
    ] {
        assert!(
            callback::validate(
                &invalid,
                &redirect,
                "synthetic-state",
                "https://issuer.example/"
            )
            .is_err()
        );
    }
    let denied = valid.replace("code=synthetic-code", "error=access_denied");
    assert!(
        callback::validate(
            &denied,
            &redirect,
            "synthetic-state",
            "https://issuer.example/"
        )
        .is_ok()
    );
    assert!(
        callback::validate(
            &denied.replace("issuer.example", "other.example"),
            &redirect,
            "synthetic-state",
            "https://issuer.example/"
        )
        .is_err()
    );
    Ok(())
}

use crate::auth::test_support::{
    AuthenticationTestContext, RecordingAuthenticationClientFactory, accepted_local_url, tls,
};
use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::json;
use tungstn_ipc_types::OAuthAuthorization;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path},
};

const REDIRECT: &str = "http://127.0.0.1:54321/oauth/callback";

struct Fixture {
    context: AuthenticationTestContext,
    server: MatrixMockServer,
    tls: tls::TlsServer,
}

impl Fixture {
    async fn new(signup: bool) -> anyhow::Result<Self> {
        let server = MatrixMockServer::new().await;
        let tls = tls::TlsServer::start(&server.uri()).await?;
        let candidate = server
            .client_builder()
            .unlogged()
            .on_builder(|builder| {
                builder
                    .handle_refresh_tokens()
                    .homeserver_url(accepted_local_url(&server))
                    .http_client(tls.http.clone())
            })
            .build()
            .await;
        let adopted = server
            .client_builder()
            .unlogged()
            .on_builder(|builder| {
                builder
                    .handle_refresh_tokens()
                    .homeserver_url(accepted_local_url(&server))
                    .http_client(tls.http.clone())
            })
            .build()
            .await;
        let context = AuthenticationTestContext::with_factory(Arc::new(
            RecordingAuthenticationClientFactory::returning_in_order([Ok(candidate), Ok(adopted)]),
        ))?;
        let mut metadata = server.oauth().server_metadata();
        metadata.issuer = tls.base.clone();
        metadata.authorization_endpoint = tls.base.join("authorize")?;
        metadata.token_endpoint = tls.base.join("token")?;
        metadata.revocation_endpoint = tls.base.join("revoke")?;
        metadata.registration_endpoint = Some(tls.base.join("register")?);
        metadata.prompt_values_supported.clear();
        if signup {
            metadata.prompt_values_supported.push(matrix_sdk::ruma::api::client::discovery::get_authorization_server_metadata::v1::Prompt::Create);
        }
        server
            .oauth()
            .mock_server_metadata()
            .respond_with(ResponseTemplate::new(200).set_body_json(metadata))
            .mount()
            .await;
        Mock::given(method("POST"))
            .and(path("/register"))
            .respond_with(
                ResponseTemplate::new(201).set_body_json(json!({"client_id":"fixture-client"})),
            )
            .mount(&server)
            .await;
        server.mock_upload_keys().ok().mount().await;
        server.mock_query_keys().ok().mount().await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v3/account/whoami"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"user_id":"@alice:example.org"})),
            )
            .mount(&server)
            .await;
        Ok(Self {
            context,
            server,
            tls,
        })
    }

    async fn prepare(&self, signup: bool) -> anyhow::Result<(String, OAuthAuthorization)> {
        let id = self.context.manager.begin_oauth_login();
        let response = self
            .context
            .manager
            .prepare_oauth_login(&id, &accepted_local_url(&self.server), REDIRECT, signup)
            .await?;
        Ok((id, response))
    }

    fn callback(&self, response: &OAuthAuthorization) -> String {
        let mut url = url::Url::parse(REDIRECT).expect("fixture redirect");
        url.query_pairs_mut()
            .append_pair("state", &response.state)
            .append_pair("iss", &response.issuer)
            .append_pair("code", "synthetic-code");
        url.into()
    }

    async fn tokens(&self, expected: u64) {
        Mock::given(method("POST")).and(path("/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"access_token":"synthetic-access", "refresh_token":"synthetic-refresh", "token_type":"Bearer"})))
            .expect(expected).mount(&self.server).await;
    }

    async fn revocation(&self, expected: u64) {
        Mock::given(method("POST"))
            .and(path("/revoke"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(expected)
            .mount(&self.server)
            .await;
    }
}

#[tokio::test]
async fn sdk_authorization_registers_native_public_metadata_pkce_and_signup_intent()
-> anyhow::Result<()> {
    let fixture = Fixture::new(true).await?;
    let (id, response) = fixture.prepare(true).await?;
    assert_eq!(response.issuer, fixture.tls.base.as_str());
    let url = url::Url::parse(&response.authorization_url)?;
    let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(
        params.get("redirect_uri").map(|s| s.as_ref()),
        Some(REDIRECT)
    );
    assert_eq!(
        params.get("state").map(|s| s.as_ref()),
        Some(response.state.as_str())
    );
    assert_eq!(
        params.get("code_challenge_method").map(|s| s.as_ref()),
        Some("S256")
    );
    assert!(!params.contains_key("code_verifier"));
    assert_eq!(params.get("prompt").map(|s| s.as_ref()), Some("create"));
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("recorded requests");
    let registration = requests
        .iter()
        .find(|r| r.url.path() == "/register")
        .expect("SDK dynamic registration");
    let body: serde_json::Value = serde_json::from_slice(&registration.body)?;
    assert_eq!(body["client_uri"], "https://tungstn.io/");
    assert_eq!(body["client_name"], "Tungstn Desktop");
    assert_eq!(body["application_type"], "native");
    assert_eq!(body["token_endpoint_auth_method"], "none");
    assert_eq!(
        body["redirect_uris"],
        json!(["http://127.0.0.1/oauth/callback"])
    );
    assert!(
        body["grant_types"]
            .as_array()
            .expect("grants")
            .contains(&json!("refresh_token"))
    );
    fixture.context.manager.cancel_oauth_login(&id).await;
    assert!(
        fixture
            .context
            .manager
            .oauth_logins
            .pending
            .lock()
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn oauth_callback_adopts_and_checkpoints_the_sdk_account_once() -> anyhow::Result<()> {
    let fixture = Fixture::new(false).await?;
    fixture.tokens(1).await;
    fixture.revocation(0).await;
    let (id, response) = fixture.prepare(false).await?;
    let callback = fixture.callback(&response);
    let result = fixture
        .context
        .manager
        .complete_oauth_login(&id, &callback)
        .await?;
    assert!(
        matches!(result, LoginResult::Success { client_id } if client_id == "alice@example.org")
    );
    let stored = fixture
        .context
        .manager
        .stored_session("alice@example.org")
        .expect("adopted credentials");
    assert!(!stored.is_matrix());
    assert_eq!(stored.access_token, "synthetic-access");
    assert_eq!(stored.refresh_token.as_deref(), Some("synthetic-refresh"));
    assert!(matches!(
        fixture
            .context
            .manager
            .complete_oauth_login(&id, &callback)
            .await?,
        LoginResult::Cancelled
    ));
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("recorded requests");
    let token = requests
        .iter()
        .find(|r| r.url.path() == "/token")
        .expect("SDK token exchange");
    let params: std::collections::HashMap<_, _> =
        url::form_urlencoded::parse(&token.body).collect();
    assert!(
        params
            .get("code_verifier")
            .is_some_and(|value| value.len() >= 43)
    );
    assert_eq!(
        params.get("redirect_uri").map(|s| s.as_ref()),
        Some(REDIRECT)
    );
    Ok(())
}

#[tokio::test]
async fn unsupported_signup_and_cancelled_expired_or_mixed_up_callbacks_never_exchange()
-> anyhow::Result<()> {
    let fixture = Fixture::new(false).await?;
    fixture.tokens(0).await;
    let id = fixture.context.manager.begin_oauth_login();
    assert!(
        fixture
            .context
            .manager
            .prepare_oauth_login(&id, &accepted_local_url(&fixture.server), REDIRECT, true)
            .await
            .is_err()
    );
    for mode in ["cancel", "expire", "issuer", "missing_issuer"] {
        let fixture = Fixture::new(false).await?;
        fixture.tokens(0).await;
        let (id, response) = fixture.prepare(false).await?;
        let mut callback = fixture.callback(&response);
        if mode == "cancel" {
            fixture.context.manager.cancel_oauth_login(&id).await;
        }
        if mode == "expire" {
            fixture
                .context
                .manager
                .oauth_logins
                .pending
                .lock()
                .get_mut(&id)
                .expect("pending")
                .expires = Instant::now();
        }
        if mode == "issuer" {
            callback = callback.replace("localhost", "wrong.example");
        }
        if mode == "missing_issuer" {
            let mut parsed = url::Url::parse(&callback)?;
            parsed.set_query(None);
            parsed
                .query_pairs_mut()
                .append_pair("state", &response.state)
                .append_pair("code", "synthetic-code");
            callback = parsed.into();
        }
        let result = fixture
            .context
            .manager
            .complete_oauth_login(&id, &callback)
            .await;
        assert!(result.is_err() || matches!(result, Ok(LoginResult::Cancelled)));
        assert!(
            fixture
                .context
                .manager
                .get_client("alice@example.org")
                .is_none()
        );
    }
    Ok(())
}

#[tokio::test]
async fn tokens_are_revoked_if_whoami_fails_after_exchange() -> anyhow::Result<()> {
    let fixture = Fixture::new(false).await?;
    fixture.tokens(1).await;
    fixture.revocation(1).await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .respond_with(ResponseTemplate::new(403).set_body_json(
            json!({"errcode":"M_FORBIDDEN", "error":"synthetic-secret-not-for-display"}),
        ))
        .with_priority(1)
        .mount(&fixture.server)
        .await;
    let (id, response) = fixture.prepare(false).await?;
    let result = fixture
        .context
        .manager
        .complete_oauth_login(&id, &fixture.callback(&response))
        .await;
    assert!(result.is_err());
    assert!(
        !result
            .expect_err("sanitized error")
            .to_string()
            .contains("synthetic-secret")
    );
    assert!(!fixture.context.data_dir().join("sessions.json").exists());
    Ok(())
}

#[tokio::test]
async fn probe_supports_oauth_only_providers_without_legacy_login_endpoint() -> anyhow::Result<()> {
    let fixture = Fixture::new(true).await?;
    let info = fixture
        .context
        .manager
        .probe_homeserver(&accepted_local_url(&fixture.server))
        .await?;
    assert!(info.oauth.expect("native authorization").supports_signup);
    assert!(!info.supports_sso);
    assert!(!info.supports_password_login);
    Ok(())
}

#[tokio::test]
async fn concurrent_preparation_and_cross_protocol_replay_cannot_reuse_an_attempt()
-> anyhow::Result<()> {
    let fixture = Fixture::new(false).await?;
    let id = fixture.context.manager.begin_oauth_login();
    let server = accepted_local_url(&fixture.server);
    let (one, two) = tokio::join!(
        fixture
            .context
            .manager
            .prepare_oauth_login(&id, &server, REDIRECT, false),
        fixture
            .context
            .manager
            .prepare_oauth_login(&id, &server, REDIRECT, false),
    );
    assert_ne!(one.is_ok(), two.is_ok());
    assert!(matches!(
        fixture
            .context
            .manager
            .complete_sso_login(&id, &server, "unused")
            .await?,
        LoginResult::Cancelled
    ));
    let requests = fixture.server.received_requests().await.expect("requests");
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.url.path() == "/register")
            .count(),
        1
    );
    fixture.context.manager.cancel_oauth_login(&id).await;
    Ok(())
}

#[tokio::test]
async fn cancellation_during_sdk_registration_never_publishes_a_browser_url() -> anyhow::Result<()>
{
    let fixture = Fixture::new(false).await?;
    let arrived = Arc::new(tokio::sync::Notify::new());
    let notify = arrived.clone();
    Mock::given(method("POST"))
        .and(path("/register"))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            ResponseTemplate::new(201)
                .set_body_json(json!({"client_id":"fixture-client"}))
                .set_delay(Duration::from_millis(100))
        })
        .with_priority(1)
        .mount(&fixture.server)
        .await;
    let id = fixture.context.manager.begin_oauth_login();
    let homeserver = accepted_local_url(&fixture.server);
    let preparation =
        fixture
            .context
            .manager
            .prepare_oauth_login(&id, &homeserver, REDIRECT, false);
    tokio::pin!(preparation);
    tokio::select! {
        () = arrived.notified() => {},
        _ = &mut preparation => panic!("must reach registration before completion"),
    }
    fixture.context.manager.cancel_oauth_login(&id).await;
    assert!(preparation.await.is_err());
    assert!(
        fixture
            .context
            .manager
            .oauth_logins
            .pending
            .lock()
            .is_empty()
    );
    assert!(!fixture.context.data_dir().join("sessions.json").exists());
    Ok(())
}

#[path = "independent_tests.rs"]
mod independent_tests;
