use super::*;
use crate::error::{CoreError, SessionLifecycleError};
use tungstn_ipc_types::{LogoutLocalCleanup, LogoutServerRevocation};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path},
};

#[tokio::test]
async fn concurrent_logout_removes_one_generation_once() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    mock.mock_logout().ok().expect(1).mount().await;

    let transition = context.manager.session_transitions.lock(CLIENT_ID).await;
    let first = context.manager.logout(CLIENT_ID);
    tokio::pin!(first);
    assert!(futures_util::poll!(&mut first).is_pending());
    let second = context.manager.logout(CLIENT_ID);
    tokio::pin!(second);
    assert!(futures_util::poll!(&mut second).is_pending());
    drop(transition);

    let (first, second) = tokio::join!(first, second);

    let outcomes = [first, second];
    assert_eq!(
        outcomes.iter().filter(|outcome| outcome.is_ok()).count(),
        1,
        "exactly one queued logout must claim the generation"
    );
    let mut errors = outcomes.into_iter().filter_map(|outcome| outcome.err());
    let error = errors
        .next()
        .expect("one queued logout must observe removal");
    assert!(matches!(
        &error,
        CoreError::SessionLifecycle(SessionLifecycleError::ClientNotFound { client_id })
            if client_id == CLIENT_ID
    ));
    assert_eq!(error.to_string(), format!("Client not found: {CLIENT_ID}"));
    assert!(errors.next().is_none());
    assert!(context.manager.get_runtime(CLIENT_ID).is_none());
    assert!(context.manager.stored_session(CLIENT_ID).is_none());
    assert!(!context.data_dir.join(CLIENT_ID).exists());
    Ok(())
}

