use std::{
    path::PathBuf,
    sync::{Arc, Barrier},
    time::{Duration, Instant},
};

use matrix_sdk::test_utils::mocks::MatrixMockServer;

use super::*;
use crate::client::ClientSession;
use crate::error::{CoreError, Result, SessionLifecycleError};
use crate::event_bus::EventBus;
use crate::search::SearchIndexService;
use crate::sync::{SyncLifecycle, SyncState};

mod event_handler_lifecycle;

#[tokio::test]
async fn late_login_sync_start_cannot_stop_or_replace_new_session_sync() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let old = client_session(server.client_builder().build().await);
    let replacement = client_session(server.client_builder().build().await);
    context
        .manager
        .try_insert_session(old.clone())
        .expect("old runtime");
    context
        .manager
        .replace_session_for_test(replacement.clone())
        .expect("replacement");
    context.manager.start_sync_for_session(&replacement).await?;
    let sync = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("replacement sync");
    let error = context
        .manager
        .start_sync_for_session(&old)
        .await
        .expect_err("stale login");
    assert!(matches!(
        error,
        CoreError::SessionLifecycle(SessionLifecycleError::SessionChangedWhileStartingSync)
    ));
    assert!(Arc::ptr_eq(
        &sync,
        &context
            .manager
            .registered_sync_service(CLIENT_ID)
            .expect("sync retained")
    ));
    assert!(sync.is_started_for_test().await);
    sync.stop().await;
    Ok(())
}

const CLIENT_ID: &str = "alice@example.org";

struct TestContext {
    manager: Arc<ClientManager>,
    data_dir: PathBuf,
}

impl TestContext {
    fn new() -> Result<Self> {
        let data_dir = std::env::temp_dir().join(format!(
            "tungstn-core-sync-registration-tests-{}",
            uuid::Uuid::new_v4()
        ));
        let events = Arc::new(EventBus::new());
        let search = Arc::new(SearchIndexService::open(
            data_dir.join("search").join("search-index.sqlite3"),
        )?);
        let manager = Arc::new(ClientManager::new(data_dir.clone(), events, search)?);

        Ok(Self { manager, data_dir })
    }

    async fn sync_service(&self, session: Arc<ClientSession>) -> Result<Arc<SyncService>> {
        SyncService::new(
            session,
            CLIENT_ID.to_owned(),
            self.manager.events.clone(),
            self.manager.search.clone(),
            self.manager.session_invalidation_handler(),
        )
        .await
    }
}

impl Drop for TestContext {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

fn client_session(client: matrix_sdk::Client) -> Arc<ClientSession> {
    Arc::new(ClientSession::new(CLIENT_ID.to_owned(), client, None))
}

#[tokio::test]
async fn repeated_start_replaces_registered_sync() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let session = client_session(server.client_builder().build().await);
    let runtime = context
        .manager
        .try_insert_session(session.clone())
        .expect("client runtime is registered");

    context.manager.start_sync(CLIENT_ID).await?;
    let first = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("first sync is registered");
    assert!(first.belongs_to(&session));

    context.manager.start_sync(CLIENT_ID).await?;
    let second = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("replacement sync is registered");

    assert!(!Arc::ptr_eq(&first, &second));
    assert_ne!(first.runtime_id(), second.runtime_id());
    assert!(second.belongs_to(&session));
    assert!(first.clone().start().await.is_err());
    let registered_sync = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("replacement sync remains registered");
    assert!(Arc::ptr_eq(&registered_sync, &second));
    let registered_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("client runtime remains registered");
    assert!(Arc::ptr_eq(&registered_runtime, &runtime));

    second.stop().await;
    Ok(())
}

#[tokio::test]
async fn repeated_activation_of_one_sync_runtime_is_idempotent() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let session = client_session(server.client_builder().build().await);
    let sync = context.sync_service(session).await?;
    let mut events = context.manager.events.subscribe();

    sync.clone().start().await?;
    while events.try_recv().is_ok() {}
    sync.clone().start().await?;

    assert!(
        sync.is_started_for_test().await,
        "repeated activation must retain the original supervisor"
    );
    while let Ok(event) = events.try_recv() {
        assert!(
            !matches!(
                event,
                crate::event_bus::AppEvent::ClientSyncStatusChanged { status }
                    if status.lifecycle == SyncLifecycle::SettingUp
            ),
            "repeated activation must not set up a replacement supervisor"
        );
    }
    sync.stop().await;
    Ok(())
}

