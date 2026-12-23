use std::sync::Arc;

use tokio::sync::Notify;
use wiremock::matchers::header;

use super::*;

const CLIENT_ID: &str = "sso@example.org";

#[tokio::test]
async fn a_server_returning_the_retained_device_cannot_make_cleanup_revoke_it() -> Result<()> {
    let server = MatrixMockServer::new().await;
    mount_login_support(&server).await;
    for token in ["first", "repeated"] {
        mount_login_response(
            &server,
            json!({
                "type": "m.login.token", "token": token,
                "initial_device_display_name": "Tungstn Desktop"
            }),
            "@sso:example.org",
            "RETAINED",
            &format!("access-{token}"),
        )
        .await;
    }
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(0)
        .mount(&server)
        .await;
    let context = AuthenticationTestContext::new()?;
    let url = accepted_local_url(&server);
    context.manager.login_sso_token(&url, "first").await?;
    let original = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("retained runtime");
    let stored = persisted_sessions(context.data_dir())?;
    assert!(matches!(
        context.manager.login_sso_token(&url, "repeated").await?,
        LoginResult::AlreadyLoggedIn { .. }
    ));
    assert!(Arc::ptr_eq(
        &original,
        &context
            .manager
            .get_runtime(CLIENT_ID)
            .expect("retained runtime")
    ));
    assert_eq!(persisted_sessions(context.data_dir())?, stored);
    Ok(())
}

async fn candidate_login(server: &MatrixMockServer, token: &str, arrived: Arc<Notify>) {
    let token = token.to_owned();
    Mock::given(method("POST"))
        .and(path(LOGIN_PATH))
        .and(body_json(json!({
            "type": "m.login.token", "token": token,
            "initial_device_display_name": "Tungstn Desktop"
        })))
        .respond_with(move |_: &wiremock::Request| {
            arrived.notify_one();
            ResponseTemplate::new(200).set_body_json(json!({
                "user_id": "@sso:example.org", "device_id": token,
                "access_token": format!("access-{token}"),
            }))
        })
        .expect(1)
        .mount(server)
        .await;
}

async fn revoke(server: &MatrixMockServer, token: &str, status: u16) {
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .and(header("authorization", format!("Bearer access-{token}")))
        .respond_with(
            ResponseTemplate::new(status).set_body_json(if status == 200 {
                json!({})
            } else {
                json!({ "errcode": "M_FORBIDDEN", "error": "must not expose server details" })
            }),
        )
        .expect(1)
        .mount(server)
        .await;
}

#[tokio::test]
async fn cancelled_and_replayed_attempts_never_exchange_a_token() -> Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let url = accepted_local_url(&server);
    let attempt = context.manager.begin_sso_login();
    context.manager.cancel_sso_login(&attempt);
    for id in [&attempt, "unknown-attempt"] {
        assert!(matches!(
            context
                .manager
                .complete_sso_login(id, &url, "unused")
                .await?,
            LoginResult::Cancelled
        ));
    }
    assert!(login_bodies(&server).await.is_empty());

    mount_login_support(&server).await;
    candidate_login(&server, "FIRST", Arc::new(Notify::new())).await;
    let attempt = context.manager.begin_sso_login();
    assert!(matches!(
        context
            .manager
            .complete_sso_login(&attempt, &url, "FIRST")
            .await?,
        LoginResult::Success { .. }
    ));
    assert!(matches!(
        context
            .manager
            .complete_sso_login(&attempt, &url, "FIRST")
            .await?,
        LoginResult::Cancelled
    ));
    assert_eq!(login_bodies(&server).await.len(), 1);
    Ok(())
}

#[tokio::test]
async fn cancelled_exchange_revokes_candidate_before_returning_without_adoption() -> Result<()> {
    let server = MatrixMockServer::new().await;
    mount_login_support(&server).await;
    let arrived = Arc::new(Notify::new());
    candidate_login(&server, "CANCELLED", arrived.clone()).await;
    revoke(&server, "CANCELLED", 200).await;
    let context = AuthenticationTestContext::new()?;
    let url = accepted_local_url(&server);
    let attempt = context.manager.begin_sso_login();
    let transition = context.manager.session_transitions.lock(CLIENT_ID).await;
    let login = context
        .manager
        .complete_sso_login(&attempt, &url, "CANCELLED");
    tokio::pin!(login);
    tokio::select! {
        () = arrived.notified() => {},
        result = &mut login => panic!("adoption must wait for the transition: {result:?}"),
    }
    context.manager.cancel_sso_login(&attempt);
    drop(transition);
    assert!(matches!(login.await?, LoginResult::Cancelled));
    assert!(context.manager.get_client(CLIENT_ID).is_none());
    assert!(!context.data_dir().join("sessions.json").exists());
    assert!(temporary_sso_stores(context.data_dir())?.is_empty());
    Ok(())
}

