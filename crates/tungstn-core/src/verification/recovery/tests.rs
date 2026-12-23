use std::{collections::HashMap, sync::Arc};

use matrix_sdk::{
    Client,
    config::RequestConfig,
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    ruma::user_id,
    test_utils::mocks::MatrixMockServer,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use wiremock::{
    Mock, Request, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::*;
use crate::{
    client::{ClientRuntime, ClientSession},
    event_bus::EventBus,
};

#[derive(Default)]
struct ServerState {
    account_data: HashMap<String, Value>,
    backup: Option<Value>,
    backup_creations: usize,
    account_writes: usize,
    unavailable: bool,
}

struct Fixture {
    server: MatrixMockServer,
    state: Arc<Mutex<ServerState>>,
    client: Client,
    handle: VerificationHandle,
}

fn not_found() -> ResponseTemplate {
    ResponseTemplate::new(404)
        .set_body_json(json!({"errcode": "M_NOT_FOUND", "error": "Not found"}))
}

impl Fixture {
    async fn new(auto_setup: bool, auto_backup: bool) -> Self {
        let server = MatrixMockServer::new().await;
        server.mock_crypto_endpoints_preset().await;
        let state = Arc::new(Mutex::new(ServerState::default()));
        Mock::given(path_regex(r"^/_matrix/client/.*/user/.*/account_data/"))
            .respond_with({
                let state = state.clone();
                move |request: &Request| {
                    let mut state = state.lock();
                    if state.unavailable {
                        return ResponseTemplate::new(503);
                    }
                    let event_type = request
                        .url
                        .path()
                        .split("/account_data/")
                        .nth(1)
                        .expect("account data path");
                    if request.method == "PUT" {
                        state.account_writes += 1;
                        state.account_data.insert(
                            event_type.to_owned(),
                            request.body_json().expect("account data JSON"),
                        );
                        ResponseTemplate::new(200).set_body_json(json!({}))
                    } else {
                        state
                            .account_data
                            .get(event_type)
                            .map_or_else(not_found, |data| {
                                ResponseTemplate::new(200).set_body_json(data)
                            })
                    }
                }
            })
            .mount(server.server())
            .await;
        Mock::given(path_regex(r"^/_matrix/client/.*/room_keys/version$"))
            .respond_with({
                let state = state.clone();
                move |request: &Request| {
                    let mut state = state.lock();
                    if state.unavailable {
                        return ResponseTemplate::new(503);
                    }
                    if request.method == "POST" {
                        state.backup_creations += 1;
                        let version = state.backup_creations.to_string();
                        let mut backup: Value = request.body_json().expect("backup JSON");
                        backup["version"] = json!(version);
                        backup["count"] = json!(0);
                        backup["etag"] = json!("etag");
                        state.backup = Some(backup);
                        ResponseTemplate::new(200).set_body_json(json!({"version": version}))
                    } else {
                        state.backup.as_ref().map_or_else(not_found, |backup| {
                            ResponseTemplate::new(200).set_body_json(backup)
                        })
                    }
                }
            })
            .mount(server.server())
            .await;
        Mock::given(method("DELETE"))
            .and(path_regex(r"/room_keys/version/"))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(server.server())
            .await;

        let client = Self::build_client(&server, "FIRST", auto_setup, auto_backup).await;
        let events = Arc::new(EventBus::new());
        let runtime = Arc::new(ClientRuntime::new(
            Arc::new(ClientSession::new(
                "recovery-test".to_owned(),
                client.clone(),
                None,
            )),
            events.clone(),
        ));
        let handle = VerificationHandle::new(runtime, std::env::temp_dir(), events);
        Self {
            server,
            state,
            client,
            handle,
        }
    }

    async fn build_client(
        server: &MatrixMockServer,
        device: &str,
        auto_setup: bool,
        auto_backup: bool,
    ) -> Client {
        let client = server
            .client_builder_for_crypto_end_to_end(user_id!("@new:example.org"), device.into())
            .on_builder(|builder| {
                builder
                    .request_config(RequestConfig::new().disable_retry())
                    .with_encryption_settings(EncryptionSettings {
                        auto_enable_cross_signing: auto_setup,
                        auto_enable_backups: auto_backup,
                        backup_download_strategy: BackupDownloadStrategy::Manual,
                    })
            })
            .build()
            .await;
        client
            .encryption()
            .wait_for_e2ee_initialization_tasks()
            .await;
        client
    }

    fn writes(&self) -> (usize, usize) {
        let state = self.state.lock();
        (state.backup_creations, state.account_writes)
    }

    async fn other_handle(&self) -> VerificationHandle {
        let client = Self::build_client(&self.server, "SECOND", false, false).await;
        self.server.mock_sync().ok_and_run(&client, |_| {}).await;
        let events = Arc::new(EventBus::new());
        let runtime = Arc::new(ClientRuntime::new(
            Arc::new(ClientSession::new("second-device".to_owned(), client, None)),
            events.clone(),
        ));
        VerificationHandle::new(runtime, std::env::temp_dir(), events)
    }
}

#[tokio::test]
async fn fresh_account_creates_first_recovery_key_without_replacing_automatic_backup() {
    let fixture = Fixture::new(true, true).await;
    let before = fixture
        .handle
        .get_security_state()
        .await
        .expect("security state");
    assert_eq!(before.recovery, SecurityRecoveryState::Disabled);
    assert_eq!(
        before.cross_signing_private_keys,
        CrossSigningPrivateKeyState::Complete
    );
    assert_eq!(before.remote_backup, RemoteBackupState::Present);
    assert_eq!(before.recovery_setup, RecoverySetupCapability::CreateKey);
    assert!(before.recovery_key_id.is_none());
    assert!(fixture.client.encryption().backups().are_enabled().await);
    let backup_before = fixture.state.lock().backup.clone();

    let key = fixture
        .handle
        .enable_recovery()
        .await
        .expect("first key creation");
    assert!(!key.recovery_key.is_empty());
    let after = fixture
        .handle
        .get_security_state()
        .await
        .expect("post-creation state");
    assert_eq!(after.recovery, SecurityRecoveryState::Enabled);
    assert_eq!(after.recovery_setup, RecoverySetupCapability::ChangeKey);
    assert!(after.recovery_key_id.is_some());
    assert_eq!(key.recovery_key_id, after.recovery_key_id);
    assert_eq!(key.user_id.as_deref(), Some("@new:example.org"));
    assert_eq!(
        key.homeserver_url,
        Some(fixture.client.homeserver().to_string())
    );
    assert_eq!(fixture.state.lock().backup, backup_before);
    assert_eq!(fixture.state.lock().backup_creations, 1);

    // The exported key really opens SDK Secret Storage; never print the key.
    assert!(
        fixture
            .client
            .encryption()
            .secret_storage()
            .open_secret_store(&key.recovery_key)
            .await
            .is_ok()
    );
    let writes = fixture.writes();
    assert!(fixture.handle.enable_recovery().await.is_err());
    assert_eq!(
        fixture.writes(),
        writes,
        "repeated creation must not rotate the key"
    );
}

#[tokio::test]
async fn save_metadata_never_acknowledges_a_different_or_unverifiable_key() {
    let fixture = Fixture::new(true, true).await;
    let original = fixture.handle.enable_recovery().await.expect("first key");
    let replacement = fixture
        .handle
        .change_recovery_key()
        .await
        .expect("replacement key");
    assert!(replacement.recovery_key_id.is_some());
    assert_ne!(original.recovery_key_id, replacement.recovery_key_id);
    assert!(
        validated_recovery_key_id(&fixture.client, &original.recovery_key)
            .await
            .is_none()
    );

    let event_type = format!(
        "m.secret_storage.key.{}",
        replacement
            .recovery_key_id
            .as_deref()
            .expect("validated ID")
    );
    let content = fixture.state.lock().account_data[&event_type].clone();
    for field in ["iv", "mac"] {
        let mut incomplete = content.clone();
        incomplete.as_object_mut().expect("object").remove(field);
        fixture
            .state
            .lock()
            .account_data
            .insert(event_type.clone(), incomplete);
        assert!(
            validated_recovery_key_id(&fixture.client, &replacement.recovery_key)
                .await
                .is_none()
        );
    }
    fixture.state.lock().unavailable = true;
    let result = creation_result(&fixture.client, replacement.recovery_key.clone()).await;
    assert!(result.recovery_key_id.is_none());
    // Avoid printing secrets in assertion diagnostics.
    assert!(result.recovery_key == replacement.recovery_key);
    assert!(result.homeserver_url.is_some());
}

#[tokio::test]
async fn recovery_progress_identifier_tracks_the_server_setup_without_becoming_a_secret() {
    let fixture = Fixture::new(true, true).await;
    let created = fixture.handle.enable_recovery().await.expect("first key");
    let first = RecoverySnapshot::load(&fixture.client).await;
    assert!(first.key_id.is_some());
    assert!(first.key_id.as_deref() != Some(created.recovery_key.as_str()));
    assert_eq!(
        first.key_id,
        RecoverySnapshot::load(&fixture.client).await.key_id
    );

    fixture
        .handle
        .change_recovery_key()
        .await
        .expect("explicit replacement");
    let replacement = RecoverySnapshot::load(&fixture.client).await;
    assert!(replacement.key_id.is_some());
    assert_ne!(first.key_id, replacement.key_id);

    fixture.state.lock().unavailable = true;
    let unavailable = RecoverySnapshot::load(&fixture.client).await;
    assert!(unavailable.key_id.is_none());
    assert_eq!(unavailable.capability, RecoverySetupCapability::Unavailable);
}

#[tokio::test]
async fn existing_secret_storage_routes_a_new_device_to_recovery_without_mutation() {
    let fixture = Fixture::new(true, true).await;
    let key = fixture.handle.enable_recovery().await.expect("initial key");
    let other = fixture.other_handle().await;
    let snapshot = RecoverySnapshot::load(&other.session().client).await;
    assert_eq!(snapshot.state, SecurityRecoveryState::Incomplete);
    assert_eq!(snapshot.capability, RecoverySetupCapability::Recover);
    let writes = fixture.writes();
    assert!(
        snapshot
            .require(RecoverySetupCapability::CreateKey)
            .is_err()
    );
    other
        .recover_with_recovery_key(&key.recovery_key)
        .await
        .expect("restore existing secrets");
    assert_eq!(
        RecoverySnapshot::load(&other.session().client)
            .await
            .capability,
        RecoverySetupCapability::ChangeKey
    );
    assert_eq!(
        fixture.writes(),
        writes,
        "restoration must preserve server data"
    );
}

#[tokio::test]
async fn invalid_keys_and_service_failures_are_distinct_and_never_reset_identity() {
    use crate::error::CoreError;

    let fixture = Fixture::new(true, true).await;
    let old_key = fixture.handle.enable_recovery().await.expect("initial key");
    let current_key = fixture
        .handle
        .change_recovery_key()
        .await
        .expect("replacement key");
    let other = fixture.other_handle().await;
    let writes = fixture.writes();
    let backup = fixture.state.lock().backup.clone();
    for key in ["invalid input", old_key.recovery_key.as_str()] {
        let result = other.recover_with_recovery_key(key).await;
        assert!(matches!(
            result,
            Err(CoreError::Verification(
                VerificationError::InvalidRecoveryKey
            ))
        ));
    }
    fixture.state.lock().unavailable = true;
    let result = other
        .recover_with_recovery_key(&current_key.recovery_key)
        .await;
    assert!(matches!(
        result,
        Err(CoreError::Verification(VerificationError::RecoveryFailed))
    ));
    fixture.state.lock().unavailable = false;
    let event_type = format!(
        "m.secret_storage.key.{}",
        current_key.recovery_key_id.as_deref().expect("key ID")
    );
    fixture
        .state
        .lock()
        .account_data
        .get_mut(&event_type)
        .expect("key metadata")["iv"] = json!("AQ");
    let result = other
        .recover_with_recovery_key(&current_key.recovery_key)
        .await;
    assert!(matches!(
        result,
        Err(CoreError::Verification(VerificationError::RecoveryFailed))
    ));
    assert_eq!(
        fixture.writes(),
        writes,
        "failed recovery must not change server data"
    );
    assert_eq!(fixture.state.lock().backup, backup);
}

#[tokio::test]
async fn remote_only_backup_requires_reconnection_and_is_never_replaced() {
    let fixture = Fixture::new(true, false).await;
    let remote = Fixture::new(true, true).await;
    fixture.state.lock().backup = remote.state.lock().backup.clone();
    let before = fixture.writes();
    let snapshot = fixture
        .handle
        .get_security_state()
        .await
        .expect("security state");
    assert_eq!(snapshot.recovery, SecurityRecoveryState::Disabled);
    assert_eq!(
        snapshot.recovery_setup,
        RecoverySetupCapability::ReconnectBackup
    );
    assert!(fixture.handle.enable_recovery().await.is_err());
    assert_eq!(fixture.writes(), before);
}

#[tokio::test]
async fn server_failure_and_stale_capabilities_cannot_overwrite_secret_storage() {
    let fixture = Fixture::new(true, true).await;
    assert_eq!(
        RecoverySnapshot::load(&fixture.client).await.capability,
        RecoverySetupCapability::CreateKey
    );
    let before = fixture.writes();
    fixture.state.lock().unavailable = true;
    assert_eq!(
        RecoverySnapshot::load(&fixture.client).await.capability,
        RecoverySetupCapability::Unavailable
    );
    assert!(fixture.handle.enable_recovery().await.is_err());
    fixture.state.lock().unavailable = false;
    // Simulate another device setting up recovery before this device syncs it.
    fixture.state.lock().account_data.insert(
        "m.secret_storage.default_key".to_owned(),
        json!({"key": "existing-key"}),
    );
    assert!(fixture.handle.enable_recovery().await.is_err());
    assert_eq!(fixture.writes(), before);
}

#[tokio::test]
async fn missing_identity_secrets_cannot_create_recovery() {
    let fixture = Fixture::new(false, false).await;
    let snapshot = RecoverySnapshot::load(&fixture.client).await;
    assert_eq!(snapshot.state, SecurityRecoveryState::Disabled);
    assert_eq!(snapshot.capability, RecoverySetupCapability::VerifyDevice);
    let before = fixture.writes();
    assert!(fixture.handle.enable_recovery().await.is_err());
    assert_eq!(fixture.writes(), before);
}

#[tokio::test]
async fn first_key_creation_can_also_create_an_absent_backup() {
    let fixture = Fixture::new(true, false).await;
    let before = fixture
        .handle
        .get_security_state()
        .await
        .expect("security state");
    assert_eq!(before.remote_backup, RemoteBackupState::Absent);
    assert_eq!(before.recovery_setup, RecoverySetupCapability::CreateKey);
    assert!(fixture.handle.change_recovery_key().await.is_err());
    assert!(fixture.handle.enable_recovery().await.is_ok());
    assert_eq!(fixture.state.lock().backup_creations, 1);
    assert_eq!(
        RecoverySnapshot::load(&fixture.client).await.capability,
        RecoverySetupCapability::ChangeKey
    );
}

#[tokio::test]
async fn unknown_sdk_state_stays_unavailable_even_when_the_server_recovers() {
    let fixture = Fixture::new(false, false).await;
    fixture.state.lock().unavailable = true;
    let unknown = Fixture::build_client(&fixture.server, "UNKNOWN", false, false).await;
    let failed = RecoverySnapshot::load(&unknown).await;
    assert_eq!(failed.state, SecurityRecoveryState::Unknown);
    assert_eq!(failed.capability, RecoverySetupCapability::Unavailable);
    fixture.state.lock().unavailable = false;
    let retry = RecoverySnapshot::load(&unknown).await;
    assert_eq!(retry.capability, RecoverySetupCapability::Unavailable);
    assert!(retry.require(RecoverySetupCapability::CreateKey).is_err());
}

#[tokio::test]
async fn concurrent_creation_adopts_one_key_and_retired_handles_cannot_mutate() {
    let fixture = Fixture::new(true, true).await;
    let (first, second) = tokio::join!(
        fixture.handle.enable_recovery(),
        fixture.handle.enable_recovery()
    );
    assert_ne!(
        first.is_ok(),
        second.is_ok(),
        "exactly one first-key creation must succeed"
    );
    let before = fixture.writes();
    drop(fixture.handle.runtime.retire_observers());
    assert!(fixture.handle.change_recovery_key().await.is_err());
    assert_eq!(fixture.writes(), before);
}
