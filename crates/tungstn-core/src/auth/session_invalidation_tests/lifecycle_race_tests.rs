use super::*;
use crate::error::{CoreError, SessionLifecycleError};

const CONCURRENT_STARTERS: usize = 8;

async fn register_prepared_sync(context: &TestContext) -> Result<Arc<SyncService>> {
    let session = context
        .manager
        .get_client(CLIENT_ID)
        .expect("registered client session");
    let runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("registered client runtime");
    let sync_service = SyncService::new(
        session,
        CLIENT_ID.to_owned(),
        context.events.clone(),
        context.manager.search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await?;
    context
        .manager
        .register_sync_service(CLIENT_ID, &runtime, sync_service.clone())?;
    Ok(sync_service)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_starts_preserve_one_current_sync_generation() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    let runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("registered client runtime");
    let session = runtime.session();
    let start_gate = Arc::new(tokio::sync::Barrier::new(CONCURRENT_STARTERS + 1));

    let starts = (0..CONCURRENT_STARTERS)
        .map(|_| {
            let manager = context.manager.clone();
            let start_gate = start_gate.clone();
            tokio::spawn(async move {
                start_gate.wait().await;
                manager.start_sync(CLIENT_ID).await
            })
        })
        .collect::<Vec<_>>();
    start_gate.wait().await;

    let outcomes = tokio::time::timeout(
        Duration::from_secs(10),
        futures_util::future::join_all(starts),
    )
    .await
    .expect("concurrent starts must not deadlock")
    .into_iter()
    .map(|outcome| outcome.expect("start task must not panic"))
    .collect::<Vec<_>>();

    assert!(
        outcomes.iter().any(Result::is_ok),
        "at least one concurrent start must activate the current runtime"
    );
    for error in outcomes.iter().filter_map(|outcome| outcome.as_ref().err()) {
        assert!(
            matches!(
                error,
                CoreError::SessionLifecycle(
                    SessionLifecycleError::ConcurrentSyncRuntime
                        | SessionLifecycleError::SyncRuntimeStoppedBeforeActivation
                )
            ),
            "concurrent start returned an untyped lifecycle error: {error:#}"
        );
        assert!(
            matches!(
                error.to_string().as_str(),
                "Another sync runtime was registered concurrently"
                    | "Sync runtime was stopped before activation"
            ),
            "concurrent start returned an unrelated error: {error:#}"
        );
    }

    let current_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("concurrent starts keep the client runtime registered");
    assert!(Arc::ptr_eq(&current_runtime, &runtime));
    let current_session = current_runtime.session();
    assert!(Arc::ptr_eq(&current_session, &session));
    let current_sync = current_runtime
        .sync_service()
        .expect("exactly one current sync remains registered");
    assert!(current_sync.belongs_to(&session));
    assert!(
        current_sync.is_started_for_test().await,
        "the registered generation must have completed activation"
    );

    current_sync.stop().await;
    Ok(())
}

#[tokio::test]
async fn queued_logout_retires_sync_started_while_it_waits() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    let original_sync = register_prepared_sync(&context).await?;
    mock.mock_logout().ok().expect(1).mount().await;

    let transition = context.manager.session_transitions.lock(CLIENT_ID).await;
    let logout = context.manager.logout(CLIENT_ID);
    tokio::pin!(logout);
    assert!(futures_util::poll!(&mut logout).is_pending());
    assert!(
        context.manager.registered_sync_service(CLIENT_ID).is_none(),
        "queued logout must retire the generation it first observed"
    );
    assert!(original_sync.clone().start().await.is_err());

    let mut app_events = context.events.subscribe();
    tokio::time::timeout(
        Duration::from_secs(10),
        context.manager.start_sync(CLIENT_ID),
    )
    .await
    .expect("sync start racing queued logout must not deadlock")?;
    let replacement = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("start may attach a replacement while logout is queued");
    assert_ne!(replacement.runtime_id(), original_sync.runtime_id());

    drop(transition);
    tokio::time::timeout(Duration::from_secs(10), &mut logout)
        .await
        .expect("logout racing a sync start must not deadlock")?;

    assert!(context.manager.get_runtime(CLIENT_ID).is_none());
    assert!(context.manager.registered_sync_service(CLIENT_ID).is_none());
    assert!(context.manager.stored_session(CLIENT_ID).is_none());
    assert!(!context.data_dir.join(CLIENT_ID).exists());
    assert!(replacement.clone().start().await.is_err());
    assert!(matches!(
        *replacement.state().borrow(),
        crate::sync::SyncState::Idle
    ));
    let mut lifecycles = Vec::new();
    while let Ok(event) = app_events.try_recv() {
        assert!(
            !matches!(event, AppEvent::SessionInvalidated { .. }),
            "normal logout must not publish session invalidation"
        );
        if let AppEvent::ClientSyncStatusChanged { status } = event
            && status.client_id == CLIENT_ID
        {
            lifecycles.push(status.lifecycle);
        }
    }
    assert!(lifecycles.contains(&SyncLifecycle::SettingUp));
    assert!(lifecycles.contains(&SyncLifecycle::Running));
    assert_eq!(lifecycles.last(), Some(&SyncLifecycle::Terminated));
    Ok(())
}

