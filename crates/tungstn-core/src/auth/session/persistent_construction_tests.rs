use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use matrix_sdk::{encryption::BackupDownloadStrategy, test_utils::mocks::MatrixMockServer};
use serde_json::json;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path},
};

use crate::{
    auth::client_factory::{
        AuthenticationClientBuildRequest, AuthenticationClientFactory,
        SdkAuthenticationClientFactory, sqlite_encryption_settings,
    },
    client::ClientManager,
    error::Result,
    event_bus::EventBus,
    search::SearchIndexService,
};

struct TestDataDir(PathBuf);

impl TestDataDir {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!(
            "tungstn-core-persistent-construction-tests-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&path)?;
        Ok(Self(path))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDataDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn client_manager(data_dir: &Path) -> Result<Arc<ClientManager>> {
    let events = Arc::new(EventBus::new());
    let search = Arc::new(SearchIndexService::open(
        data_dir.join("search").join("search-index.sqlite3"),
    )?);

    ClientManager::new(data_dir.to_path_buf(), events, search).map(Arc::new)
}

fn temporary_sso_store_names(data_dir: &Path) -> Result<Vec<String>> {
    Ok(std::fs::read_dir(data_dir)?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.starts_with(".sso-login-"))
        .collect())
}

#[test]
fn persistent_client_encryption_policy_is_explicit() {
    let settings = sqlite_encryption_settings();

    assert!(settings.auto_enable_cross_signing);
    assert!(settings.auto_enable_backups);
    assert!(matches!(
        settings.backup_download_strategy,
        BackupDownloadStrategy::AfterDecryptionFailure
    ));
}

#[tokio::test]
async fn persistent_client_uses_requested_homeserver_and_sqlite_store_path() -> Result<()> {
    let mock = MatrixMockServer::new().await;
    let data_dir = TestDataDir::new()?;
    let store_path = data_dir.path().join("requested-store");
    let homeserver = url::Url::parse(&crate::auth::test_support::accepted_local_url(&mock))?;

    let client = SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::sqlite(
            homeserver.clone(),
            store_path.clone(),
        ))
        .await?;

    assert_eq!(client.homeserver(), homeserver);
    // Candidate receive-policy tests must not silently alter production defaults.
    // Tightening sender-device trust requires explicit rollout compatibility work.
    assert!(matches!(
        client.decryption_settings().sender_device_trust_requirement,
        matrix_sdk_base::crypto::TrustRequirement::Untrusted
    ));
    assert!(store_path.join("matrix-sdk-state.sqlite3").is_file());
    assert!(store_path.join("matrix-sdk-crypto.sqlite3").is_file());

    drop(client);
    SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::sqlite(
            homeserver, store_path,
        ))
        .await?;

    Ok(())
}

#[tokio::test]
async fn failed_sso_token_login_does_not_create_temporary_sqlite_store() -> Result<()> {
    let mock = MatrixMockServer::new().await;
    let data_dir = TestDataDir::new()?;
    let manager = client_manager(data_dir.path())?;
    let homeserver = crate::auth::test_support::accepted_local_url(&mock);
    mock.mock_versions().ok().mount().await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/login"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "errcode": "M_FORBIDDEN",
            "error": "Rejected SSO token"
        })))
        .expect(1)
        .mount(&mock)
        .await;

    let result = manager
        .login_sso_token(&homeserver, "rejected-token")
        .await
        .expect_err("rejected SSO token must return a login error");
    assert_eq!(
        result.to_string(),
        "matrix API error (M_FORBIDDEN): Rejected SSO token"
    );
    assert!(
        temporary_sso_store_names(data_dir.path())?.is_empty(),
        "failed SSO login must not retain a temporary SQLite store"
    );

    Ok(())
}
