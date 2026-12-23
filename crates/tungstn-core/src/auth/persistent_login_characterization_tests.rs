use std::path::Path;

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::{Value, json};
use tungstn_ipc_types::LoginResult;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{body_json, method, path},
};

use super::{
    client_factory::{
        AuthenticationClientBuildRequest, AuthenticationClientFactory,
        SdkAuthenticationClientFactory,
    },
    session::StoredSession,
    test_support::{AuthenticationTestContext, accepted_local_url},
};
use crate::Result;

const LOGIN_PATH: &str = "/_matrix/client/v3/login";
const PASSWORD_CLIENT_ID: &str = "alice@example.org";

mod generation_tests;
mod relogin_tests;
mod sso_attempt_tests;

#[tokio::test]
async fn password_login_checkpoint_failure_revokes_the_unused_candidate() -> Result<()> {
    for revoked in [true, false] {
        let server = MatrixMockServer::new().await;
        mount_successful_login(&server, "@alice:example.org", "UNUSED", "synthetic-access").await;
        let context = AuthenticationTestContext::new()?;
        context
            .manager
            .fail_session_writes
            .store(true, std::sync::atomic::Ordering::Relaxed);
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/logout"))
            .respond_with(
                ResponseTemplate::new(if revoked { 200 } else { 403 }).set_body_json(json!({})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let result = context
            .manager
            .login_password(
                &accepted_local_url(&server),
                "@alice:example.org",
                "fixture",
            )
            .await;
        if revoked {
            assert!(result.is_err());
        } else {
            assert!(
                matches!(result?, LoginResult::SsoCleanupFailed { device_id, .. } if device_id == "UNUSED")
            );
        }
        assert!(!context.manager.is_logged_in());
        assert!(context.manager.stored_session(PASSWORD_CLIENT_ID).is_none());
    }
    Ok(())
}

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

async fn mount_login_support(server: &MatrixMockServer) {
    server.mock_versions().ok().mount().await;
    server.mock_upload_keys().ok().mount().await;
    server.mock_query_keys().ok().mount().await;
}

async fn mount_login_response(
    server: &MatrixMockServer,
    expected_body: Value,
    user_id: &str,
    device_id: &str,
    access_token: &str,
) {
    Mock::given(method("POST"))
        .and(path(LOGIN_PATH))
        .and(body_json(expected_body))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": access_token,
            "device_id": device_id,
            "home_server": "example.org",
            "user_id": user_id
        })))
        .expect(1)
        .mount(server)
        .await;
}

async fn login_bodies(server: &MatrixMockServer) -> Vec<Value> {
    server
        .received_requests()
        .await
        .expect("request recording should be enabled")
        .iter()
        .filter(|request| request.url.path() == LOGIN_PATH)
        .map(|request| {
            request
                .body_json()
                .expect("login request should contain JSON")
        })
        .collect()
}

async fn exact_login_body(server: &MatrixMockServer) -> Value {
    let requests = server
        .received_requests()
        .await
        .expect("request recording should be enabled");
    let mut login_bodies = requests
        .iter()
        .filter(|request| request.url.path() == LOGIN_PATH)
        .map(|request| {
            request
                .body_json()
                .expect("login request should contain JSON")
        })
        .collect::<Vec<Value>>();

    assert_eq!(
        login_bodies.len(),
        1,
        "the login flow should issue exactly one login request"
    );
    login_bodies
        .pop()
        .expect("one login request body should remain")
}

async fn observed_requests(server: &MatrixMockServer) -> Vec<(String, String)> {
    server
        .received_requests()
        .await
        .expect("request recording should be enabled")
        .iter()
        .map(|request| (request.method.to_string(), request.url.path().to_owned()))
        .collect()
}

fn assert_persistent_sqlite_files(data_dir: &Path, client_id: &str) {
    let client_path = data_dir.join(client_id);
    assert!(
        client_path.join("matrix-sdk-state.sqlite3").is_file(),
        "the persistent client should create its state store"
    );
    assert!(
        client_path.join("matrix-sdk-crypto.sqlite3").is_file(),
        "the persistent client should create its crypto store"
    );
}

fn persisted_sessions(data_dir: &Path) -> Result<Value> {
    Ok(serde_json::from_str(&std::fs::read_to_string(
        data_dir.join("sessions.json"),
    )?)?)
}

fn temporary_sso_stores(data_dir: &Path) -> Result<Vec<String>> {
    Ok(std::fs::read_dir(data_dir)?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.starts_with(".sso-login-"))
        .collect())
}

