use std::{sync::Arc, time::Duration};

use matrix_sdk::{
    AuthSession, SessionChange,
    authentication::SessionTokens,
    test_utils::{
        client::{mock_matrix_session, oauth::mock_session},
        mocks::MatrixMockServer,
    },
};
use serde_json::json;
use tungstn_ipc_types::{LoginResult, LogoutServerRevocation};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{header, method, path},
};

use super::SessionCallbacks;
use crate::{
    auth::{
        client_factory::{
            AuthenticationClientBuildRequest, AuthenticationClientFactory,
            SdkAuthenticationClientFactory,
        },
        session::StoredSession,
        test_support::{AuthenticationTestContext, RecordingAuthenticationClientFactory},
    },
    client::{ClientManager, ClientSession},
};

const CLIENT_ID: &str = "alice@example.org";

#[path = "oauth_test_server.rs"]
mod tls;

fn tokens(access: &str, refresh: &str) -> SessionTokens {
    SessionTokens {
        access_token: access.to_owned(),
        refresh_token: Some(refresh.to_owned()),
    }
}

async fn prepared_oauth(
    context: &AuthenticationTestContext,
    server: &MatrixMockServer,
) -> anyhow::Result<Arc<ClientSession>> {
    server.mock_versions().ok().mount().await;
    let client = SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::in_memory(
            url::Url::parse(&crate::auth::test_support::accepted_local_url(server))?,
        ))
        .await?;
    prepared_oauth_client(context, client).await
}

async fn prepared_oauth_client(
    context: &AuthenticationTestContext,
    client: matrix_sdk::Client,
) -> anyhow::Result<Arc<ClientSession>> {
    let session = context.manager.prepare_client_session(CLIENT_ID, client)?;
    session
        .client
        .restore_session(mock_session(tokens("old-access", "old-refresh")))
        .await?;
    std::fs::create_dir_all(context.data_dir().join(CLIENT_ID))?;
    Ok(session)
}

async fn active_oauth(
    context: &AuthenticationTestContext,
    server: &MatrixMockServer,
) -> anyhow::Result<Arc<ClientSession>> {
    let session = prepared_oauth(context, server).await?;
    assert!(context.manager.commit_client_session(session.clone())?);
    Ok(session)
}

fn callbacks(
    context: &AuthenticationTestContext,
    session: &Arc<ClientSession>,
) -> SessionCallbacks {
    SessionCallbacks {
        manager: Arc::downgrade(&context.manager),
        session: Arc::downgrade(session),
        pending_restore: None,
    }
}

fn stored(context: &AuthenticationTestContext) -> StoredSession {
    context
        .manager
        .stored_session(CLIENT_ID)
        .expect("persisted fixture session")
}

#[tokio::test]
async fn oauth_automatic_refresh_survives_restart_with_registration_and_revokes_via_oauth()
-> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let session = active_oauth(&context, &server).await?;
    let tls = tls::RevocationServer::start().await?;
    let mut metadata = server.oauth().server_metadata();
    metadata.token_endpoint =
        url::Url::parse(&crate::auth::test_support::accepted_local_url(&server))?
            .join("/oauth2/token")?;
    metadata.revocation_endpoint = tls.endpoint.clone();
    server
        .oauth()
        .mock_server_metadata()
        .respond_with(ResponseTemplate::new(200).set_body_json(metadata))
        .mount()
        .await;
    server
        .oauth()
        .mock_token()
        .ok_with_tokens("new-access", "new-refresh")
        .expect(1)
        .mount()
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .and(header("authorization", "Bearer old-access"))
        .respond_with(ResponseTemplate::new(401).set_body_json(
            json!({"errcode": "M_UNKNOWN_TOKEN", "error": "expired fixture", "soft_logout": true}),
        ))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .and(header("authorization", "Bearer new-access"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"user_id": session.client.user_id()})),
        )
        .expect(1)
        .mount(&server)
        .await;
    session.client.whoami().await?;
    assert_eq!(stored(&context).access_token, "new-access");
    assert_eq!(
        stored(&context).refresh_token.as_deref(),
        Some("new-refresh")
    );
    assert_eq!(
        callbacks(&context, &session)
            .reload()
            .map_err(anyhow::Error::from_boxed)?,
        tokens("new-access", "new-refresh")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&context.manager.sessions_path)?
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    let http = tls.http.clone();
    let cold_client = server
        .client_builder()
        .unlogged()
        .on_builder(|builder| builder.http_client(http))
        .build()
        .await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(
        cold_client,
    )));
    let restarted = Arc::new(ClientManager::new_with_authentication_client_factory(
        context.data_dir().to_owned(),
        context.manager.events.clone(),
        context.manager.search.clone(),
        factory,
    )?);
    assert_eq!(restarted.restore_sessions().await, vec![CLIENT_ID]);
    let restored = restarted
        .get_client(CLIENT_ID)
        .expect("restored OAuth runtime");
    let AuthSession::OAuth(oauth) = restored.client.session().expect("SDK session") else {
        panic!("OAuth session restored as Matrix auth");
    };
    assert_eq!(oauth.client_id.as_str(), "test_client_id");
    assert_eq!(oauth.user.tokens, tokens("new-access", "new-refresh"));
    server.mock_logout().ok().expect(0).mount().await;
    let outcome = restarted.logout(CLIENT_ID).await?;
    assert_eq!(outcome.server_revocation, LogoutServerRevocation::Revoked);
    assert!(restarted.stored_session(CLIENT_ID).is_none());
    tls.assert_revoked("new-access").await?;
    Ok(())
}

