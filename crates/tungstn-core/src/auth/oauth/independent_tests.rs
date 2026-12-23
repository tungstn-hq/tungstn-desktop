//! Adversarial lifecycle checks designed independently of the implementation.
use super::*;
use tokio::sync::Notify;
use wiremock::matchers::{body_string_contains, header};

#[tokio::test]
async fn initial_refresh_then_checkpoint_failure_revokes_the_rotated_candidate_token()
-> anyhow::Result<()> {
    let fixture = Fixture::new(false).await?;
    Mock::given(method("POST"))
        .and(path("/token"))
        .and(body_string_contains("grant_type=authorization_code"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"access_token":"synthetic-access", "refresh_token":"synthetic-refresh", "token_type":"Bearer"})))
        .expect(1)
        .mount(&fixture.server)
        .await;
    Mock::given(method("POST"))
        .and(path("/token"))
        .and(body_string_contains("grant_type=refresh_token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"access_token":"rotated-access", "refresh_token":"rotated-refresh", "token_type":"Bearer"})))
        .expect(1)
        .mount(&fixture.server)
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .and(header("authorization", "Bearer synthetic-access"))
        .respond_with(ResponseTemplate::new(401).set_body_json(
            json!({"errcode":"M_UNKNOWN_TOKEN", "error":"expired fixture", "soft_logout":true}),
        ))
        .with_priority(1)
        .expect(1)
        .mount(&fixture.server)
        .await;
    fixture.revocation(1).await;
    fixture
        .context
        .manager
        .fail_session_writes
        .store(true, std::sync::atomic::Ordering::Relaxed);
    let (id, response) = fixture.prepare(false).await?;
    let result = fixture
        .context
        .manager
        .complete_oauth_login(&id, &fixture.callback(&response))
        .await;
    assert!(result.is_err());
    assert!(!fixture.context.manager.is_logged_in());
    assert!(!fixture.context.data_dir().join("sessions.json").exists());
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("recorded requests");
    let revoked = requests
        .iter()
        .find(|request| request.url.path() == "/revoke")
        .expect("candidate revocation");
    let fields: std::collections::HashMap<_, _> =
        url::form_urlencoded::parse(&revoked.body).collect();
    assert_eq!(
        fields.get("token").map(|token| token.as_ref()),
        Some("rotated-access")
    );
    Ok(())
}

#[tokio::test]
async fn checkpoint_failure_revokes_oauth_candidate_and_keeps_account_absent() -> anyhow::Result<()>
{
    let fixture = Fixture::new(false).await?;
    fixture.tokens(1).await;
    fixture.revocation(1).await;
    fixture
        .context
        .manager
        .fail_session_writes
        .store(true, std::sync::atomic::Ordering::Relaxed);
    let (id, response) = fixture.prepare(false).await?;
    let result = fixture
        .context
        .manager
        .complete_oauth_login(&id, &fixture.callback(&response))
        .await;
    assert!(result.is_err());
    assert!(!fixture.context.manager.is_logged_in());
    assert!(
        fixture
            .context
            .manager
            .stored_session("alice@example.org")
            .is_none()
    );
    assert!(!fixture.context.data_dir().join("sessions.json").exists());
    Ok(())
}

#[tokio::test]
async fn cancelling_after_token_request_revokes_without_adopting() -> anyhow::Result<()> {
    let fixture = Fixture::new(false).await?;
    let arrived = Arc::new(Notify::new());
    let notify = arrived.clone();
    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(100))
                .set_body_json(json!({"access_token":"synthetic-access", "refresh_token":"synthetic-refresh", "token_type":"Bearer"}))
        })
        .expect(1)
        .mount(&fixture.server)
        .await;
    fixture.revocation(1).await;
    let (id, response) = fixture.prepare(false).await?;
    let callback = fixture.callback(&response);
    let completion = fixture.context.manager.complete_oauth_login(&id, &callback);
    tokio::pin!(completion);
    tokio::select! {
        () = arrived.notified() => {},
        result = &mut completion => panic!("exchange completed before cancellation: {result:?}"),
    }
    fixture.context.manager.cancel_oauth_login(&id).await;
    assert!(matches!(completion.await?, LoginResult::Cancelled));
    assert!(!fixture.context.manager.is_logged_in());
    assert!(!fixture.context.data_dir().join("sessions.json").exists());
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
async fn whoami_and_revocation_failure_returns_actionable_sanitized_cleanup_outcome()
-> anyhow::Result<()> {
    let fixture = Fixture::new(false).await?;
    fixture.tokens(1).await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .respond_with(ResponseTemplate::new(403).set_body_json(
            json!({"errcode":"M_FORBIDDEN", "error":"synthetic-private-provider-detail"}),
        ))
        .with_priority(1)
        .mount(&fixture.server)
        .await;
    Mock::given(method("POST"))
        .and(path("/revoke"))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({"error":"invalid_request", "error_description":"synthetic-private-provider-detail"})))
        .expect(1)
        .mount(&fixture.server)
        .await;
    let (id, response) = fixture.prepare(false).await?;
    let result = fixture
        .context
        .manager
        .complete_oauth_login(&id, &fixture.callback(&response))
        .await?;
    assert!(matches!(result, LoginResult::SsoCleanupFailed { .. }));
    let wire = serde_json::to_string(&result)?;
    assert!(
        !wire.contains("synthetic-private")
            && !wire.contains("synthetic-access")
            && !wire.contains("synthetic-refresh")
    );
    assert!(!fixture.context.manager.is_logged_in());
    assert!(!fixture.context.data_dir().join("sessions.json").exists());
    Ok(())
}

#[tokio::test]
async fn duplicate_oauth_account_preserves_runtime_and_checkpoint_and_revokes_candidate()
-> anyhow::Result<()> {
    let fixture = Fixture::new(false).await?;
    let retained_client = fixture.server.client_builder().build().await;
    let user_id = retained_client
        .user_id()
        .expect("retained fixture user")
        .to_owned();
    let client_id = client_id_for_user_id(&user_id);
    let retained = fixture
        .context
        .manager
        .prepare_client_session(&client_id, retained_client)?;
    assert!(fixture.context.manager.commit_client_session(retained)?);
    let original = fixture
        .context
        .manager
        .get_runtime(&client_id)
        .expect("retained runtime");
    let checkpoint = std::fs::read(fixture.context.data_dir().join("sessions.json"))?;
    fixture.tokens(1).await;
    fixture.revocation(1).await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"user_id":user_id})))
        .with_priority(1)
        .mount(&fixture.server)
        .await;
    let (id, response) = fixture.prepare(false).await?;
    let result = fixture
        .context
        .manager
        .complete_oauth_login(&id, &fixture.callback(&response))
        .await?;
    assert!(
        matches!(result, LoginResult::AlreadyLoggedIn { client_id: result_id } if result_id == client_id)
    );
    assert!(Arc::ptr_eq(
        &original,
        &fixture
            .context
            .manager
            .get_runtime(&client_id)
            .expect("preserved runtime")
    ));
    assert_eq!(
        std::fs::read(fixture.context.data_dir().join("sessions.json"))?,
        checkpoint
    );
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("recorded requests");
    let revoked = requests
        .iter()
        .find(|request| request.url.path() == "/revoke")
        .expect("candidate revocation");
    let fields: std::collections::HashMap<_, _> =
        url::form_urlencoded::parse(&revoked.body).collect();
    assert_eq!(
        fields.get("token").map(|token| token.as_ref()),
        Some("synthetic-access")
    );
    assert_eq!(
        fields.get("token_type_hint").map(|hint| hint.as_ref()),
        Some("access_token")
    );
    Ok(())
}
