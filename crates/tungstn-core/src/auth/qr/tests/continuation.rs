use super::*;

async fn completed() -> anyhow::Result<(Fixture, QrLogin)> {
    let fixture = Fixture::new().await?;
    let session = fixture
        .context
        .manager
        .prepare_client_session(CLIENT_ID, fixture.peer.clone())?;
    assert!(
        fixture
            .context
            .manager
            .commit_client_session(session.clone())?
    );
    let attempt = Attempt::new();
    attempt.decision.lock().continuation = Some(Arc::downgrade(&session));
    attempt.finish(QrLoginOutcome {
        result: Ok(LoginResult::Success {
            client_id: CLIENT_ID.into(),
        }),
        local_cleanup_pending: false,
        sync_started: false,
    });
    let login = QrLogin {
        attempt,
        manager: Arc::downgrade(&fixture.context.manager),
    };
    Ok((fixture, login))
}

#[tokio::test]
async fn cancellation_while_waiting_for_transition_revokes_continuation_only() -> anyhow::Result<()>
{
    let (fixture, login) = completed().await?;
    let transition = fixture
        .context
        .manager
        .session_transitions
        .lock(CLIENT_ID)
        .await;
    let continuation = login.continuation();
    tokio::pin!(continuation);
    assert!(futures_util::poll!(&mut continuation).is_pending());
    login.cancel();
    drop(transition);
    assert_eq!(continuation.await, QrLoginContinuation::Unavailable);
    assert!(matches!(
        login.outcome().await.result,
        Ok(LoginResult::Success { .. })
    ));
    assert!(fixture.context.manager.get_client(CLIENT_ID).is_some());
    fixture.pause_peer().await?;
    Ok(())
}

#[tokio::test]
async fn removed_session_cannot_be_selected_even_when_another_handle_keeps_it_alive()
-> anyhow::Result<()> {
    let (fixture, login) = completed().await?;
    let old = fixture
        .context
        .manager
        .get_client(CLIENT_ID)
        .expect("current session");
    let transition = fixture
        .context
        .manager
        .session_transitions
        .lock(CLIENT_ID)
        .await;
    let continuation = login.continuation();
    tokio::pin!(continuation);
    assert!(futures_util::poll!(&mut continuation).is_pending());
    fixture.context.manager.runtimes.write().remove(CLIENT_ID);
    drop(transition);
    assert_eq!(continuation.await, QrLoginContinuation::Unavailable);
    assert_eq!(old.id, CLIENT_ID);
    fixture.pause_peer().await?;
    Ok(())
}

#[tokio::test]
async fn cleanup_failure_cannot_authorize_the_captured_duplicate_account() -> anyhow::Result<()> {
    let (fixture, login) = completed().await?;
    login.attempt.finish(QrLoginOutcome {
        result: Ok(LoginResult::SsoCleanupFailed {
            user_id: "@fixture:example.org".into(),
            device_id: "UNUSED".into(),
        }),
        local_cleanup_pending: true,
        sync_started: false,
    });
    assert_eq!(login.continuation().await, QrLoginContinuation::Unavailable);
    assert!(fixture.context.manager.get_client(CLIENT_ID).is_some());
    fixture.pause_peer().await?;
    Ok(())
}

#[tokio::test]
async fn retained_result_does_not_keep_removed_session_alive() -> anyhow::Result<()> {
    let (fixture, login) = completed().await?;
    let weak = login
        .attempt
        .decision
        .lock()
        .continuation
        .clone()
        .expect("captured session");
    fixture.context.manager.runtimes.write().remove(CLIENT_ID);
    assert!(weak.upgrade().is_none());
    assert_eq!(login.continuation().await, QrLoginContinuation::Unavailable);
    fixture.pause_peer().await?;
    Ok(())
}

#[tokio::test]
async fn logout_revokes_completed_continuation_with_a_retained_session() -> anyhow::Result<()> {
    let (fixture, login) = completed().await?;
    fixture.revoke(200, 1).await;
    let retained = fixture
        .context
        .manager
        .get_client(CLIENT_ID)
        .expect("session");
    fixture.context.manager.logout(CLIENT_ID).await?;
    assert_eq!(login.continuation().await, QrLoginContinuation::Unavailable);
    assert!(matches!(
        login.outcome().await.result,
        Ok(LoginResult::Success { .. })
    ));
    assert_eq!(retained.id, CLIENT_ID);
    fixture.pause_peer().await?;
    Ok(())
}

#[tokio::test]
async fn soft_invalidation_revokes_completed_continuation_before_event_finalization()
-> anyhow::Result<()> {
    use crate::sync::{
        SessionInvalidation, SessionInvalidationDecision, SessionInvalidationHandler, SyncService,
    };

    let (fixture, login) = completed().await?;
    let manager = &fixture.context.manager;
    let session = manager.get_client(CLIENT_ID).expect("session");
    let runtime = manager.get_runtime(CLIENT_ID).expect("runtime");
    let sync = SyncService::new(
        session.clone(),
        CLIENT_ID.into(),
        manager.events.clone(),
        manager.search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await?;
    let runtime_id = sync.runtime_id();
    manager.register_sync_service(CLIENT_ID, &runtime, sync)?;
    let invalidation = manager
        .teardown_invalidated_session(SessionInvalidation {
            client_id: CLIENT_ID.into(),
            soft_logout: true,
            runtime_id,
        })
        .await?;
    let SessionInvalidationDecision::Applied(permit) = invalidation else {
        panic!("current session invalidation must be applied");
    };
    let continuation = login.continuation();
    tokio::pin!(continuation);
    assert!(futures_util::poll!(&mut continuation).is_pending());
    drop(permit);
    assert_eq!(continuation.await, QrLoginContinuation::Unavailable);
    assert!(matches!(
        login.outcome().await.result,
        Ok(LoginResult::Success { .. })
    ));
    assert_eq!(session.id, CLIENT_ID);
    fixture.pause_peer().await?;
    Ok(())
}