#[tokio::test]
async fn sdk_refuses_a_private_token_endpoint_from_remote_metadata() -> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let session = prepared_oauth(&context, &server).await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut metadata = server.oauth().server_metadata();
    metadata.token_endpoint =
        url::Url::parse(&format!("https://{}/oauth2/token", listener.local_addr()?))?;
    server
        .oauth()
        .mock_server_metadata()
        .respond_with(ResponseTemplate::new(200).set_body_json(metadata))
        .mount()
        .await;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        tokio::select! {
            result = session.client.refresh_access_token() => assert!(result.is_err()),
            _ = listener.accept() => panic!("SDK connected to the denied endpoint"),
        }
    })
    .await?;
    Ok(())
}

#[tokio::test]
async fn missing_rotated_refresh_token_preserves_the_previous_token() -> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let session = active_oauth(&context, &server).await?;
    crate::auth::test_support::mount_refresh_metadata(&server).await;
    server
        .oauth()
        .mock_token()
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": "new-access", "token_type": "Bearer"
        })))
        .expect(1)
        .mount()
        .await;
    session.client.refresh_access_token().await?;
    assert_eq!(stored(&context).access_token, "new-access");
    assert_eq!(
        stored(&context).refresh_token.as_deref(),
        Some("old-refresh")
    );
    Ok(())
}

#[tokio::test]
async fn failed_runtime_generation_publication_does_not_commit_credentials() -> anyhow::Result<()> {
    use sha2::{Digest, Sha256};
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let session = prepared_oauth(&context, &server).await?;
    let hash = Sha256::digest(session.id.as_bytes());
    std::fs::create_dir(
        context
            .data_dir()
            .join(format!(".account-runtime-{hash:x}")),
    )?;
    assert!(
        context
            .manager
            .commit_client_session(session.clone())
            .is_err()
    );
    assert!(context.manager.get_client(&session.id).is_none());
    assert!(context.manager.read_sessions().is_empty());
    Ok(())
}

#[tokio::test]
async fn refresh_before_adoption_is_checkpointed_from_sdk_memory() -> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let session = prepared_oauth(&context, &server).await?;
    crate::auth::test_support::mount_refresh_metadata(&server).await;
    server
        .oauth()
        .mock_token()
        .ok_with_tokens("pending-access", "pending-refresh")
        .mount()
        .await;
    session.client.refresh_access_token().await?;
    assert!(context.manager.read_sessions().is_empty());
    assert!(callbacks(&context, &session).reload().is_err());
    assert!(context.manager.commit_client_session(session.clone())?);
    assert_eq!(stored(&context).access_token, "pending-access");
    assert_eq!(
        stored(&context).refresh_token.as_deref(),
        Some("pending-refresh")
    );
    Ok(())
}