#[tokio::test]
async fn successful_logout_cleans_up_once_and_rejects_immediate_repeat() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    let space_service = context
        .manager
        .resolve_authenticated_client(Some(CLIENT_ID))?
        .spaces()
        .service_for_test()
        .await
        .expect("test client has one space service");
    let weak_space_service = Arc::downgrade(&space_service);
    let session = context
        .manager
        .get_client(CLIENT_ID)
        .expect("registered client session");
    let runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("registered client runtime");
    let sync_service = SyncService::new(
        session.clone(),
        CLIENT_ID.to_owned(),
        context.events.clone(),
        context.manager.search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await?;
    context
        .manager
        .register_sync_service(CLIENT_ID, &runtime, sync_service)?;
    drop(session);

    let mut app_events = context.events.subscribe();
    mock.mock_logout().ok().expect(1).mount().await;

    let outcome = context.manager.logout(CLIENT_ID).await?;
    assert_eq!(outcome.server_revocation, LogoutServerRevocation::Revoked);
    assert_eq!(outcome.local_credentials, LogoutLocalCleanup::Complete);
    assert_eq!(outcome.local_store, LogoutLocalCleanup::Complete);
    let repeated_error = context
        .manager
        .logout(CLIENT_ID)
        .await
        .expect_err("an already removed client must not be logged out twice");

    assert!(matches!(
        &repeated_error,
        CoreError::SessionLifecycle(SessionLifecycleError::ClientNotFound { client_id })
            if client_id == CLIENT_ID
    ));
    assert_eq!(
        repeated_error.to_string(),
        format!("Client not found: {CLIENT_ID}")
    );
    assert!(context.manager.get_client(CLIENT_ID).is_none());
    assert!(context.manager.registered_sync_service(CLIENT_ID).is_none());
    assert!(runtime.initialized_space_service_for_test().await.is_none());
    assert!(
        runtime.verification_is_closed_for_test(),
        "logout must close verification state on the retained runtime"
    );
    drop(space_service);
    assert!(
        weak_space_service.upgrade().is_none(),
        "logout must release the manager-owned space service"
    );
    assert!(context.manager.stored_session(CLIENT_ID).is_none());
    assert!(!context.data_dir.join(CLIENT_ID).exists());
    assert!(matches!(
        app_events.try_recv(),
        Ok(AppEvent::ClientSyncStatusChanged { status })
            if status.client_id == CLIENT_ID
                && status.lifecycle == SyncLifecycle::Terminated
                && status.last_error.is_none()
    ));
    assert!(matches!(
        app_events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    Ok(())
}

fn restarted_manager(context: &TestContext) -> Result<Arc<ClientManager>> {
    Ok(Arc::new(ClientManager::new(
        context.data_dir.clone(),
        context.events.clone(),
        context.manager.search.clone(),
    )?))
}

#[tokio::test]
async fn failed_store_deletion_cannot_restore_or_reuse_the_logged_out_store() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    mock.mock_logout().ok().expect(1).mount().await;
    let store = context.data_dir.join(CLIENT_ID);
    std::fs::remove_dir_all(&store)?;
    std::fs::write(
        &store,
        "fixture: deletion must fail because this is not a directory",
    )?;

    let outcome = context.manager.logout(CLIENT_ID).await?;
    assert_eq!(outcome.server_revocation, LogoutServerRevocation::Revoked);
    assert_eq!(outcome.local_credentials, LogoutLocalCleanup::Complete);
    assert_eq!(outcome.local_store, LogoutLocalCleanup::Incomplete);
    assert!(context.manager.get_runtime(CLIENT_ID).is_none());

    let restarted = restarted_manager(&context)?;
    assert!(restarted.restore_sessions().await.is_empty());
    let url = crate::auth::test_support::accepted_local_url(&mock);
    assert!(
        restarted
            .login_password(&url, "@alice:example.org", "fixture")
            .await
            .is_err()
    );
    std::fs::remove_file(&store)?;
    restarted.prepare_explicit_login(CLIENT_ID)?;
    assert!(!store.exists());
    Ok(())
}

#[tokio::test]
async fn failed_legacy_credential_cleanup_is_reported_and_restart_cannot_resurrect_it() -> Result<()>
{
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    let mut other = context
        .manager
        .stored_session(CLIENT_ID)
        .expect("saved fixture");
    other.client_id = "bob@example.org".to_owned();
    other.invalidated = true;
    other.soft_logout = true;
    context.manager.save_session(&other);
    // An inaccessible legacy temporary credential file must keep cleanup pending.
    let tmp = context.data_dir.join("sessions.json.tmp");
    std::fs::create_dir(&tmp)?;
    mock.mock_logout().error500().mount().await;

    let outcome = context.manager.logout(CLIENT_ID).await?;
    assert_eq!(
        outcome.server_revocation,
        LogoutServerRevocation::Unconfirmed
    );
    assert_eq!(outcome.local_credentials, LogoutLocalCleanup::Incomplete);
    assert_eq!(outcome.local_store, LogoutLocalCleanup::Complete);
    assert!(context.manager.stored_session(CLIENT_ID).is_none());
    assert!(context.manager.stored_session(&other.client_id).is_some());
    // Even if both the stale credentials and a store survive, the marker wins.
    std::fs::create_dir(context.data_dir.join(CLIENT_ID))?;
    let restarted = restarted_manager(&context)?;
    assert!(restarted.restore_sessions().await.is_empty());
    assert!(restarted.stored_session(CLIENT_ID).is_none());
    assert!(restarted.prepare_explicit_login(CLIENT_ID).is_err());

    std::fs::remove_dir(&tmp)?;
    restarted.prepare_explicit_login(CLIENT_ID)?;
    assert!(restarted.stored_session(CLIENT_ID).is_none());
    assert!(restarted.stored_session(&other.client_id).is_some());
    assert!(!context.data_dir.join(CLIENT_ID).exists());
    Ok(())
}

#[tokio::test]
async fn logout_refuses_to_commit_without_a_durable_restart_barrier() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    mock.mock_logout().ok().expect(0).mount().await;
    std::fs::create_dir(context.manager.logout_marker_path(CLIENT_ID))?;

    assert!(context.manager.logout(CLIENT_ID).await.is_err());
    assert!(context.manager.get_runtime(CLIENT_ID).is_some());
    assert!(context.data_dir.join(CLIENT_ID).exists());
    Ok(())
}