#[tokio::test]
async fn concurrent_sign_ins_adopt_once_and_revoke_only_the_losing_device() -> Result<()> {
    let server = MatrixMockServer::new().await;
    mount_login_support(&server).await;
    for token in ["FIRST", "SECOND"] {
        candidate_login(&server, token, Arc::new(Notify::new())).await;
    }
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    let context = AuthenticationTestContext::new()?;
    let url = accepted_local_url(&server);
    let (first, second) = tokio::join!(
        context.manager.login_sso_token(&url, "FIRST"),
        context.manager.login_sso_token(&url, "SECOND"),
    );
    let outcomes = [first?, second?];
    assert_eq!(
        outcomes
            .iter()
            .filter(|r| matches!(r, LoginResult::Success { client_id } if client_id == CLIENT_ID))
            .count(),
        1
    );
    assert_eq!(outcomes.iter().filter(|r| matches!(r, LoginResult::AlreadyLoggedIn { client_id } if client_id == CLIENT_ID)).count(), 1);
    let retained = context
        .manager
        .get_client(CLIENT_ID)
        .expect("one adopted client");
    let device = retained
        .client
        .device_id()
        .expect("adopted device")
        .as_str();
    let discarded = if device == "FIRST" { "SECOND" } else { "FIRST" };
    let requests = server.received_requests().await.expect("recorded requests");
    let logout = requests
        .iter()
        .find(|r| r.url.path().ends_with("/logout"))
        .expect("candidate logout");
    assert_eq!(
        logout
            .headers
            .get("authorization")
            .expect("logout authorization"),
        &format!("Bearer access-{discarded}")
    );
    assert_eq!(
        persisted_sessions(context.data_dir())?
            .as_array()
            .expect("sessions array")
            .len(),
        1
    );
    assert!(temporary_sso_stores(context.data_dir())?.is_empty());
    Ok(())
}

#[tokio::test]
async fn failed_candidate_revocation_reports_device_without_replacing_retained_session()
-> Result<()> {
    let server = MatrixMockServer::new().await;
    mount_login_support(&server).await;
    for token in ["FIRST", "UNUSED"] {
        candidate_login(&server, token, Arc::new(Notify::new())).await;
    }
    revoke(&server, "UNUSED", 403).await;
    let context = AuthenticationTestContext::new()?;
    let url = accepted_local_url(&server);
    context.manager.login_sso_token(&url, "FIRST").await?;
    let retained = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("retained runtime");
    let before = persisted_sessions(context.data_dir())?;
    let result = context.manager.login_sso_token(&url, "UNUSED").await?;
    assert!(
        matches!(result, LoginResult::SsoCleanupFailed { ref user_id, ref device_id }
        if user_id == "@sso:example.org" && device_id == "UNUSED")
    );
    let wire = serde_json::to_string(&result)?;
    assert!(!wire.contains("access-") && !wire.contains("server details"));
    assert!(Arc::ptr_eq(
        &retained,
        &context
            .manager
            .get_runtime(CLIENT_ID)
            .expect("retained runtime")
    ));
    assert_eq!(persisted_sessions(context.data_dir())?, before);
    assert!(temporary_sso_stores(context.data_dir())?.is_empty());
    Ok(())
}

#[tokio::test]
async fn logout_cancels_an_inflight_exchange_without_resurrecting_the_account() -> Result<()> {
    let server = MatrixMockServer::new().await;
    mount_login_support(&server).await;
    candidate_login(&server, "FIRST", Arc::new(Notify::new())).await;
    let arrived = Arc::new(Notify::new());
    candidate_login(&server, "LATE", arrived.clone()).await;
    revoke(&server, "FIRST", 200).await;
    revoke(&server, "LATE", 200).await;
    let context = AuthenticationTestContext::new()?;
    let url = accepted_local_url(&server);
    context.manager.login_sso_token(&url, "FIRST").await?;
    let transition = context.manager.session_transitions.lock(CLIENT_ID).await;
    let login = context.manager.login_sso_token(&url, "LATE");
    tokio::pin!(login);
    tokio::select! {
        () = arrived.notified() => {},
        result = &mut login => panic!("duplicate must wait for transition: {result:?}"),
    }
    let logout = context.manager.logout(CLIENT_ID);
    tokio::pin!(logout);
    assert!(futures_util::poll!(&mut logout).is_pending());
    drop(transition);
    let (login, logout) = tokio::join!(login, logout);
    logout?;
    assert!(matches!(login?, LoginResult::Cancelled));
    assert!(context.manager.get_client(CLIENT_ID).is_none());
    assert_eq!(persisted_sessions(context.data_dir())?, json!([]));
    Ok(())
}