#[tokio::test]
async fn failed_pending_restore_bars_old_tokens_and_a_successful_checkpoint_can_recover()
-> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let initial = prepared_oauth(&context, &server).await?;
    context.manager.save_session(&StoredSession::from_client(
        CLIENT_ID,
        &initial.client,
        None,
    )?);
    drop(initial);
    let sentinel = context
        .data_dir()
        .join(CLIENT_ID)
        .join("crypto-store-sentinel");
    std::fs::write(&sentinel, "preserve crypto state")?;
    let client = server.client_builder().unlogged().build().await;
    let restoring = context
        .manager
        .prepare_restoring_client_session(CLIENT_ID, client, None)?;
    restoring
        .session
        .client
        .restore_session(stored(&context).into_auth_session()?)
        .await?;
    crate::auth::test_support::mount_refresh_metadata(&server).await;
    server
        .oauth()
        .mock_token()
        .ok_with_tokens("pending-access", "pending-refresh")
        .mount()
        .await;
    restoring.session.client.refresh_access_token().await?;
    assert!(stored(&context).invalidated);
    let retained = restoring.session.clone();
    drop(restoring); // Initialization/adoption failed after the SDK rotated tokens.
    assert!(stored(&context).invalidated && stored(&context).soft_logout);
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let restarted = Arc::new(ClientManager::new_with_authentication_client_factory(
        context.data_dir().to_owned(),
        context.manager.events.clone(),
        context.manager.search.clone(),
        factory.clone(),
    )?);
    assert!(restarted.restore_sessions().await.is_empty());
    assert!(factory.requests().is_empty());
    assert!(sentinel.exists());
    // An explicit successful adoption persists the current pair and clears the barrier.
    assert!(context.manager.commit_client_session(retained)?);
    assert!(!stored(&context).invalidated);
    assert_eq!(
        stored(&context).refresh_token.as_deref(),
        Some("pending-refresh")
    );
    Ok(())
}

#[tokio::test]
async fn cancelled_restore_bars_restart_before_late_sdk_refresh_can_finish() -> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let initial = prepared_oauth(&context, &server).await?;
    context.manager.save_session(&StoredSession::from_client(
        CLIENT_ID,
        &initial.client,
        None,
    )?);
    drop(initial);
    let client = server.client_builder().unlogged().build().await;
    let restoring = context
        .manager
        .prepare_restoring_client_session(CLIENT_ID, client, None)?;
    restoring
        .session
        .client
        .restore_session(stored(&context).into_auth_session()?)
        .await?;
    let retained = restoring.session.clone();
    drop(restoring);
    assert!(stored(&context).invalidated);
    crate::auth::test_support::mount_refresh_metadata(&server).await;
    server
        .oauth()
        .mock_token()
        .ok_with_tokens("late-access", "late-refresh")
        .mount()
        .await;
    retained.client.refresh_access_token().await?;
    assert!(stored(&context).invalidated);
    assert_eq!(stored(&context).access_token, "old-access");
    assert!(callbacks(&context, &retained).save().is_err());
    Ok(())
}

#[tokio::test]
async fn matrix_refresh_uses_legacy_endpoint_and_persists_both_tokens() -> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let client = server.client_builder().unlogged().build().await;
    let session = context.manager.prepare_client_session(CLIENT_ID, client)?;
    let mut matrix = mock_matrix_session();
    matrix.tokens = tokens("old-access", "old-refresh");
    session.client.restore_session(matrix).await?;
    assert!(context.manager.commit_client_session(session.clone())?);
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/refresh"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": "matrix-access", "refresh_token": "matrix-refresh"
        })))
        .expect(1)
        .mount(&server)
        .await;
    session.client.refresh_access_token().await?;
    assert_eq!(stored(&context).access_token, "matrix-access");
    assert_eq!(
        stored(&context).refresh_token.as_deref(),
        Some("matrix-refresh")
    );
    assert!(stored(&context).is_matrix());
    Ok(())
}