#[tokio::test]
async fn committed_logout_finishes_after_caller_cancellation_and_preserves_other_accounts()
-> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    let peer = MatrixMockServer::new().await;
    let other = peer.client_builder().build().await;
    let other_id = "bob@example.org";
    let other_runtime = context
        .manager
        .try_insert_session(Arc::new(ClientSession::new(
            other_id.to_owned(),
            other,
            None,
        )))
        .expect("other runtime");
    let mut other_stored = context
        .manager
        .stored_session(CLIENT_ID)
        .expect("saved fixture");
    other_stored.client_id = other_id.to_owned();
    context.manager.save_session(&other_stored);
    let other_store = context.data_dir.join(other_id);
    std::fs::create_dir(&other_store)?;
    std::fs::write(other_store.join("sentinel"), "other account keys")?;
    peer.mock_logout().ok().expect(0).mount().await;

    let arrived = Arc::new(tokio::sync::Notify::new());
    let notify = arrived.clone();
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({}))
                .set_delay(Duration::from_millis(50))
        })
        .expect(1)
        .mount(&mock)
        .await;
    let manager = context.manager.clone();
    let caller = tokio::spawn(async move { manager.logout(CLIENT_ID).await });
    tokio::time::timeout(Duration::from_secs(5), arrived.notified())
        .await
        .expect("logout reaches server");
    caller.abort();
    let _ = caller.await;
    // Completion, not an arbitrary sleep, releases the account transition.
    let _finished = tokio::time::timeout(
        Duration::from_secs(5),
        context.manager.session_transitions.lock(CLIENT_ID),
    )
    .await
    .expect("committed cleanup finishes without its caller");
    assert!(context.manager.get_runtime(CLIENT_ID).is_none());
    assert!(context.manager.stored_session(CLIENT_ID).is_none());
    assert!(!context.data_dir.join(CLIENT_ID).exists());
    assert!(Arc::ptr_eq(
        &context
            .manager
            .get_runtime(other_id)
            .expect("other runtime retained"),
        &other_runtime
    ));
    assert!(context.manager.stored_session(other_id).is_some());
    assert!(other_store.join("sentinel").exists());
    Ok(())
}

