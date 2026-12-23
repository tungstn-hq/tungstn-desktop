use std::sync::Arc;

use super::*;
use crate::auth::{
    client_factory::AuthenticationClientStore, test_support::RecordingAuthenticationClientFactory,
};

#[tokio::test]
async fn password_relogin_short_circuits_and_preserves_registered_session() -> Result<()> {
    const DEVICE_ID: &str = "PASSWORD_DEVICE";
    const ACCESS_TOKEN: &str = "password-access-token";
    const PASSWORD: &str = "correct-horse-battery-staple";

    let server = MatrixMockServer::new().await;
    mount_login_support(&server).await;
    mount_login_response(
        &server,
        json!({
            "type": "m.login.password",
            "identifier": {
                "type": "m.id.user",
                "user": "@alice:example.org"
            },
            "password": PASSWORD,
            "initial_device_display_name": "Tungstn Desktop"
        }),
        "@alice:example.org",
        DEVICE_ID,
        ACCESS_TOKEN,
    )
    .await;
    let client = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(client)));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let homeserver_url = accepted_local_url(&server);

    let first = context
        .manager
        .login_password(&homeserver_url, "@alice:example.org", PASSWORD)
        .await?;
    assert!(matches!(
        first,
        LoginResult::Success { ref client_id } if client_id == PASSWORD_CLIENT_ID
    ));
    let first_runtime = context
        .manager
        .get_runtime(PASSWORD_CLIENT_ID)
        .expect("first login registers one runtime");
    let first_session = first_runtime.session();
    let first_space_service = context
        .manager
        .resolve_authenticated_client(Some(PASSWORD_CLIENT_ID))?
        .spaces()
        .service_for_test()
        .await?;
    let first_persisted = persisted_sessions(context.data_dir())?;

    let second = context
        .manager
        .login_password(
            &homeserver_url,
            "@alice:example.org",
            "must-not-reach-the-server",
        )
        .await?;

    assert!(
        matches!(second, LoginResult::AlreadyLoggedIn { ref client_id } if client_id == PASSWORD_CLIENT_ID)
    );
    let current_runtime = context
        .manager
        .get_runtime(PASSWORD_CLIENT_ID)
        .expect("live runtime remains registered");
    assert!(Arc::ptr_eq(&current_runtime, &first_runtime));
    assert!(Arc::ptr_eq(&current_runtime.session(), &first_session));
    let current_space_service = current_runtime
        .initialized_space_service_for_test()
        .await
        .expect("live runtime preserves its initialized space service");
    assert!(Arc::ptr_eq(&current_space_service, &first_space_service));
    assert_eq!(persisted_sessions(context.data_dir())?, first_persisted);
    assert_eq!(factory.requests().len(), 1);
    assert_eq!(
        exact_login_body(&server).await,
        json!({
            "type": "m.login.password",
            "identifier": {
                "type": "m.id.user",
                "user": "@alice:example.org"
            },
            "password": PASSWORD,
            "initial_device_display_name": "Tungstn Desktop"
        })
    );
    Ok(())
}

#[tokio::test]
async fn sso_relogin_revokes_only_candidate_and_preserves_registered_session() -> Result<()> {
    const CLIENT_ID: &str = "sso@example.org";
    const FIRST_DEVICE_ID: &str = "FIRST_SSO_DEVICE";
    const FIRST_ACCESS_TOKEN: &str = "first-sso-access-token";

    let server = MatrixMockServer::new().await;
    mount_login_support(&server).await;
    mount_login_response(
        &server,
        json!({
            "type": "m.login.token",
            "token": "first-one-time-token",
            "initial_device_display_name": "Tungstn Desktop"
        }),
        "@sso:example.org",
        FIRST_DEVICE_ID,
        FIRST_ACCESS_TOKEN,
    )
    .await;
    mount_login_response(
        &server,
        json!({
            "type": "m.login.token",
            "token": "second-one-time-token",
            "initial_device_display_name": "Tungstn Desktop"
        }),
        "@sso:example.org",
        "SECOND_SSO_DEVICE",
        "second-sso-access-token",
    )
    .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .and(wiremock::matchers::header(
            "authorization",
            "Bearer second-sso-access-token",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    let first_temporary = server.client_builder().unlogged().build().await;
    let first_persistent = server.client_builder().unlogged().build().await;
    let second_temporary = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning_in_order([
        Ok(first_temporary),
        Ok(first_persistent),
        Ok(second_temporary),
    ]));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let homeserver_url = accepted_local_url(&server);

    let first = context
        .manager
        .login_sso_token(&homeserver_url, "first-one-time-token")
        .await?;
    assert!(matches!(
        first,
        LoginResult::Success { ref client_id } if client_id == CLIENT_ID
    ));
    let first_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("first login registers one runtime");
    let first_session = first_runtime.session();
    let first_persisted = persisted_sessions(context.data_dir())?;

    let second = context
        .manager
        .login_sso_token(&homeserver_url, "second-one-time-token")
        .await?;

    assert!(
        matches!(second, LoginResult::AlreadyLoggedIn { ref client_id } if client_id == CLIENT_ID)
    );
    let current_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("live runtime remains registered");
    assert!(Arc::ptr_eq(&current_runtime, &first_runtime));
    assert!(Arc::ptr_eq(&current_runtime.session(), &first_session));
    assert_eq!(persisted_sessions(context.data_dir())?, first_persisted);
    assert_eq!(
        first_persisted,
        json!([{
            "client_id": CLIENT_ID,
            "homeserver_url": first_session.client.homeserver().to_string(),
            "user_id": "@sso:example.org",
            "device_id": FIRST_DEVICE_ID,
            "access_token": FIRST_ACCESS_TOKEN,
            "refresh_token": null,
            "invalidated": false,
            "soft_logout": false
        }])
    );

    let requests = factory.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].store, AuthenticationClientStore::InMemory);
    assert_eq!(requests[2].store, AuthenticationClientStore::InMemory);
    assert_eq!(
        requests[1].store,
        AuthenticationClientStore::Sqlite(context.data_dir().join(CLIENT_ID))
    );
    assert!(temporary_sso_stores(context.data_dir())?.is_empty());

    assert_eq!(
        login_bodies(&server).await,
        vec![
            json!({
                "type": "m.login.token",
                "token": "first-one-time-token",
                "initial_device_display_name": "Tungstn Desktop"
            }),
            json!({
                "type": "m.login.token",
                "token": "second-one-time-token",
                "initial_device_display_name": "Tungstn Desktop"
            })
        ]
    );
    Ok(())
}