#[tokio::test]
async fn failed_refresh_checkpoint_blocks_restart_preserves_store_and_can_recover()
-> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let session = active_oauth(&context, &server).await?;
    let sentinel = context
        .data_dir()
        .join(CLIENT_ID)
        .join("crypto-store-sentinel");
    std::fs::write(&sentinel, "retain this device")?;
    context
        .manager
        .fail_session_writes
        .store(true, std::sync::atomic::Ordering::Relaxed);
    crate::auth::test_support::mount_refresh_metadata(&server).await;
    server
        .oauth()
        .mock_token()
        .ok_with_tokens("new-access", "new-refresh")
        .mount()
        .await;
    // The SDK deliberately reports success even if its save callback fails.
    session.client.refresh_access_token().await?;
    assert_eq!(
        session
            .client
            .session_tokens()
            .expect("tokens")
            .access_token,
        "new-access"
    );
    assert!(stored(&context).invalidated);
    assert!(stored(&context).soft_logout);
    assert!(callbacks(&context, &session).reload().is_err());
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let restarted = Arc::new(ClientManager::new_with_authentication_client_factory(
        context.data_dir().to_owned(),
        context.manager.events.clone(),
        context.manager.search.clone(),
        factory.clone(),
    )?);
    let restore = restarted.restore_sessions_with_status().await;
    assert!(restore.client_ids.is_empty());
    assert_eq!(restore.soft_logout_client_ids, [CLIENT_ID]);
    assert!(factory.requests().is_empty());
    assert!(sentinel.exists());
    context
        .manager
        .fail_session_writes
        .store(false, std::sync::atomic::Ordering::Relaxed);
    callbacks(&context, &session)
        .save()
        .map_err(anyhow::Error::from_boxed)?;
    assert!(!stored(&context).invalidated);
    assert_eq!(
        stored(&context).refresh_token.as_deref(),
        Some("new-refresh")
    );
    assert!(!context.data_dir().join("sessions.json.tmp").exists());
    Ok(())
}

#[tokio::test]
async fn same_id_replacement_rejects_both_callbacks_from_retained_session() -> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let old = active_oauth(&context, &server).await?;
    let next = prepared_oauth(&context, &server).await?;
    context.manager.replace_session_for_test(next.clone());
    let mut replacement = StoredSession::from_client(CLIENT_ID, &next.client, None)?;
    replacement.access_token = "replacement-access".to_owned();
    context.manager.save_session(&replacement);
    crate::auth::test_support::mount_refresh_metadata(&server).await;
    server
        .oauth()
        .mock_token()
        .ok_with_tokens("stale-access", "stale-refresh")
        .mount()
        .await;
    old.client.refresh_access_token().await?;
    assert!(callbacks(&context, &old).reload().is_err());
    assert!(callbacks(&context, &old).save().is_err());
    assert_eq!(stored(&context).access_token, "replacement-access");
    assert!(Arc::ptr_eq(
        &context.manager.get_client(CLIENT_ID).expect("replacement"),
        &next
    ));
    Ok(())
}

#[tokio::test]
async fn invalidation_retires_callback_authority_for_soft_and_hard_logout() -> anyhow::Result<()> {
    use crate::sync::{
        SessionInvalidation, SessionInvalidationDecision, SessionInvalidationHandler, SyncService,
    };
    for soft_logout in [true, false] {
        let server = MatrixMockServer::new().await;
        let context = AuthenticationTestContext::new()?;
        let session = active_oauth(&context, &server).await?;
        let runtime = context
            .manager
            .get_runtime(CLIENT_ID)
            .expect("registered runtime");
        let sync = SyncService::new(
            session.clone(),
            CLIENT_ID.to_owned(),
            context.manager.events.clone(),
            context.manager.search.clone(),
            SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
        )
        .await?;
        let runtime_id = sync.runtime_id();
        context
            .manager
            .register_sync_service(CLIENT_ID, &runtime, sync)?;
        let decision = context
            .manager
            .teardown_invalidated_session(SessionInvalidation {
                client_id: CLIENT_ID.to_owned(),
                runtime_id,
                soft_logout,
            })
            .await?;
        let SessionInvalidationDecision::Applied(permit) = decision else {
            panic!("current generation must be invalidated");
        };
        drop(permit);
        crate::auth::test_support::mount_refresh_metadata(&server).await;
        server
            .oauth()
            .mock_token()
            .ok_with_tokens("stale-access", "stale-refresh")
            .mount()
            .await;
        session.client.refresh_access_token().await?;
        assert!(callbacks(&context, &session).reload().is_err());
        assert!(callbacks(&context, &session).save().is_err());
        assert!(context.manager.get_client(CLIENT_ID).is_none());
        if soft_logout {
            let stored = stored(&context);
            assert!(stored.invalidated && stored.soft_logout);
            assert_eq!(stored.access_token, "old-access");
        } else {
            assert!(context.manager.read_sessions().is_empty());
        }
    }
    Ok(())
}

