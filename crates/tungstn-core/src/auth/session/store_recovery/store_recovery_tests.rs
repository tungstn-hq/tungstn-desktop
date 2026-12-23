use std::sync::Arc;

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use uuid::Uuid;

use crate::auth::session::StoredSession;
use crate::{
    auth::{
        client_factory::{AuthenticationClientBuildRequest, AuthenticationClientFactory},
        test_support::{RecordingAuthenticationClientFactory, crypto_store_mismatch_error},
    },
    client::ClientManager,
    error::{CoreError, Result},
    event_bus::EventBus,
    search::SearchIndexService,
    sync::SyncLifecycle,
};

struct TestContext {
    manager: Arc<ClientManager>,
    data_dir: std::path::PathBuf,
}

impl TestContext {
    fn new() -> Result<Self> {
        Self::build(None)
    }

    fn with_factory(
        authentication_client_factory: Arc<dyn AuthenticationClientFactory>,
    ) -> Result<Self> {
        Self::build(Some(authentication_client_factory))
    }

    fn build(
        authentication_client_factory: Option<Arc<dyn AuthenticationClientFactory>>,
    ) -> Result<Self> {
        let data_dir =
            std::env::temp_dir().join(format!("tungstn-core-session-tests-{}", Uuid::new_v4()));
        let search = Arc::new(SearchIndexService::open(
            data_dir.join("search").join("search-index.sqlite3"),
        )?);
        let events = Arc::new(EventBus::new());
        let manager = Arc::new(match authentication_client_factory {
            Some(factory) => ClientManager::new_with_authentication_client_factory(
                data_dir.clone(),
                events,
                search,
                factory,
            )?,
            None => ClientManager::new(data_dir.clone(), events, search)?,
        });
        Ok(Self { manager, data_dir })
    }
}

impl Drop for TestContext {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

fn stored_session(client_id: &str, access_token: &str) -> StoredSession {
    StoredSession {
        store_id: None,
        client_id: client_id.to_owned(),
        homeserver_url: "https://matrix.example".to_owned(),
        user_id: "@alice:example.com".to_owned(),
        device_id: "DEVICEID".to_owned(),
        access_token: access_token.to_owned(),
        refresh_token: Some("refresh".to_owned()),
        authentication: Default::default(),
        invalidated: false,
        soft_logout: false,
    }
}

#[test]
fn save_session_replaces_existing_client_entry() -> Result<()> {
    let context = TestContext::new()?;

    context
        .manager
        .save_session(&stored_session("alice@example", "token-1"));
    context
        .manager
        .save_session(&stored_session("alice@example", "token-2"));

    let sessions = context.manager.read_sessions();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].access_token, "token-2");
    Ok(())
}

#[test]
fn remove_stored_session_persists_remaining_entries() -> Result<()> {
    let context = TestContext::new()?;

    context
        .manager
        .save_session(&stored_session("alice@example", "token-1"));
    context
        .manager
        .save_session(&stored_session("bob@example", "token-2"));
    context.manager.remove_stored_session("alice@example");

    let sessions = context.manager.read_sessions();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].client_id, "bob@example");
    Ok(())
}

#[tokio::test]
async fn restore_distinguishes_missing_unreadable_and_corrupt_manifest() -> Result<()> {
    let context = TestContext::new()?;
    let manifest = &context.manager.sessions_path;
    assert!(
        !context
            .manager
            .restore_sessions_with_status()
            .await
            .needs_retry
    );
    std::fs::create_dir(manifest)?;
    assert!(
        context
            .manager
            .restore_sessions_with_status()
            .await
            .needs_retry
    );
    assert!(manifest.is_dir());
    std::fs::remove_dir(manifest)?;
    std::fs::write(manifest, "{not valid json")?;
    assert!(
        context
            .manager
            .restore_sessions_with_status()
            .await
            .needs_retry
    );
    assert_eq!(std::fs::read_to_string(manifest)?, "{not valid json");
    std::fs::write(manifest, "[]")?;
    assert!(
        !context
            .manager
            .restore_sessions_with_status()
            .await
            .needs_retry
    );
    Ok(())
}

#[tokio::test]
async fn restore_sessions_skips_invalidated_session_without_removing_it() -> Result<()> {
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let context = TestContext::with_factory(factory.clone())?;
    let mut session = stored_session("alice@example", "token-1");
    session.invalidated = true;
    session.soft_logout = true;
    context.manager.save_session(&session);

    let restored = context.manager.restore_sessions_with_status().await;

    assert!(!restored.needs_retry);
    assert!(restored.client_ids.is_empty());
    assert_eq!(restored.soft_logout_client_ids, ["alice@example"]);
    let retained = context
        .manager
        .stored_session("alice@example")
        .expect("invalidated session should remain persisted");
    assert!(retained.invalidated);
    assert!(retained.soft_logout);
    assert!(factory.requests().is_empty());
    Ok(())
}

