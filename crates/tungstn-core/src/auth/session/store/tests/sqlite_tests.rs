use matrix_sdk_base::crypto::{
    OlmMachine, OlmMachineBuilder,
    store::{CryptoStore, types::BackupDecryptionKey},
    types::{BackupSecrets, MegolmBackupV1Curve25519AesSha2Secrets},
};
use matrix_sdk_sqlite::SqliteCryptoStore;

use super::*;

#[tokio::test]
async fn imported_device_identity_and_secret_bundle_survive_adoption_and_restart()
-> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let server = MatrixMockServer::new().await;
    server.mock_versions().ok().mount().await;
    let auth = mock_session(SessionTokens {
        access_token: "synthetic-access".into(),
        refresh_token: Some("synthetic-refresh".into()),
    });
    let meta = auth.user.meta.clone();
    let source = OlmMachine::new(&meta.user_id, "SOURCE".into()).await;
    source.bootstrap_cross_signing(false).await?;
    let mut bundle = source.store().export_secrets_bundle().await?;
    bundle.backup = Some(BackupSecrets::MegolmBackupV1Curve25519AesSha2(
        MegolmBackupV1Curve25519AesSha2Secrets {
            key: BackupDecryptionKey::new(),
            backup_version: "fixture-backup".into(),
        },
    ));

    // QR completion imports into this same SDK store. Seed before opening the
    // SDK client, so this fixture never relies on competing crypto caches.
    let id: SessionStoreId = Uuid::new_v4().into();
    let path = session_store_path(context.data_dir(), CLIENT_ID, Some(&id))?;
    let crypto = SqliteCryptoStore::open(&path, None).await?;
    let machine = OlmMachineBuilder::new(&meta.user_id, &meta.device_id)
        .with_crypto_store(crypto)
        .build()
        .await?;
    machine.store().import_secrets_bundle(&bundle).await?;
    assert!(machine.cross_signing_status().await.is_complete());
    let identity = machine.identity_keys();
    drop(machine);

    let client = SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::sqlite(
            url::Url::parse(&crate::auth::test_support::accepted_local_url(&server))?,
            path.clone(),
        ))
        .await?;
    let session =
        context
            .manager
            .prepare_client_session_in_store(CLIENT_ID, client, Some(id.clone()))?;
    session.client.restore_session(auth).await?;
    assert!(context.manager.commit_client_session(session.clone())?);
    assert!(Arc::ptr_eq(
        &session,
        &context
            .manager
            .get_client(CLIENT_ID)
            .expect("exact candidate")
    ));
    session.client.pause().await?;
    context.manager.runtimes.write().remove(CLIENT_ID);
    drop(session);

    // This uses the production restore factory and checkpoint, including sync
    // construction, rather than manually reopening the SDK with a known path.
    let restarted = restart(&context)?;
    assert_eq!(restarted.restore_sessions().await, vec![CLIENT_ID]);
    let restored = restarted.get_client(CLIENT_ID).expect("restored account");
    assert_eq!(restored.store_id, Some(id.clone()));
    assert_eq!(
        restarted
            .stored_session(CLIENT_ID)
            .expect("restored checkpoint")
            .store_id,
        Some(id)
    );
    assert!(!context.data_dir().join(CLIENT_ID).exists());
    if let Some(sync) = restarted.registered_sync_service(CLIENT_ID) {
        sync.stop().await;
    }
    restored.client.pause().await?;
    restarted.runtimes.write().remove(CLIENT_ID);
    drop(restored);
    drop(restarted);

    let crypto = SqliteCryptoStore::open(&path, None).await?;
    let account = crypto
        .load_account()
        .await?
        .expect("retained device account");
    assert_eq!(account.static_data().user_id(), &meta.user_id);
    assert_eq!(account.static_data().device_id(), &meta.device_id);
    assert_eq!(account.static_data().identity_keys(), identity);
    drop(crypto);
    let (user, after) = matrix_sdk::encryption::export_secrets_bundle_from_store(&path, None)
        .await?
        .expect("retained identity secrets");
    assert_eq!(user, meta.user_id);
    // Do not print secrets even for a failing assertion.
    assert!(
        serde_json::to_value(bundle)? == serde_json::to_value(after)?,
        "cross-signing and backup secrets survive process-style reconstruction"
    );
    Ok(())
}