#[tokio::test]
async fn oauth_candidate_cleanup_uses_revocation_and_preserves_the_retained_account()
-> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let retained = active_oauth(&context, &server).await?;
    let tls = tls::RevocationServer::start().await?;
    let http = tls.http.clone();
    let client = server
        .client_builder()
        .unlogged()
        .on_builder(|builder| builder.http_client(http))
        .build()
        .await;
    let candidate = context.manager.prepare_client_session(CLIENT_ID, client)?;
    let mut candidate_auth = mock_session(tokens("candidate-access", "candidate-refresh"));
    candidate_auth.user.meta.device_id = "CANDIDATE".into();
    candidate.client.restore_session(candidate_auth).await?;
    let mut metadata = server.oauth().server_metadata();
    metadata.token_endpoint =
        url::Url::parse(&crate::auth::test_support::accepted_local_url(&server))?
            .join("/oauth2/token")?;
    metadata.revocation_endpoint = tls.endpoint.clone();
    server
        .oauth()
        .mock_server_metadata()
        .respond_with(ResponseTemplate::new(200).set_body_json(metadata))
        .mount()
        .await;
    server.mock_logout().ok().expect(0).mount().await;
    let result =
        crate::auth::sso::discard_candidate(&candidate.client, Ok(LoginResult::Cancelled)).await?;
    assert!(matches!(result, LoginResult::Cancelled));
    assert!(Arc::ptr_eq(
        &context.manager.get_client(CLIENT_ID).expect("retained"),
        &retained
    ));
    assert_eq!(stored(&context).access_token, "old-access");
    tls.assert_revoked("candidate-access").await?;
    Ok(())
}

#[tokio::test]
async fn unknown_token_with_invalid_grant_notifies_invalidation_but_service_failure_does_not()
-> anyhow::Result<()> {
    for (status, body, invalidated) in [
        (400, json!({"error": "invalid_grant"}), true),
        (503, json!({"error": "temporarily_unavailable"}), false),
    ] {
        let server = MatrixMockServer::new().await;
        let context = AuthenticationTestContext::new()?;
        let session = active_oauth(&context, &server).await?;
        crate::auth::test_support::mount_refresh_metadata(&server).await;
        server
            .oauth()
            .mock_token()
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .mount()
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v3/account/whoami"))
            .respond_with(
                ResponseTemplate::new(401)
                    .set_body_json(json!({"errcode": "M_UNKNOWN_TOKEN", "error": "expired fixture", "soft_logout": true})),
            )
            .mount(&server)
            .await;
        let mut changes = session.client.subscribe_to_session_changes();
        assert!(session.client.whoami().await.is_err());
        assert_eq!(
            matches!(changes.try_recv(), Ok(SessionChange::UnknownToken(_))),
            invalidated
        );
        assert_eq!(stored(&context).access_token, "old-access");
    }
    Ok(())
}

struct ResponseRelease(Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>);

#[cfg(unix)]
#[tokio::test]
async fn refresh_with_unreadable_credentials_still_blocks_stale_restart() -> anyhow::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    let server = MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let session = active_oauth(&context, &server).await?;
    let sentinel = context
        .data_dir()
        .join(CLIENT_ID)
        .join("crypto-store-sentinel");
    std::fs::write(&sentinel, "retain this device")?;
    crate::auth::test_support::mount_refresh_metadata(&server).await;
    server
        .oauth()
        .mock_token()
        .ok_with_tokens("new-access", "new-refresh")
        .expect(1)
        .mount()
        .await;

    // A readable parent directory still permits a durable restart barrier even
    // when the credential file itself temporarily cannot be read.
    std::fs::set_permissions(
        &context.manager.sessions_path,
        std::fs::Permissions::from_mode(0o000),
    )?;
    assert!(std::fs::read_to_string(&context.manager.sessions_path).is_err());
    let refresh = session.client.refresh_access_token().await;
    std::fs::set_permissions(
        &context.manager.sessions_path,
        std::fs::Permissions::from_mode(0o600),
    )?;
    refresh?;
    assert_eq!(
        session
            .client
            .session_tokens()
            .expect("rotated SDK tokens")
            .access_token,
        "new-access"
    );
    assert!(
        sentinel.exists(),
        "a failed credential save must preserve crypto state"
    );
    let saved = stored(&context);
    assert!(
        saved.invalidated && saved.soft_logout,
        "a failed post-rotation credential read must durably prevent restoring old tokens"
    );
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let restarted = Arc::new(ClientManager::new_with_authentication_client_factory(
        context.data_dir().to_owned(),
        context.manager.events.clone(),
        context.manager.search.clone(),
        factory.clone(),
    )?);
    assert!(restarted.restore_sessions().await.is_empty());
    assert!(factory.requests().is_empty());
    Ok(())
}

