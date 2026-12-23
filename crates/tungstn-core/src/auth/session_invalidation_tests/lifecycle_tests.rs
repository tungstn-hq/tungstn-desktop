use super::*;

#[tokio::test]
async fn accepted_teardown_retains_transition_for_event_finalization() -> Result<()> {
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
    let sync_service = SyncService::new(
        session.clone(),
        CLIENT_ID.to_owned(),
        context.events.clone(),
        context.manager.search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await?;
    let runtime_id = sync_service.runtime_id();
    context
        .manager
        .register_sync_service(CLIENT_ID, &runtime, sync_service)?;
    drop(session);

    let decision = context
        .manager
        .teardown_invalidated_session(SessionInvalidation {
            client_id: CLIENT_ID.to_owned(),
            soft_logout: false,
            runtime_id,
        })
        .await?;
    let SessionInvalidationDecision::Applied(permit) = decision else {
        panic!("current runtime invalidation must be accepted");
    };

    assert!(
        context
            .manager
            .session_transitions
            .try_lock(CLIENT_ID)
            .is_none(),
        "same-ID replacement must wait until invalidation events are finalized"
    );
    drop(permit);
    assert!(
        context
            .manager
            .session_transitions
            .try_lock(CLIENT_ID)
            .is_some()
    );
    Ok(())
}

#[tokio::test]
async fn stopped_runtime_cannot_activate_after_logout() -> Result<()> {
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
        .register_sync_service(CLIENT_ID, &runtime, sync_service.clone())?;
    drop(session);

    let mut app_events = context.events.subscribe();
    mock.mock_logout().error500().expect(1).mount().await;
    context.manager.logout(CLIENT_ID).await?;

    assert!(
        sync_service.clone().start().await.is_err(),
        "late activation must be rejected"
    );

    assert!(
        !matches!(
            *sync_service.state().borrow(),
            crate::sync::SyncState::Running
        ),
        "a runtime stopped before activation must stay stopped"
    );
    assert!(context.manager.get_client(CLIENT_ID).is_none());
    assert!(context.manager.registered_sync_service(CLIENT_ID).is_none());
    while let Ok(event) = app_events.try_recv() {
        assert!(
            !matches!(
                event,
                AppEvent::ClientSyncStatusChanged { status }
                    if matches!(
                        status.lifecycle,
                        SyncLifecycle::SettingUp | SyncLifecycle::Running
                    )
            ),
            "late activation must not publish startup status"
        );
    }
    Ok(())
}