#[tokio::test]
async fn repeated_stop_republishes_idle_without_duplicate_lifecycle_event() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let session = client_session(server.client_builder().build().await);
    let sync = context.sync_service(session).await?;
    let mut state = sync.state();

    sync.clone().start().await?;
    sync.stop().await;
    assert!(matches!(*state.borrow_and_update(), SyncState::Idle));
    let mut events = context.manager.events.subscribe();
    tokio::time::timeout(Duration::from_secs(1), sync.stop())
        .await
        .expect("repeated stop must complete without waiting for child tasks");

    tokio::time::timeout(Duration::from_secs(1), state.changed())
        .await
        .expect("repeated stop must publish another watch update")
        .expect("sync state sender remains open");
    assert!(matches!(*state.borrow_and_update(), SyncState::Idle));
    assert_eq!(
        sync.client_sync_status().lifecycle,
        SyncLifecycle::Terminated
    );
    assert!(matches!(
        events.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    let error = sync
        .clone()
        .start()
        .await
        .expect_err("a stopped runtime must not be activated again");
    assert!(matches!(
        &error,
        CoreError::SessionLifecycle(SessionLifecycleError::SyncRuntimeStoppedBeforeActivation)
    ));
    assert_eq!(
        error.to_string(),
        "Sync runtime was stopped before activation"
    );
    Ok(())
}

#[tokio::test]
async fn late_sync_registration_cannot_attach_to_same_id_replacement_session() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let old_session = client_session(server.client_builder().build().await);
    let replacement_session = client_session(server.client_builder().build().await);
    let late_sync = context.sync_service(old_session.clone()).await?;

    let old_runtime = context
        .manager
        .try_insert_session(old_session)
        .expect("old client runtime is registered");
    let replaced_runtime = context
        .manager
        .replace_session_for_test(replacement_session.clone())
        .expect("replacement displaces the old client runtime");
    assert!(Arc::ptr_eq(&replaced_runtime, &old_runtime));

    assert!(
        context
            .manager
            .register_sync_service(CLIENT_ID, &old_runtime, late_sync)
            .is_err()
    );

    let current_session = context
        .manager
        .get_client(CLIENT_ID)
        .expect("replacement session remains registered");
    assert!(Arc::ptr_eq(&current_session, &replacement_session));
    assert!(context.manager.registered_sync_service(CLIENT_ID).is_none());
    assert!(
        old_runtime.sync_service().is_none(),
        "late sync must not attach to the detached old runtime"
    );
    Ok(())
}

#[tokio::test]
async fn session_insertion_cannot_displace_registered_sync_runtime() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let current_session = client_session(server.client_builder().build().await);
    let current_runtime = context
        .manager
        .try_insert_session(current_session)
        .expect("current client runtime is registered");
    let current_sync = context.sync_service(current_runtime.session()).await?;
    context
        .manager
        .register_sync_service(CLIENT_ID, &current_runtime, current_sync.clone())?;

    let replacement_session = client_session(server.client_builder().build().await);
    assert!(
        context
            .manager
            .try_insert_session(replacement_session)
            .is_none(),
        "occupied client IDs must require explicit lifecycle teardown"
    );

    let registered_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("current runtime remains registered");
    assert!(Arc::ptr_eq(&registered_runtime, &current_runtime));
    let registered_sync = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("current sync remains registered");
    assert!(Arc::ptr_eq(&registered_sync, &current_sync));
    Ok(())
}

#[tokio::test]
async fn sync_registration_keeps_runtime_snapshot_locked_until_attachment_finishes() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let current_session = client_session(server.client_builder().build().await);
    let sync_service = context.sync_service(current_session.clone()).await?;

    let current_runtime = context
        .manager
        .try_insert_session(current_session.clone())
        .expect("current client runtime is registered");

    let sync_slot = current_runtime.lock_sync_service_for_test();
    let registration_start = Arc::new(Barrier::new(2));
    let registration = {
        let manager = context.manager.clone();
        let current_runtime = current_runtime.clone();
        let registration_start = registration_start.clone();
        std::thread::spawn(move || {
            registration_start.wait();
            manager.register_sync_service(CLIENT_ID, &current_runtime, sync_service)
        })
    };
    registration_start.wait();

    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if context.manager.runtimes.try_write().is_none() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "registration never retained the runtime snapshot while waiting to attach sync"
        );
        std::thread::yield_now();
    }

    drop(sync_slot);
    registration
        .join()
        .expect("sync registration thread should not panic")?;

    let registered_sync = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("sync should attach after the blocked registration resumes");
    assert!(registered_sync.belongs_to(&current_session));
    Ok(())
}

#[tokio::test]
async fn sync_registration_rejects_service_owned_by_another_session_without_partial_state()
-> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let current_session = client_session(server.client_builder().build().await);
    let other_session = client_session(server.client_builder().build().await);
    let other_sync = context.sync_service(other_session).await?;

    let current_runtime = context
        .manager
        .try_insert_session(current_session.clone())
        .expect("current client runtime is registered");

    assert!(
        context
            .manager
            .register_sync_service(CLIENT_ID, &current_runtime, other_sync)
            .is_err()
    );

    let registered_session = context
        .manager
        .get_client(CLIENT_ID)
        .expect("current session remains registered");
    assert!(Arc::ptr_eq(&registered_session, &current_session));
    assert!(context.manager.registered_sync_service(CLIENT_ID).is_none());
    Ok(())
}
