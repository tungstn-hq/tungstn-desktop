use std::sync::Arc;

use super::*;
use crate::{
    auth::test_support::RecordingAuthenticationClientFactory,
    sync::{SessionInvalidationDecision, SessionInvalidationHandler, SyncService},
};

#[tokio::test]
async fn queued_logout_then_password_login_replaces_the_generation_in_order() -> Result<()> {
    const FIRST_DEVICE_ID: &str = "FIRST_PASSWORD_DEVICE";
    const SECOND_DEVICE_ID: &str = "SECOND_PASSWORD_DEVICE";
    const SECOND_ACCESS_TOKEN: &str = "second-password-access-token";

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
            "password": "first-password",
            "initial_device_display_name": "Tungstn Desktop"
        }),
        "@alice:example.org",
        FIRST_DEVICE_ID,
        "first-password-access-token",
    )
    .await;
    mount_login_response(
        &server,
        json!({
            "type": "m.login.password",
            "identifier": {
                "type": "m.id.user",
                "user": "@alice:example.org"
            },
            "password": "second-password",
            "initial_device_display_name": "Tungstn Desktop"
        }),
        "@alice:example.org",
        SECOND_DEVICE_ID,
        SECOND_ACCESS_TOKEN,
    )
    .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    let first_client = server.client_builder().unlogged().build().await;
    let second_client = server.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning_in_order([
        Ok(first_client),
        Ok(second_client),
    ]));
    let context = AuthenticationTestContext::with_factory(factory.clone())?;
    let homeserver_url = accepted_local_url(&server);

    let first = context
        .manager
        .login_password(&homeserver_url, "@alice:example.org", "first-password")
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
    let first_space_service_weak = Arc::downgrade(&first_space_service);
    let first_sync_service = SyncService::new(
        first_session.clone(),
        PASSWORD_CLIENT_ID.to_owned(),
        context.manager.events.clone(),
        context.manager.search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await?;
    context.manager.register_sync_service(
        PASSWORD_CLIENT_ID,
        &first_runtime,
        first_sync_service.clone(),
    )?;

    let transition = context
        .manager
        .session_transitions
        .lock(PASSWORD_CLIENT_ID)
        .await;
    let logout = context.manager.logout(PASSWORD_CLIENT_ID);
    tokio::pin!(logout);
    assert!(futures_util::poll!(&mut logout).is_pending());
    let second_login =
        context
            .manager
            .login_password(&homeserver_url, "@alice:example.org", "second-password");
    tokio::pin!(second_login);
    assert!(futures_util::poll!(&mut second_login).is_pending());
    assert_eq!(factory.requests().len(), 1);
    assert_eq!(login_bodies(&server).await.len(), 1);

    drop(transition);
    let (logout, second) = tokio::join!(logout, second_login);
    logout?;
    let second = second?;

    drop(first_space_service);
    assert!(first_space_service_weak.upgrade().is_none());
    assert!(first_runtime.sync_service().is_none());
    assert!(
        first_runtime
            .initialized_space_service_for_test()
            .await
            .is_none()
    );
    assert!(first_sync_service.clone().start().await.is_err());

    assert!(matches!(
        second,
        LoginResult::Success { ref client_id } if client_id == PASSWORD_CLIENT_ID
    ));
    let second_runtime = context
        .manager
        .get_runtime(PASSWORD_CLIENT_ID)
        .expect("second login registers a replacement runtime");
    let second_session = second_runtime.session();

    assert!(!Arc::ptr_eq(&second_runtime, &first_runtime));
    assert!(!Arc::ptr_eq(&second_session, &first_session));
    assert!(second_runtime.sync_service().is_none());
    assert_eq!(
        persisted_sessions(context.data_dir())?,
        json!([{
            "client_id": PASSWORD_CLIENT_ID,
            "homeserver_url": second_session.client.homeserver().to_string(),
            "user_id": "@alice:example.org",
            "device_id": SECOND_DEVICE_ID,
            "access_token": SECOND_ACCESS_TOKEN,
            "refresh_token": null,
            "invalidated": false,
            "soft_logout": false
        }])
    );
    assert_eq!(factory.requests().len(), 2);
    assert_eq!(login_bodies(&server).await.len(), 2);
    Ok(())
}