async fn assert_start_replacement_makes_queued_invalidation_stale(soft_logout: bool) -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    context
        .register_client(mock.client_builder().build().await)
        .await?;
    let runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("registered client runtime");
    let session = runtime.session();
    let original_sync = register_prepared_sync(&context).await?;
    let original_runtime_id = original_sync.runtime_id();
    let mut app_events = context.events.subscribe();

    let transition = context.manager.session_transitions.lock(CLIENT_ID).await;
    let invalidation = context
        .manager
        .teardown_invalidated_session(SessionInvalidation {
            client_id: CLIENT_ID.to_owned(),
            soft_logout,
            runtime_id: original_runtime_id,
        });
    tokio::pin!(invalidation);
    assert!(futures_util::poll!(&mut invalidation).is_pending());

    tokio::time::timeout(
        Duration::from_secs(10),
        context.manager.start_sync(CLIENT_ID),
    )
    .await
    .expect("sync start racing queued invalidation must not deadlock")?;
    let replacement = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("start replaces the invalidating sync while teardown is queued");
    assert_ne!(replacement.runtime_id(), original_runtime_id);
    assert!(original_sync.clone().start().await.is_err());

    drop(transition);
    let decision = tokio::time::timeout(Duration::from_secs(10), &mut invalidation)
        .await
        .expect("queued invalidation must not deadlock")?;
    assert!(matches!(decision, SessionInvalidationDecision::Stale));

    let current_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("stale invalidation keeps the client runtime");
    assert!(Arc::ptr_eq(&current_runtime, &runtime));
    assert!(
        !current_runtime.verification_is_closed_for_test(),
        "stale invalidation must not close the surviving runtime's verification state"
    );
    let current_session = current_runtime.session();
    assert!(Arc::ptr_eq(&current_session, &session));
    let current_sync = current_runtime
        .sync_service()
        .expect("stale invalidation keeps the replacement sync");
    assert!(Arc::ptr_eq(&current_sync, &replacement));
    assert!(context.manager.stored_session(CLIENT_ID).is_some());
    assert!(context.data_dir.join(CLIENT_ID).exists());
    while let Ok(event) = app_events.try_recv() {
        assert!(
            !matches!(event, AppEvent::SessionInvalidated { .. }),
            "stale invalidation must not publish a session invalidation event"
        );
    }

    replacement.stop().await;
    Ok(())
}

#[tokio::test]
async fn start_replacement_makes_queued_hard_invalidation_stale() -> Result<()> {
    assert_start_replacement_makes_queued_invalidation_stale(false).await
}

#[tokio::test]
async fn start_replacement_makes_queued_soft_invalidation_stale() -> Result<()> {
    assert_start_replacement_makes_queued_invalidation_stale(true).await
}
