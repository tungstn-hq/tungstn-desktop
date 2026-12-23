use std::{sync::Arc, time::Duration};

use matrix_sdk::{
    ruma::{room_id, user_id},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use tokio::sync::broadcast;

use super::session::StoredSession;
use super::*;
use crate::client::{ClientManager, ClientSession};
use crate::event_bus::{AppEvent, EventBus};
use crate::search::SearchIndexService;
use crate::sync::{
    SessionInvalidation, SessionInvalidationDecision, SessionInvalidationHandler, SyncLifecycle,
    SyncRuntimeId, SyncService,
};

mod lifecycle_race_tests;
mod lifecycle_tests;
mod logout_tests;
mod replacement_tests;
mod verification_reset_tests;

const CLIENT_ID: &str = "alice@example.org";

struct TestContext {
    manager: Arc<ClientManager>,
    events: Arc<EventBus>,
    data_dir: std::path::PathBuf,
}

impl TestContext {
    fn new() -> Result<Self> {
        let data_dir = std::env::temp_dir().join(format!(
            "tungstn-core-session-invalidation-tests-{}",
            uuid::Uuid::new_v4()
        ));
        let events = Arc::new(EventBus::new());
        let search = Arc::new(SearchIndexService::open(
            data_dir.join("search").join("search-index.sqlite3"),
        )?);
        let manager = Arc::new(ClientManager::new(
            data_dir.clone(),
            events.clone(),
            search,
        )?);

        Ok(Self {
            manager,
            events,
            data_dir,
        })
    }

    async fn register_client(&self, client: matrix_sdk::Client) -> Result<()> {
        let matrix_session = client
            .matrix_auth()
            .session()
            .expect("mock client has a Matrix session");
        let stored = StoredSession {
            store_id: None,
            client_id: CLIENT_ID.to_owned(),
            homeserver_url: client.homeserver().to_string(),
            user_id: matrix_session.meta.user_id.to_string(),
            device_id: matrix_session.meta.device_id.to_string(),
            access_token: matrix_session.tokens.access_token,
            refresh_token: matrix_session.tokens.refresh_token,
            authentication: Default::default(),
            invalidated: false,
            soft_logout: false,
        };
        self.manager.save_session(&stored);

        let session = Arc::new(ClientSession::new(CLIENT_ID.to_owned(), client, None));
        assert!(
            self.manager.try_insert_session(session).is_some(),
            "test client runtime should be vacant"
        );
        self.manager
            .resolve_authenticated_client(Some(CLIENT_ID))?
            .spaces()
            .service_for_test()
            .await?;

        let store_dir = self.data_dir.join(CLIENT_ID);
        std::fs::create_dir_all(&store_dir)?;
        std::fs::write(store_dir.join("store-marker"), "preserve on soft logout")?;
        Ok(())
    }
}

impl Drop for TestContext {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

async fn recv_invalidation_event(
    receiver: &mut broadcast::Receiver<AppEvent>,
) -> Result<(AppEvent, Vec<SyncLifecycle>)> {
    let mut startup_lifecycles = Vec::new();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(10), receiver.recv())
            .await
            .map_err(|_| anyhow::anyhow!("timed out waiting for session invalidation"))?
            .map_err(|error| anyhow::anyhow!("session invalidation receiver failed: {error}"))?;
        if let AppEvent::ClientSyncStatusChanged { status } = &event
            && status.client_id == CLIENT_ID
        {
            startup_lifecycles.push(status.lifecycle);
        }
        if matches!(event, AppEvent::SessionInvalidated { .. }) {
            return Ok((event, startup_lifecycles));
        }
    }
}

async fn recv_invalidation_status_sequence(
    receiver: &mut broadcast::Receiver<AppEvent>,
) -> Result<Vec<SyncLifecycle>> {
    let mut lifecycles = Vec::new();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(10), receiver.recv())
            .await
            .map_err(|_| anyhow::anyhow!("timed out waiting for sync termination"))?
            .map_err(|error| anyhow::anyhow!("sync status receiver failed: {error}"))?;
        if let AppEvent::ClientSyncStatusChanged { status } = event
            && status.client_id == CLIENT_ID
            && matches!(
                status.lifecycle,
                SyncLifecycle::Error | SyncLifecycle::Terminated
            )
        {
            lifecycles.push(status.lifecycle);
            if status.lifecycle == SyncLifecycle::Terminated {
                return Ok(lifecycles);
            }
        }
    }
}

