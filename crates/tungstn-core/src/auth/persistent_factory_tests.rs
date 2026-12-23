use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::json;
use tungstn_ipc_types::LoginResult;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path},
};

use super::{
    client_factory::{AuthenticationClientBuildRequest, AuthenticationClientStore},
    test_support::{
        AuthenticationTestContext, RecordingAuthenticationClientFactory, accepted_local_url,
        crypto_store_mismatch_error,
    },
};
use crate::{Result, error::CoreError};

const LOGIN_PATH: &str = "/_matrix/client/v3/login";
const PASSWORD_CLIENT_ID: &str = "alice@example.org";
const SSO_CLIENT_ID: &str = "sso@example.org";

async fn mount_successful_login(
    server: &MatrixMockServer,
    user_id: &str,
    device_id: &str,
    access_token: &str,
) {
    server.mock_versions().ok().mount().await;
    Mock::given(method("POST"))
        .and(path(LOGIN_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": access_token,
            "device_id": device_id,
            "home_server": "example.org",
            "user_id": user_id
        })))
        .expect(1)
        .mount(server)
        .await;
    server.mock_upload_keys().ok().mount().await;
    server.mock_query_keys().ok().mount().await;
}

fn temporary_sso_stores(data_dir: &Path) -> Result<Vec<PathBuf>> {
    Ok(std::fs::read_dir(data_dir)?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(".sso-login-"))
        })
        .collect())
}

#[tokio::test]
async fn password_build_mismatch_retries_the_same_store_after_reset() -> Result<()> {
    let server = MatrixMockServer::new().await;
    mount_successful_login(
        &server,
        "@alice:example.org",
        "PASSWORD_DEVICE",
        "password-access-token",
    )
    .await;
    let retry_client = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning_in_order([
        Err(crypto_store_mismatch_error()),
        Ok(retry_client),
    ]));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let homeserver_url = accepted_local_url(&server);
    let homeserver = url::Url::parse(&homeserver_url)?;
    let store_path = context.data_dir().join(PASSWORD_CLIENT_ID);
    std::fs::create_dir_all(&store_path)?;
    let sentinel = store_path.join("stale-store-sentinel");
    std::fs::write(&sentinel, b"stale")?;

    let result = context
        .manager
        .login_password(
            &homeserver_url,
            "@alice:example.org",
            "correct-horse-battery-staple",
        )
        .await?;

    assert!(matches!(
        result,
        LoginResult::Success { ref client_id } if client_id == PASSWORD_CLIENT_ID
    ));
    assert!(
        !sentinel.exists(),
        "a construction mismatch must reset the stale local store"
    );
    let expected = AuthenticationClientBuildRequest::sqlite(homeserver, store_path);
    assert_eq!(factory.requests(), vec![expected.clone(), expected]);

    Ok(())
}

#[tokio::test]
async fn generic_password_build_failure_does_not_reset_the_store() -> Result<()> {
    let server = MatrixMockServer::new().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Err(
        CoreError::msg("password client construction failed"),
    )));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let homeserver_url = accepted_local_url(&server);
    let homeserver = url::Url::parse(&homeserver_url)?;
    let store_path = context.data_dir().join(PASSWORD_CLIENT_ID);
    std::fs::create_dir_all(&store_path)?;
    let sentinel = store_path.join("existing-store-sentinel");
    std::fs::write(&sentinel, b"retain")?;

    let error = context
        .manager
        .login_password(&homeserver_url, "@alice:example.org", "password")
        .await
        .expect_err("a generic construction failure must propagate");

    assert_eq!(error.to_string(), "password client construction failed");
    assert!(
        sentinel.exists(),
        "a generic construction failure must not reset the local store"
    );
    assert_eq!(
        factory.requests(),
        vec![AuthenticationClientBuildRequest::sqlite(
            homeserver, store_path
        )]
    );

    Ok(())
}

