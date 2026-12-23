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