async fn assert_unknown_token_tears_down_core(soft_logout: bool, block_marker: bool) -> Result<()> {
    let mut context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    if block_marker {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(CLIENT_ID.as_bytes());
        std::fs::create_dir(context.data_dir.join(format!(".retirement-{hash:x}")))?;
        Arc::get_mut(&mut context.manager)
            .expect("test manager is exclusively owned before registration")
            .desktop_retirement_directory =
            Some(context.data_dir.join("electron-profile/account-storage"));
    }
    let event_client = client.clone();
    context.register_client(client).await?;
    if block_marker {
        std::fs::create_dir(context.manager.logout_marker_path(CLIENT_ID))?;
    }
    let runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("test client has one runtime");
    let space_service = context
        .manager
        .resolve_authenticated_client(Some(CLIENT_ID))?
        .spaces()
        .service_for_test()
        .await
        .expect("test client has one space service");
    let weak_space_service = Arc::downgrade(&space_service);

    context.manager.save_session(&StoredSession {
        store_id: None,
        client_id: "bob@example.org".to_owned(),
        homeserver_url: crate::auth::test_support::accepted_local_url(&mock),
        user_id: "@bob:example.org".to_owned(),
        device_id: "BOBDEVICE".to_owned(),
        access_token: "bob-token".to_owned(),
        refresh_token: None,
        authentication: Default::default(),
        invalidated: false,
        soft_logout: false,
    });

    let mut app_events = context.events.subscribe();
    mock.mock_sliding_sync()
        .error_unknown_token(soft_logout)
        .mount()
        .await;

    context.manager.start_sync(CLIENT_ID).await?;
    let _retained_sync_service = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("started sync remains registered until the supervisor runs");

    let (invalidation, startup_lifecycles) = recv_invalidation_event(&mut app_events).await?;
    assert_eq!(startup_lifecycles.first(), Some(&SyncLifecycle::SettingUp));
    assert_eq!(startup_lifecycles.last(), Some(&SyncLifecycle::Running));
    assert!(
        startup_lifecycles
            .iter()
            .skip(1)
            .all(|lifecycle| *lifecycle == SyncLifecycle::Running),
        "startup must complete before invalidation: {startup_lifecycles:?}"
    );
    assert!(matches!(
        invalidation,
        AppEvent::SessionInvalidated {
            ref client_id,
            soft_logout: actual_soft_logout,
            ref retirement,
            ..
        } if client_id == CLIENT_ID && actual_soft_logout == soft_logout
            && retirement.as_ref().map(|proof| proof.generation.clone())
                == (!soft_logout).then(|| runtime.desktop_generation.to_string())
    ));

    assert!(
        context.manager.get_client(CLIENT_ID).is_none(),
        "live client must be gone before invalidation is observable"
    );
    assert!(
        context.manager.registered_sync_service(CLIENT_ID).is_none(),
        "sync registration must be gone before invalidation is observable"
    );
    assert!(
        runtime.initialized_space_service_for_test().await.is_none(),
        "space service must be gone before invalidation is observable"
    );
    assert!(
        runtime.verification_is_closed_for_test(),
        "invalidation must close verification state on the retained runtime"
    );
    drop(space_service);
    assert!(
        weak_space_service.upgrade().is_none(),
        "invalidation must release the manager-owned space service"
    );

    let target_session = context.manager.stored_session(CLIENT_ID);
    if block_marker {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(CLIENT_ID.as_bytes());
        let fallback = std::fs::read(
            context
                .data_dir
                .join("electron-profile/account-storage")
                .join(format!(".pending-hard-{hash:x}")),
        )?;
        let fallback: crate::client::Retirement = serde_json::from_slice(&fallback)?;
        assert_eq!(fallback.owner, CLIENT_ID);
        assert_eq!(fallback.generation, runtime.desktop_generation);
    }
    let store_dir = context.data_dir.join(CLIENT_ID);
    if soft_logout {
        let target_session = target_session.expect("soft-invalidated session is retained");
        assert!(target_session.invalidated);
        assert!(target_session.soft_logout);
        assert!(store_dir.join("store-marker").exists());
    } else {
        assert!(target_session.is_none());
        assert!(!store_dir.exists());
    }
    assert!(context.manager.stored_session("bob@example.org").is_some());

    let repeated_outcome = context
        .manager
        .teardown_invalidated_session(SessionInvalidation {
            client_id: CLIENT_ID.to_owned(),
            soft_logout,
            runtime_id: SyncRuntimeId::new(),
        })
        .await?;
    assert!(matches!(
        repeated_outcome,
        SessionInvalidationDecision::Stale
    ));
    assert_eq!(
        recv_invalidation_status_sequence(&mut app_events).await?,
        vec![SyncLifecycle::Error, SyncLifecycle::Terminated]
    );

    let room_id = room_id!("!stopped-sync:example.org");
    let typing_user = user_id!("@bob:example.org");
    mock.sync_room(
        &event_client,
        JoinedRoomBuilder::new(room_id).add_typing(
            EventFactory::new()
                .sender(typing_user)
                .typing(vec![typing_user]),
        ),
    )
    .await;
    while let Ok(event) = app_events.try_recv() {
        assert!(
            !matches!(event, AppEvent::TypingChanged { .. }),
            "session invalidation must remove handlers before it becomes observable"
        );
    }
    Ok(())
}

#[tokio::test]
async fn soft_unknown_token_tears_down_core_without_event_bridge() -> Result<()> {
    assert_unknown_token_tears_down_core(true, false).await
}

#[tokio::test]
async fn hard_unknown_token_tears_down_core_without_event_bridge() -> Result<()> {
    assert_unknown_token_tears_down_core(false, false).await
}

#[tokio::test]
async fn hard_revocation_reports_and_cleans_the_verified_generation_when_marker_write_fails()
-> Result<()> {
    assert_unknown_token_tears_down_core(false, true).await
}

#[tokio::test]
async fn server_logout_failure_still_clears_local_session() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    context.register_client(client).await?;
    let runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("test client has one runtime");
    mock.mock_logout().error500().expect(1).mount().await;
    let outcome = context.manager.logout(CLIENT_ID).await?;
    assert_eq!(
        outcome.server_revocation,
        tungstn_ipc_types::LogoutServerRevocation::Unconfirmed
    );
    assert_eq!(
        outcome.local_credentials,
        tungstn_ipc_types::LogoutLocalCleanup::Complete
    );
    assert_eq!(
        outcome.local_store,
        tungstn_ipc_types::LogoutLocalCleanup::Complete
    );

    assert!(context.manager.get_client(CLIENT_ID).is_none());
    assert!(runtime.initialized_space_service_for_test().await.is_none());
    assert!(context.manager.stored_session(CLIENT_ID).is_none());
    assert!(!context.data_dir.join(CLIENT_ID).exists());
    Ok(())
}