#[tokio::test]
async fn sso_candidate_build_failure_does_not_create_a_temporary_store() -> Result<()> {
    let server = MatrixMockServer::new().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Err(
        CoreError::msg("temporary SSO client construction failed"),
    )));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let homeserver_url = accepted_local_url(&server);
    let homeserver = url::Url::parse(&homeserver_url)?;

    let result = context
        .manager
        .login_sso_token(&homeserver_url, "one-time-token")
        .await
        .expect_err("candidate construction must fail");

    assert_eq!(
        result.to_string(),
        "temporary SSO client construction failed"
    );
    let requests = factory.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].homeserver_url, homeserver);
    assert_eq!(requests[0].store, AuthenticationClientStore::InMemory);
    assert!(
        temporary_sso_stores(context.data_dir())?.is_empty(),
        "the failed temporary client store must be removed"
    );

    Ok(())
}

#[tokio::test]
async fn sso_final_build_failure_propagates_after_temporary_store_cleanup() -> Result<()> {
    let server = MatrixMockServer::new().await;
    mount_successful_login(
        &server,
        "@sso:example.org",
        "SSO_DEVICE",
        "sso-access-token",
    )
    .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .and(wiremock::matchers::header(
            "authorization",
            "Bearer sso-access-token",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    let temporary_client = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning_in_order([
        Ok(temporary_client),
        Err(CoreError::msg("final SSO client construction failed")),
    ]));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let homeserver_url = accepted_local_url(&server);
    let homeserver = url::Url::parse(&homeserver_url)?;
    let final_store = context.data_dir().join(SSO_CLIENT_ID);

    let error = context
        .manager
        .login_sso_token(&homeserver_url, "one-time-token")
        .await
        .expect_err("the final persistent client construction failure must propagate");

    assert_eq!(error.to_string(), "final SSO client construction failed");
    let requests = factory.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].homeserver_url, homeserver);
    assert_eq!(requests[0].store, AuthenticationClientStore::InMemory);
    assert_eq!(
        requests[1],
        AuthenticationClientBuildRequest::sqlite(homeserver, final_store)
    );
    assert!(
        temporary_sso_stores(context.data_dir())?.is_empty(),
        "the temporary SSO store must be removed before the final build"
    );

    Ok(())
}

#[tokio::test]
async fn sso_final_build_mismatch_retries_the_same_store_after_reset() -> Result<()> {
    let server = MatrixMockServer::new().await;
    mount_successful_login(
        &server,
        "@sso:example.org",
        "SSO_DEVICE",
        "sso-access-token",
    )
    .await;
    let temporary_client = server.client_builder().unlogged().build().await;
    let final_client = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning_in_order([
        Ok(temporary_client),
        Err(crypto_store_mismatch_error()),
        Ok(final_client),
    ]));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let homeserver_url = accepted_local_url(&server);
    let homeserver = url::Url::parse(&homeserver_url)?;
    let final_store = context.data_dir().join(SSO_CLIENT_ID);
    std::fs::create_dir_all(&final_store)?;
    let sentinel = final_store.join("stale-store-sentinel");
    std::fs::write(&sentinel, b"stale")?;

    let result = context
        .manager
        .login_sso_token(&homeserver_url, "one-time-token")
        .await?;

    assert!(matches!(
        result,
        LoginResult::Success { ref client_id } if client_id == SSO_CLIENT_ID
    ));
    assert!(
        !sentinel.exists(),
        "a final SSO construction mismatch must reset the stale local store"
    );
    let requests = factory.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].homeserver_url, homeserver);
    assert_eq!(requests[0].store, AuthenticationClientStore::InMemory);
    let expected_final = AuthenticationClientBuildRequest::sqlite(homeserver, final_store);
    assert_eq!(
        &requests[1..],
        &[expected_final.clone(), expected_final],
        "the final persistent build retry must preserve the exact request"
    );
    assert!(
        temporary_sso_stores(context.data_dir())?.is_empty(),
        "the temporary SSO store must remain cleaned after a final-build retry"
    );

    Ok(())
}