#[tokio::test]
async fn restore_sessions_removes_session_when_store_is_missing() -> Result<()> {
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let context = TestContext::with_factory(factory.clone())?;
    context
        .manager
        .save_session(&stored_session("alice@example", "token-1"));
    assert!(!context.data_dir.join("alice@example").exists());

    let restored = context.manager.restore_sessions_with_status().await;

    assert!(!restored.needs_retry);
    assert!(restored.client_ids.is_empty());
    assert!(context.manager.stored_session("alice@example").is_none());
    assert!(context.manager.read_sessions().is_empty());
    assert!(factory.requests().is_empty());
    Ok(())
}

#[tokio::test]
async fn restore_sessions_retains_invalid_homeserver_when_store_exists() -> Result<()> {
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let context = TestContext::with_factory(factory.clone())?;
    let store_path = context.data_dir.join("alice@example");
    std::fs::create_dir_all(&store_path)?;
    let mut session = stored_session("alice@example", "token-1");
    session.homeserver_url = "not a homeserver URL".to_owned();
    context.manager.save_session(&session);

    let restored = context.manager.restore_sessions_with_status().await;

    assert!(restored.needs_retry);
    assert!(restored.client_ids.is_empty());
    let retained = context
        .manager
        .stored_session("alice@example")
        .expect("session with an invalid homeserver should remain persisted");
    assert_eq!(retained.homeserver_url, "not a homeserver URL");
    assert!(store_path.is_dir());
    assert!(factory.requests().is_empty());
    Ok(())
}

#[tokio::test]
async fn restore_sessions_reports_live_client_without_store_or_valid_url() -> Result<()> {
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let context = TestContext::with_factory(factory.clone())?;
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let mut session = stored_session("alice@example", "token-1");
    session.homeserver_url = "not a homeserver URL".to_owned();
    context.manager.save_session(&session);
    let live = context
        .manager
        .prepare_client_session("alice@example", client)?;
    assert!(context.manager.commit_client_session(live)?);
    assert!(!context.data_dir.join("alice@example").exists());

    let restored = context.manager.restore_sessions_with_status().await;

    assert_eq!(restored.client_ids, vec!["alice@example"]);
    assert!(context.manager.get_client("alice@example").is_some());
    assert!(context.manager.stored_session("alice@example").is_some());
    assert!(factory.requests().is_empty());
    Ok(())
}

#[tokio::test]
async fn restore_sessions_registers_cold_client_and_starts_sync() -> Result<()> {
    const CLIENT_ID: &str = "alice@example";

    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(client)));
    let context = TestContext::with_factory(factory.clone())?;
    let store_path = context.data_dir.join(CLIENT_ID);
    std::fs::create_dir_all(&store_path)?;
    let mut session = stored_session(CLIENT_ID, "token-1");
    session.homeserver_url = crate::auth::test_support::accepted_local_url(&mock);
    context.manager.save_session(&session);

    let restored = context.manager.restore_sessions_with_status().await;

    assert_eq!(restored.client_ids, vec![CLIENT_ID]);
    assert_eq!(context.manager.client_ids(), vec![CLIENT_ID]);
    let live_session = context
        .manager
        .get_client(CLIENT_ID)
        .expect("cold restore should register one live client session");
    assert_eq!(live_session.id, CLIENT_ID);
    assert_eq!(
        live_session.client.user_id().map(ToString::to_string),
        Some(session.user_id.clone())
    );

    let sync_service = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("cold restore should register one sync runtime");
    assert!(sync_service.belongs_to(&live_session));
    let status = context.manager.client_sync_status(CLIENT_ID)?;
    assert_eq!(status.client_id, CLIENT_ID);
    assert_eq!(status.lifecycle, SyncLifecycle::Running);

    assert_eq!(
        factory.requests(),
        vec![AuthenticationClientBuildRequest::sqlite(
            url::Url::parse(&session.homeserver_url)?,
            store_path,
        )]
    );

    sync_service.stop().await;
    Ok(())
}

#[tokio::test]
async fn restore_sessions_resets_mismatched_store_and_removes_session() -> Result<()> {
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Err(
        crypto_store_mismatch_error(),
    )));
    let context = TestContext::with_factory(factory.clone())?;
    let store_path = context.data_dir.join("alice@example");
    std::fs::create_dir_all(&store_path)?;
    let sentinel = store_path.join("stale-store-sentinel");
    std::fs::write(&sentinel, b"stale")?;
    context
        .manager
        .save_session(&stored_session("alice@example", "token-1"));

    let restored = context.manager.restore_sessions_with_status().await;

    assert!(!restored.needs_retry);
    assert!(restored.client_ids.is_empty());
    assert!(
        !sentinel.exists(),
        "a construction mismatch must reset the stale local store"
    );
    assert!(store_path.is_dir());
    assert!(context.manager.stored_session("alice@example").is_none());
    assert!(context.manager.read_sessions().is_empty());
    assert_eq!(
        factory.requests(),
        vec![AuthenticationClientBuildRequest::sqlite(
            url::Url::parse("https://matrix.example")?,
            store_path,
        )]
    );
    Ok(())
}