#[tokio::test]
async fn password_login_persists_the_registered_client_and_sqlite_stores() -> Result<()> {
    const DEVICE_ID: &str = "PASSWORD_DEVICE";
    const ACCESS_TOKEN: &str = "password-access-token";

    let server = MatrixMockServer::new().await;
    mount_successful_login(&server, "@alice:example.org", DEVICE_ID, ACCESS_TOKEN).await;
    let context = AuthenticationTestContext::new()?;
    let homeserver_url = accepted_local_url(&server);

    let result = context
        .manager
        .login_password(
            &homeserver_url,
            "@alice:example.org",
            "correct-horse-battery-staple",
        )
        .await?;
    let requests = observed_requests(&server).await;

    assert!(
        matches!(
            result,
            LoginResult::Success { ref client_id } if client_id == PASSWORD_CLIENT_ID
        ),
        "unexpected password login result: {result:?}; requests: {requests:?}"
    );
    assert!(context.manager.get_client(PASSWORD_CLIENT_ID).is_some());
    assert_eq!(
        exact_login_body(&server).await,
        json!({
            "type": "m.login.password",
            "identifier": {
                "type": "m.id.user",
                "user": "@alice:example.org"
            },
            "password": "correct-horse-battery-staple",
            "initial_device_display_name": "Tungstn Desktop"
        })
    );
    assert_eq!(
        persisted_sessions(context.data_dir())?,
        json!([{
            "client_id": PASSWORD_CLIENT_ID,
            "homeserver_url": url::Url::parse(&homeserver_url)?.to_string(),
            "user_id": "@alice:example.org",
            "device_id": DEVICE_ID,
            "access_token": ACCESS_TOKEN,
            "refresh_token": null,
            "invalidated": false,
            "soft_logout": false
        }])
    );
    assert_persistent_sqlite_files(context.data_dir(), PASSWORD_CLIENT_ID);

    Ok(())
}

#[tokio::test]
async fn soft_logout_password_reauthentication_reuses_the_stored_device_id() -> Result<()> {
    const RETAINED_DEVICE_ID: &str = "SOFT_LOGOUT_DEVICE";
    const INITIAL_ACCESS_TOKEN: &str = "initial-access-token";
    const ACCESS_TOKEN: &str = "renewed-access-token";

    let server = MatrixMockServer::new().await;
    mount_login_support(&server).await;
    let initial_login_body = json!({
        "type": "m.login.password",
        "identifier": {
            "type": "m.id.user",
            "user": "@alice:example.org"
        },
        "password": "initial-password",
        "initial_device_display_name": "Tungstn Desktop"
    });
    mount_login_response(
        &server,
        initial_login_body.clone(),
        "@alice:example.org",
        RETAINED_DEVICE_ID,
        INITIAL_ACCESS_TOKEN,
    )
    .await;
    let context = AuthenticationTestContext::new()?;
    let homeserver_url = accepted_local_url(&server);
    let store_path = context.data_dir().join(PASSWORD_CLIENT_ID);
    let client = SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::sqlite(
            url::Url::parse(&homeserver_url)?,
            store_path,
        ))
        .await?;
    client
        .matrix_auth()
        .login_username("@alice:example.org", "initial-password")
        .initial_device_display_name("Tungstn Desktop")
        .send()
        .await?;
    drop(client);

    context.manager.save_session(&StoredSession {
        store_id: None,
        client_id: PASSWORD_CLIENT_ID.to_owned(),
        homeserver_url: homeserver_url.clone(),
        user_id: "@alice:example.org".to_owned(),
        device_id: RETAINED_DEVICE_ID.to_owned(),
        access_token: "invalidated-access-token".to_owned(),
        refresh_token: Some("invalidated-refresh-token".to_owned()),
        authentication: Default::default(),
        invalidated: true,
        soft_logout: true,
    });
    let reauthentication_body = json!({
        "type": "m.login.password",
        "identifier": {
            "type": "m.id.user",
            "user": "@alice:example.org"
        },
        "password": "new-password",
        "device_id": RETAINED_DEVICE_ID,
        "initial_device_display_name": "Tungstn Desktop"
    });
    mount_login_response(
        &server,
        reauthentication_body.clone(),
        "@alice:example.org",
        RETAINED_DEVICE_ID,
        ACCESS_TOKEN,
    )
    .await;

    let result = context
        .manager
        .login_password(&homeserver_url, "@alice:example.org", "new-password")
        .await?;
    let requests = observed_requests(&server).await;

    assert!(
        matches!(
            result,
            LoginResult::Success { ref client_id } if client_id == PASSWORD_CLIENT_ID
        ),
        "unexpected soft-logout reauthentication result: {result:?}; requests: {requests:?}"
    );
    assert_eq!(
        login_bodies(&server).await,
        vec![initial_login_body, reauthentication_body]
    );
    assert_eq!(
        persisted_sessions(context.data_dir())?,
        json!([{
            "client_id": PASSWORD_CLIENT_ID,
            "homeserver_url": url::Url::parse(&homeserver_url)?.to_string(),
            "user_id": "@alice:example.org",
            "device_id": RETAINED_DEVICE_ID,
            "access_token": ACCESS_TOKEN,
            "refresh_token": null,
            "invalidated": false,
            "soft_logout": false
        }])
    );

    Ok(())
}

