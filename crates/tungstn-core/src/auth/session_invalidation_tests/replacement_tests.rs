use super::*;

#[tokio::test]
async fn stale_runtime_invalidation_does_not_remove_replacement() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    let session = context
        .manager
        .get_client(CLIENT_ID)
        .expect("registered client session");
    let runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("registered client runtime");
    let handler = SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale });

    let stale_service = SyncService::new(
        session.clone(),
        CLIENT_ID.to_owned(),
        context.events.clone(),
        context.manager.search.clone(),
        handler.clone(),
    )
    .await?;
    let stale_runtime_id = stale_service.runtime_id();
    let replacement = SyncService::new(
        session.clone(),
        CLIENT_ID.to_owned(),
        context.events.clone(),
        context.manager.search.clone(),
        handler.clone(),
    )
    .await?;
    context
        .manager
        .register_sync_service(CLIENT_ID, &runtime, replacement.clone())?;
    let contender = SyncService::new(
        session.clone(),
        CLIENT_ID.to_owned(),
        context.events.clone(),
        context.manager.search.clone(),
        handler,
    )
    .await?;
    assert!(
        context
            .manager
            .register_sync_service(CLIENT_ID, &runtime, contender)
            .is_err(),
        "a concurrent sync runtime must not replace the registered winner"
    );

    let outcome = context
        .manager
        .teardown_invalidated_session(SessionInvalidation {
            client_id: CLIENT_ID.to_owned(),
            soft_logout: false,
            runtime_id: stale_runtime_id,
        })
        .await?;

    assert!(matches!(outcome, SessionInvalidationDecision::Stale));
    assert!(context.manager.get_client(CLIENT_ID).is_some());
    assert_eq!(
        context
            .manager
            .registered_sync_service(CLIENT_ID)
            .map(|service| service.runtime_id()),
        Some(replacement.runtime_id())
    );
    assert!(context.manager.stored_session(CLIENT_ID).is_some());
    assert!(context.data_dir.join(CLIENT_ID).exists());
    Ok(())
}

#[tokio::test]
async fn stale_invalidation_cannot_remove_same_id_replacement_runtime() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    let old_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("old client runtime");
    let old_session = old_runtime.session();
    let handler = SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale });
    let old_sync = SyncService::new(
        old_session,
        CLIENT_ID.to_owned(),
        context.events.clone(),
        context.manager.search.clone(),
        handler.clone(),
    )
    .await?;
    let stale_runtime_id = old_sync.runtime_id();
    context
        .manager
        .register_sync_service(CLIENT_ID, &old_runtime, old_sync)?;

    let replacement_session = Arc::new(ClientSession::new(
        CLIENT_ID.to_owned(),
        mock.client_builder().build().await,
        None,
    ));
    let displaced_runtime = context
        .manager
        .replace_session_for_test(replacement_session.clone())
        .expect("same-ID replacement should displace the old runtime");
    assert!(Arc::ptr_eq(&displaced_runtime, &old_runtime));
    let replacement_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("replacement client runtime");
    let replacement_sync = SyncService::new(
        replacement_session.clone(),
        CLIENT_ID.to_owned(),
        context.events.clone(),
        context.manager.search.clone(),
        handler,
    )
    .await?;
    context.manager.register_sync_service(
        CLIENT_ID,
        &replacement_runtime,
        replacement_sync.clone(),
    )?;

    let outcome = context
        .manager
        .teardown_invalidated_session(SessionInvalidation {
            client_id: CLIENT_ID.to_owned(),
            soft_logout: false,
            runtime_id: stale_runtime_id,
        })
        .await?;

    assert!(matches!(outcome, SessionInvalidationDecision::Stale));
    let current_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("replacement runtime remains registered");
    assert!(Arc::ptr_eq(&current_runtime, &replacement_runtime));
    assert!(
        !current_runtime.verification_is_closed_for_test(),
        "stale old-generation invalidation must not close replacement verification state"
    );
    let current_session = context
        .manager
        .get_client(CLIENT_ID)
        .expect("replacement session remains registered");
    assert!(Arc::ptr_eq(&current_session, &replacement_session));
    let current_sync = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("replacement sync remains registered");
    assert!(Arc::ptr_eq(&current_sync, &replacement_sync));
    assert_eq!(current_sync.runtime_id(), replacement_sync.runtime_id());
    assert!(context.manager.stored_session(CLIENT_ID).is_some());
    assert!(context.data_dir.join(CLIENT_ID).exists());
    Ok(())
}