#[tokio::test]
async fn restore_sessions_retains_store_and_session_after_generic_build_failure() -> Result<()> {
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Err(
        CoreError::msg("restored client construction failed"),
    )));
    let context = TestContext::with_factory(factory.clone())?;
    let store_path = context.data_dir.join("alice@example");
    std::fs::create_dir_all(&store_path)?;
    let sentinel = store_path.join("existing-store-sentinel");
    std::fs::write(&sentinel, b"retain")?;
    let session = stored_session("alice@example", "token-1");
    context.manager.save_session(&session);

    let restored = context.manager.restore_sessions_with_status().await;

    assert!(restored.needs_retry);
    assert!(restored.client_ids.is_empty());
    assert!(
        sentinel.exists(),
        "a generic construction failure must retain the local store"
    );
    let retained = context
        .manager
        .stored_session("alice@example")
        .expect("a generic build failure must retain the stored session");
    assert_eq!(retained.client_id, session.client_id);
    assert_eq!(retained.homeserver_url, session.homeserver_url);
    assert_eq!(retained.access_token, session.access_token);
    assert_eq!(
        factory.requests(),
        vec![AuthenticationClientBuildRequest::sqlite(
            url::Url::parse("https://matrix.example")?,
            store_path,
        )]
    );
    Ok(())
}

#[tokio::test]
async fn indeterminate_store_access_keeps_credentials_and_healthy_accounts_across_retry()
-> Result<()> {
    const HEALTHY: &str = "healthy@example";
    const BLOCKED: &str = "blocked@example";

    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().unlogged().build().await;
    let factory = Arc::new(RecordingAuthenticationClientFactory::returning(Ok(client)));
    let context = TestContext::with_factory(factory.clone())?;
    let live = context
        .manager
        .prepare_client_session(HEALTHY, mock.client_builder().build().await)?;
    assert!(context.manager.commit_client_session(live.clone())?);

    let mut blocked = stored_session(BLOCKED, "retained-token");
    let id: crate::auth::SessionStoreId = Uuid::new_v4().into();
    blocked.store_id = Some(id.clone());
    blocked.homeserver_url = crate::auth::test_support::accepted_local_url(&mock);
    context.manager.save_session(&blocked);
    let manifest = std::fs::read(&context.manager.sessions_path)?;
    // A non-directory parent makes the metadata lookup fail on every platform,
    // including when the test runner can bypass ordinary directory permissions.
    let root = context.data_dir.join(".session-stores");
    std::fs::write(&root, "obstructed")?;

    let report = context.manager.restore_sessions_with_status().await;
    assert!(report.needs_retry);
    assert_eq!(report.client_ids, [HEALTHY]);
    assert!(manifest == std::fs::read(&context.manager.sessions_path)?);
    assert!(factory.requests().is_empty());

    std::fs::remove_file(&root)?;
    std::fs::create_dir_all(root.join(String::from(id)))?;
    for _ in 0..2 {
        let report = context.manager.restore_sessions_with_status().await;
        assert!(!report.needs_retry);
        assert_eq!(report.client_ids, [HEALTHY, BLOCKED]);
        assert!(Arc::ptr_eq(
            &live,
            &context
                .manager
                .get_client(HEALTHY)
                .expect("healthy runtime")
        ));
    }
    let blocked_transition = context.manager.session_transitions.lock(BLOCKED).await;
    let retry = context.manager.restore_sessions_with_status();
    tokio::pin!(retry);
    assert!(futures_util::poll!(&mut retry).is_pending());
    mock.mock_logout().ok().expect(1).mount().await;
    context.manager.logout(HEALTHY).await?;
    drop(blocked_transition);
    assert_eq!(retry.await.client_ids, [BLOCKED]);
    assert_eq!(factory.requests().len(), 1);
    context
        .manager
        .registered_sync_service(BLOCKED)
        .expect("restored sync")
        .stop()
        .await;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn unreadable_logout_barrier_preserves_credentials_and_store_without_adoption() -> Result<()>
{
    const ACCOUNT: &str = "alice@example";
    let factory = Arc::new(RecordingAuthenticationClientFactory::recording_only());
    let context = TestContext::with_factory(factory.clone())?;
    context
        .manager
        .save_session(&stored_session(ACCOUNT, "retained-token"));
    let manifest = std::fs::read(&context.manager.sessions_path)?;
    let directory = context.data_dir.join(ACCOUNT);
    std::fs::create_dir(&directory)?;
    let marker = context.manager.logout_marker_path(ACCOUNT);
    std::os::unix::fs::symlink(context.data_dir.join("unavailable-marker-target"), &marker)?;
    let report = context.manager.restore_sessions_with_status().await;
    assert!(report.needs_retry);
    assert!(report.client_ids.is_empty());
    assert!(manifest == std::fs::read(&context.manager.sessions_path)?);
    assert!(directory.is_dir());
    assert!(context.manager.prepare_explicit_login(ACCOUNT).is_err());
    assert!(directory.is_dir());
    assert!(factory.requests().is_empty());
    Ok(())
}