#[tokio::test]
async fn soft_logout_without_crypto_store_uses_a_fresh_device_id() -> Result<()> {
    const STALE_DEVICE_ID: &str = "STALE_SOFT_LOGOUT_DEVICE";
    const FRESH_DEVICE_ID: &str = "FRESH_SOFT_LOGOUT_DEVICE";
    const ACCESS_TOKEN: &str = "fresh-access-token";

    let server = MatrixMockServer::new().await;
    mount_successful_login(&server, "@alice:example.org", FRESH_DEVICE_ID, ACCESS_TOKEN).await;
    let context = AuthenticationTestContext::new()?;
    let homeserver_url = accepted_local_url(&server);
    context.manager.save_session(&StoredSession {
        store_id: None,
        client_id: PASSWORD_CLIENT_ID.to_owned(),
        homeserver_url: homeserver_url.clone(),
        user_id: "@alice:example.org".to_owned(),
        device_id: STALE_DEVICE_ID.to_owned(),
        access_token: "invalidated-access-token".to_owned(),
        refresh_token: Some("invalidated-refresh-token".to_owned()),
        authentication: Default::default(),
        invalidated: true,
        soft_logout: true,
    });

    let result = context
        .manager
        .login_password(&homeserver_url, "@alice:example.org", "new-password")
        .await?;

    assert!(matches!(
        result,
        LoginResult::Success { ref client_id } if client_id == PASSWORD_CLIENT_ID
    ));
    assert_eq!(
        exact_login_body(&server).await,
        json!({
            "type": "m.login.password",
            "identifier": {
                "type": "m.id.user",
                "user": "@alice:example.org"
            },
            "password": "new-password",
            "initial_device_display_name": "Tungstn Desktop"
        })
    );
    assert_eq!(
        persisted_sessions(context.data_dir())?,
        json!([{
            "client_id": PASSWORD_CLIENT_ID,
            "homeserver_url": url::Url::parse(&homeserver_url)?.to_string(),
            "user_id": "@alice:example.org",
            "device_id": FRESH_DEVICE_ID,
            "access_token": ACCESS_TOKEN,
            "refresh_token": null,
            "invalidated": false,
            "soft_logout": false
        }])
    );

    Ok(())
}

#[tokio::test]
async fn sso_token_login_persists_the_final_client_and_removes_its_temporary_store() -> Result<()> {
    const CLIENT_ID: &str = "sso@example.org";
    const DEVICE_ID: &str = "SSO_DEVICE";
    const ACCESS_TOKEN: &str = "sso-access-token";

    let server = MatrixMockServer::new().await;
    mount_successful_login(&server, "@sso:example.org", DEVICE_ID, ACCESS_TOKEN).await;
    let context = AuthenticationTestContext::new()?;
    let homeserver_url = accepted_local_url(&server);

    let result = context
        .manager
        .login_sso_token(&homeserver_url, "one-time-login-token")
        .await?;
    let requests = observed_requests(&server).await;

    assert!(
        matches!(
            result,
            LoginResult::Success { ref client_id } if client_id == CLIENT_ID
        ),
        "unexpected SSO login result: {result:?}; requests: {requests:?}"
    );
    assert!(context.manager.get_client(CLIENT_ID).is_some());
    assert_eq!(
        exact_login_body(&server).await,
        json!({
            "type": "m.login.token",
            "token": "one-time-login-token",
            "initial_device_display_name": "Tungstn Desktop"
        })
    );
    assert_eq!(
        persisted_sessions(context.data_dir())?,
        json!([{
            "client_id": CLIENT_ID,
            "homeserver_url": url::Url::parse(&homeserver_url)?.to_string(),
            "user_id": "@sso:example.org",
            "device_id": DEVICE_ID,
            "access_token": ACCESS_TOKEN,
            "refresh_token": null,
            "invalidated": false,
            "soft_logout": false
        }])
    );
    assert_persistent_sqlite_files(context.data_dir(), CLIENT_ID);
    assert!(
        temporary_sso_stores(context.data_dir())?.is_empty(),
        "successful SSO login must not retain its temporary SQLite store"
    );

    Ok(())
}