#[tokio::test]
async fn hard_logout_and_hard_invalidation_purge_gif_api_key_while_soft_logout_preserves_it()
-> Result<()> {
    use crate::gif_search::{GifSearchCredentialStore, GifSearchService};
    use zeroize::Zeroizing;

    let data_dir = std::env::temp_dir().join(format!(
        "tungstn-core-gif-key-logout-tests-{}",
        uuid::Uuid::new_v4()
    ));
    let events = Arc::new(EventBus::new());
    let search = Arc::new(SearchIndexService::open(
        data_dir.join("search").join("search-index.sqlite3"),
    )?);
    let cred_path = data_dir.join("gif-search-credentials.enc");
    let creds = Arc::new(GifSearchCredentialStore::with_test_key(
        cred_path.clone(),
        Zeroizing::new([0x61u8; 32]),
    ));
    let gif_service = Arc::new(GifSearchService::new(Arc::clone(&creds)));
    let prefs = crate::config::PreferenceStore::open(&data_dir.join("preferences.json"))?;
    let mut manager = ClientManager::new(data_dir.clone(), events.clone(), search)?;
    manager.gif_search_credentials = Some(Arc::clone(&creds));
    manager.preferences = Some(Arc::clone(&prefs));
    *manager.gif_search.write() = Arc::downgrade(&gif_service);
    let manager = Arc::new(manager);

    let mock_alice = MatrixMockServer::new().await;
    let mock_bob = MatrixMockServer::new().await;
    let alice_id = "alice@example.org";
    let bob_id = "bob@example.org";

    let register = |id: &str, client: matrix_sdk::Client| -> Result<()> {
        let matrix_session = client
            .matrix_auth()
            .session()
            .expect("mock client has a Matrix session");
        let stored = StoredSession {
            store_id: None,
            client_id: id.to_owned(),
            homeserver_url: client.homeserver().to_string(),
            user_id: matrix_session.meta.user_id.to_string(),
            device_id: matrix_session.meta.device_id.to_string(),
            access_token: matrix_session.tokens.access_token,
            refresh_token: matrix_session.tokens.refresh_token,
            authentication: Default::default(),
            invalidated: false,
            soft_logout: false,
        };
        manager.save_session(&stored);
        let session = Arc::new(ClientSession::new(id.to_owned(), client, None));
        assert!(manager.try_insert_session(session).is_some());
        std::fs::create_dir_all(data_dir.join(id))?;
        Ok(())
    };

    register(alice_id, mock_alice.client_builder().build().await)?;
    register(bob_id, mock_bob.client_builder().build().await)?;

    for id in [alice_id, bob_id] {
        prefs.set(
            &format!("accounts.{id}.{}", crate::config::keys::GIF_SEARCH_URL),
            crate::config::PreferenceValue::String("https://api.klipy.com".to_owned()),
        );
        gif_service
            .set_api_key(
                &manager,
                &prefs,
                id,
                "https://api.klipy.com",
                Zeroizing::new(format!("klipy-key-{id}")),
            )
            .expect("save gif api key");
        gif_service.seed_cached_token_for_test(
            id,
            "https://api.klipy.com/v2",
            "cached-bearer",
            Duration::from_secs(3600),
        );
    }

    // 1. Soft logout for alice clears in-memory Bearer token but PRESERVES encrypted API key.
    let alice_session = manager.get_client(alice_id).expect("alice session");
    let alice_runtime = manager.get_runtime(alice_id).expect("alice runtime");
    let alice_sync = SyncService::new(
        alice_session.clone(),
        alice_id.to_owned(),
        events.clone(),
        manager.search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await?;
    let alice_sync_id = alice_sync.runtime_id();
    manager.register_sync_service(alice_id, &alice_runtime, alice_sync)?;
    drop(alice_session);
    drop(alice_runtime);

    let soft_decision = manager
        .teardown_invalidated_session(SessionInvalidation {
            client_id: alice_id.to_owned(),
            soft_logout: true,
            runtime_id: alice_sync_id,
        })
        .await?;
    assert!(matches!(
        soft_decision,
        SessionInvalidationDecision::Applied(_)
    ));
    drop(soft_decision);
    assert!(!gif_service.has_cached_token(alice_id, "https://api.klipy.com/v2"));
    assert_eq!(
        creds.bound_base_url(alice_id).expect("alice key preserved"),
        Some("https://api.klipy.com/v2".to_owned())
    );
    assert!(gif_service.has_cached_token(bob_id, "https://api.klipy.com/v2"));

    // 2. Re-register alice and perform hard logout -> purges alice's key while preserving bob's.
    let mock_alice_2 = MatrixMockServer::new().await;
    register(alice_id, mock_alice_2.client_builder().build().await)?;
    mock_alice_2.mock_logout().ok().expect(1).mount().await;

    let outcome = manager.logout(alice_id).await?;
    assert_eq!(outcome.local_store, LogoutLocalCleanup::Complete);
    assert_eq!(
        creds.bound_base_url(alice_id).expect("alice key purged"),
        None
    );
    assert_eq!(
        creds.bound_base_url(bob_id).expect("bob key preserved"),
        Some("https://api.klipy.com/v2".to_owned())
    );
    assert!(cred_path.exists());

    // 3. Hard invalidation (soft_logout: false) for bob purges bob's key and deletes empty file.
    let bob_session = manager.get_client(bob_id).expect("bob session");
    let bob_runtime = manager.get_runtime(bob_id).expect("bob runtime");
    let bob_sync = SyncService::new(
        bob_session.clone(),
        bob_id.to_owned(),
        events.clone(),
        manager.search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await?;
    let bob_sync_id = bob_sync.runtime_id();
    manager.register_sync_service(bob_id, &bob_runtime, bob_sync)?;
    drop(bob_session);
    drop(bob_runtime);

    let hard_decision = manager
        .teardown_invalidated_session(SessionInvalidation {
            client_id: bob_id.to_owned(),
            soft_logout: false,
            runtime_id: bob_sync_id,
        })
        .await?;
    assert!(matches!(
        hard_decision,
        SessionInvalidationDecision::Applied(_)
    ));
    drop(hard_decision);
    assert!(!gif_service.has_cached_token(bob_id, "https://api.klipy.com/v2"));
    assert_eq!(creds.bound_base_url(bob_id).expect("bob key purged"), None);
    assert!(
        !cred_path.exists(),
        "empty gif-search-credentials.enc must be deleted after last account retires"
    );

    // 4. If gif-search-credentials.enc cleanup encounters an I/O error, logout reports
    //    local_store = Incomplete so cleanup retries on restart.
    let charlie_id = "charlie@example.org";
    let mock_charlie = MatrixMockServer::new().await;
    register(charlie_id, mock_charlie.client_builder().build().await)?;
    mock_charlie.mock_logout().ok().expect(1).mount().await;
    std::fs::create_dir(&cred_path)?;
    let failed_outcome = manager.logout(charlie_id).await?;
    assert_eq!(failed_outcome.local_store, LogoutLocalCleanup::Incomplete);
    std::fs::remove_dir(&cred_path)?;

    let _ = std::fs::remove_dir_all(&data_dir);
    Ok(())
}