impl Drop for ResponseRelease {
    fn drop(&mut self) {
        let (released, wake) = &*self.0;
        *released.lock().expect("response gate lock") = true;
        wake.notify_all();
    }
}

struct HeldTokenResponse {
    gate: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
    arrived: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

impl wiremock::Respond for HeldTokenResponse {
    fn respond(&self, _: &wiremock::Request) -> ResponseTemplate {
        if let Some(arrived) = self.arrived.lock().expect("arrival lock").take() {
            let _ = arrived.send(());
        }
        let (released, wake) = &*self.gate;
        let (released, _) = wake
            .wait_timeout_while(
                released.lock().expect("response gate lock"),
                Duration::from_secs(10),
                |released| !*released,
            )
            .expect("response gate wait");
        assert!(*released, "the test must release the token response");
        ResponseTemplate::new(200).set_body_json(json!({
            "access_token": "late-access", "refresh_token": "late-refresh", "token_type": "Bearer"
        }))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn detached_refresh_after_logout_cannot_recreate_credentials() -> anyhow::Result<()> {
    let server = MatrixMockServer::new().await;
    let token_server = wiremock::MockServer::start().await;
    let context = AuthenticationTestContext::new()?;
    let tls = tls::RevocationServer::start().await?;
    let http = tls.http.clone();
    let client = server
        .client_builder()
        .unlogged()
        .on_builder(|builder| builder.http_client(http).handle_refresh_tokens())
        .build()
        .await;
    let session = prepared_oauth_client(&context, client).await?;
    assert!(context.manager.commit_client_session(session.clone())?);
    let oauth = server.oauth();
    let mut metadata = oauth.server_metadata();
    metadata.revocation_endpoint = tls.endpoint.clone();
    metadata.token_endpoint = url::Url::parse(&format!("{}/oauth2/token", token_server.uri()))?;
    oauth
        .mock_server_metadata()
        .respond_with(ResponseTemplate::new(200).set_body_json(metadata))
        .mount()
        .await;
    let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
    let release = ResponseRelease(gate.clone());
    let (arrived, received) = tokio::sync::oneshot::channel();
    Mock::given(method("POST"))
        .and(path("/oauth2/token"))
        .respond_with(HeldTokenResponse {
            gate,
            arrived: std::sync::Mutex::new(Some(arrived)),
        })
        .expect(1)
        .mount(&token_server)
        .await;
    let mut changes = session.client.subscribe_to_session_changes();
    let requester = {
        let session = session.clone();
        tokio::spawn(async move { session.client.refresh_access_token().await })
    };
    tokio::time::timeout(Duration::from_secs(5), received).await??;
    requester.abort();
    assert!(
        requester
            .await
            .expect_err("requester cancelled")
            .is_cancelled()
    );
    let outcome = context.manager.logout(CLIENT_ID).await?;
    assert_eq!(outcome.server_revocation, LogoutServerRevocation::Revoked);
    drop(release);
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), changes.recv()).await??,
        SessionChange::TokensRefreshed
    );
    assert_eq!(
        session
            .client
            .session_tokens()
            .expect("retained SDK client")
            .access_token,
        "late-access"
    );
    assert!(context.manager.get_client(CLIENT_ID).is_none());
    assert!(context.manager.read_sessions().is_empty());
    assert!(callbacks(&context, &session).save().is_err());
    assert!(callbacks(&context, &session).reload().is_err());
    tls.assert_revoked("old-access").await?;
    Ok(())
}
