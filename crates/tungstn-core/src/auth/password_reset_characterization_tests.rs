use std::sync::Arc;

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::{Value as JsonValue, json};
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
    error::{CoreError, PasswordResetError, Result},
};

#[tokio::test]
async fn password_reset_retries_email_identity_uiaa_with_the_server_session() -> Result<()> {
    let server = MatrixMockServer::new().await;
    let homeserver_url = url::Url::parse(&accepted_local_url(&server))?;
    let client = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(client)));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let password_endpoint = "/_matrix/client/v3/account/password";
    let first_request = json!({
        "auth": {
            "type": "m.login.email.identity",
            "threepid_creds": {
                "sid": "password_reset_42",
                "client_secret": "client_secret_42"
            },
            "session": null
        },
        "new_password": "new_password_42"
    });
    let retry_request = json!({
        "auth": {
            "type": "m.login.email.identity",
            "threepid_creds": {
                "sid": "password_reset_42",
                "client_secret": "client_secret_42"
            },
            "session": "uiaa_session_42"
        },
        "new_password": "new_password_42"
    });

    Mock::given(method("POST"))
        .and(path(password_endpoint))
        .and(body_json(first_request.clone()))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({
            "flows": [
                {
                    "stages": [
                        "m.login.email.identity"
                    ]
                }
            ],
            "params": {},
            "session": "uiaa_session_42"
        })))
        .expect(1)
        .mount(server.server())
        .await;
    Mock::given(method("POST"))
        .and(path(password_endpoint))
        .and(body_json(retry_request.clone()))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(server.server())
        .await;

    context
        .manager
        .reset_password_with_email_token(
            homeserver_url.as_str(),
            "new_password_42",
            "client_secret_42",
            "password_reset_42",
        )
        .await?;

    let requests = server
        .server()
        .received_requests()
        .await
        .expect("request recording is enabled");
    let password_requests = requests
        .iter()
        .filter(|request| request.url.path() == password_endpoint)
        .collect::<Vec<_>>();
    assert_eq!(password_requests.len(), 2);
    assert_eq!(
        password_requests[0].body_json::<JsonValue>()?,
        first_request
    );
    assert_eq!(
        password_requests[1].body_json::<JsonValue>()?,
        retry_request
    );
    assert_eq!(
        factory.requests(),
        vec![AuthenticationClientBuildRequest::in_memory(
            homeserver_url.clone()
        )]
    );

    Ok(())
}

#[tokio::test]
async fn password_reset_auth_error_message_is_stable() -> Result<()> {
    let server = MatrixMockServer::new().await;
    let homeserver_url = url::Url::parse(&accepted_local_url(&server))?;
    let client = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(client)));
    let context = AuthenticationTestContext::with_factory(factory)?;
    let password_endpoint = "/_matrix/client/v3/account/password";

    Mock::given(method("POST"))
        .and(path(password_endpoint))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({
            "flows": [{
                "stages": ["m.login.email.identity"]
            }],
            "params": {},
            "session": "uiaa_session_42",
            "errcode": "M_FORBIDDEN",
            "error": "Recovery token was rejected"
        })))
        .expect(1)
        .mount(server.server())
        .await;

    let error = context
        .manager
        .reset_password_with_email_token(
            homeserver_url.as_str(),
            "new_password_42",
            "client_secret_42",
            "password_reset_42",
        )
        .await
        .expect_err("the UIAA authentication error should be presented directly");

    assert_eq!(error.to_string(), "Recovery token was rejected");
    assert!(matches!(
        &error,
        CoreError::PasswordReset(PasswordResetError::Authentication { .. })
    ));
    let source = std::error::Error::source(&error).expect("password-reset error source");
    assert!(
        source.source().is_some(),
        "the Matrix SDK UIAA error remains in the causal chain"
    );

    Ok(())
}

#[tokio::test]
async fn password_reset_token_validation_failure_message_is_stable() -> Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let submit_url = format!(
        "{}/submit-password-reset-token",
        accepted_local_url(&server)
    );

    Mock::given(method("POST"))
        .and(path("/submit-password-reset-token"))
        .and(body_json(json!({
            "sid": "password_reset_42",
            "client_secret": "client_secret_42",
            "token": "rejected_token_42"
        })))
        .respond_with(ResponseTemplate::new(403).set_body_string("token rejected"))
        .expect(1)
        .mount(server.server())
        .await;

    let error = context
        .manager
        .submit_password_reset_token(
            &submit_url,
            "client_secret_42",
            "password_reset_42",
            "rejected_token_42",
        )
        .await
        .expect_err("a rejected validation request should retain its exact response");

    assert_eq!(
        error.to_string(),
        "Password reset token validation failed (HTTP 403 Forbidden)"
    );
    assert!(!error.to_string().contains("token rejected"));
    assert!(matches!(
        error,
        CoreError::PasswordReset(PasswordResetError::TokenValidation {
            status,
            ref body,
        }) if status == reqwest::StatusCode::FORBIDDEN && body == "token rejected"
    ));

    Ok(())
}

#[tokio::test]
async fn password_reset_client_construction_precedes_identity_parsing() -> Result<()> {
    let homeserver_url = url::Url::parse("https://example.org")?;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Err(
        CoreError::msg("password reset client construction failed"),
    )));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;

    let result = context
        .manager
        .reset_password_with_email_token(
            homeserver_url.as_str(),
            "new_password_42",
            "client_secret_42",
            "invalid/sid",
        )
        .await;

    let Err(error) = result else {
        panic!("factory construction failure must win over invalid identity fields");
    };
    assert_eq!(
        error.to_string(),
        "password reset client construction failed"
    );
    assert_eq!(
        factory.requests(),
        vec![AuthenticationClientBuildRequest::in_memory(homeserver_url)]
    );

    Ok(())
}
