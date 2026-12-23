use std::sync::Arc;

use matrix_sdk::{
    SessionMeta,
    authentication::{SessionTokens, matrix::MatrixSession},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_base::crypto::store::CryptoStore;
use matrix_sdk_sqlite::SqliteCryptoStore;
use serde_json::json;
use tungstn_ipc_types::{LoginResult, LogoutLocalCleanup};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path},
};

use super::{SessionStoreId, session_store_path};
use crate::{
    auth::{
        client_factory::{
            AuthenticationClientBuildRequest, AuthenticationClientFactory,
            SdkAuthenticationClientFactory,
        },
        session::StoredSession,
        test_support::{AuthenticationTestContext, accepted_local_url},
    },
    client::ClientManager,
    sync::{
        SessionInvalidation, SessionInvalidationDecision, SessionInvalidationHandler, SyncService,
    },
};

const ACCOUNT: &str = "alice@example.org";

#[test]
fn incomplete_json_logout_marker_does_not_select_the_legacy_store() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let account = "alice@example.org";
    let legacy = context.data_dir().join(account);
    std::fs::create_dir(&legacy)?;
    std::fs::write(legacy.join("keep"), "legacy account data")?;
    std::fs::write(context.manager.logout_marker_path(account), "{}")?;

    assert_eq!(
        context.manager.remove_session_persistence(account),
        (
            LogoutLocalCleanup::Incomplete,
            LogoutLocalCleanup::Incomplete
        ),
        "a structured marker must identify its cleanup store explicitly"
    );
    assert!(legacy.join("keep").is_file());
    Ok(())
}

#[test]
fn legacy_cleanup_cannot_target_the_shared_managed_store_root() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let shared_root = context.data_dir().join(".session-stores");
    let other_store = shared_root.join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&other_store)?;
    std::fs::write(other_store.join("keep"), "another account's crypto store")?;
    std::fs::write(context.manager.logout_marker_path(".session-stores"), "")?;

    assert_eq!(
        context
            .manager
            .remove_session_persistence(".session-stores"),
        (
            LogoutLocalCleanup::Incomplete,
            LogoutLocalCleanup::Incomplete
        ),
        "a corrupt legacy account name cannot name the shared store container"
    );
    assert!(other_store.join("keep").is_file());
    Ok(())
}

#[tokio::test]
async fn password_and_browser_reauthentication_reopen_the_saved_sqlite_store() -> anyhow::Result<()>
{
    for browser in [false, true] {
        let context = AuthenticationTestContext::new()?;
        let server = MatrixMockServer::new().await;
        server.mock_versions().ok().mount().await;
        server.mock_upload_keys().ok().mount().await;
        server.mock_query_keys().ok().mount().await;
        let url = url::Url::parse(&accepted_local_url(&server))?;
        let id: SessionStoreId = uuid::Uuid::new_v4().into();
        let store = session_store_path(context.data_dir(), ACCOUNT, Some(&id))?;
        let auth = MatrixSession {
            meta: SessionMeta {
                user_id: "@alice:example.org".parse()?,
                device_id: "RETAINED".into(),
            },
            tokens: SessionTokens {
                access_token: "synthetic-original".into(),
                refresh_token: None,
            },
        };
        let seed = SdkAuthenticationClientFactory
            .build(AuthenticationClientBuildRequest::sqlite(
                url.clone(),
                store.clone(),
            ))
            .await?;
        seed.restore_session(auth.clone()).await?;
        let mut checkpoint = StoredSession::from_client(ACCOUNT, &seed, Some(id.clone()))?;
        checkpoint.invalidated = true;
        checkpoint.soft_logout = true;
        context.manager.save_session(&checkpoint);
        seed.pause().await?;
        drop(seed);
        let crypto = SqliteCryptoStore::open(&store, None).await?;
        let identity = crypto
            .load_account()
            .await?
            .expect("seeded device")
            .static_data()
            .identity_keys();
        drop(crypto);
        std::fs::write(store.join("retained-sentinel"), "keep this exact store")?;

        let outcome = if browser {
            let attempt_id = context.manager.sso_logins.begin_oauth();
            let attempt = context
                .manager
                .sso_logins
                .claim_oauth(&attempt_id)
                .expect("pending browser attempt");
            let mut new_auth = auth;
            new_auth.tokens.access_token = "synthetic-reauthenticated".into();
            context
                .manager
                .adopt_browser_session(&attempt, &url, ACCOUNT, &new_auth.into())
                .await?
        } else {
            Mock::given(method("POST")).and(path("/_matrix/client/v3/login"))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "user_id": "@alice:example.org", "device_id": "RETAINED", "access_token": "synthetic-reauthenticated"
                }))).expect(1).mount(&server).await;
            let result = context
                .manager
                .login_password(url.as_str(), "@alice:example.org", "synthetic-password")
                .await?;
            let requests = server.received_requests().await.expect("recorded login");
            let request = requests
                .iter()
                .find(|request| request.url.path() == "/_matrix/client/v3/login")
                .expect("password request");
            assert_eq!(
                request.body_json::<serde_json::Value>()?["device_id"],
                "RETAINED"
            );
            result
        };
        assert!(matches!(outcome, LoginResult::Success { .. }));
        assert_eq!(
            context
                .manager
                .stored_session(ACCOUNT)
                .expect("reauthenticated checkpoint")
                .store_id,
            Some(id)
        );
        assert!(!context.data_dir().join(ACCOUNT).exists());
        assert!(store.join("retained-sentinel").is_file());
        let live = context
            .manager
            .get_client(ACCOUNT)
            .expect("reauthenticated runtime");
        live.client.pause().await?;
        context.manager.runtimes.write().remove(ACCOUNT);
        drop(live);
        let crypto = SqliteCryptoStore::open(&store, None).await?;
        assert_eq!(
            crypto
                .load_account()
                .await?
                .expect("retained device")
                .static_data()
                .identity_keys(),
            identity
        );
    }
    Ok(())
}

#[tokio::test]
async fn logout_and_hard_invalidation_preserve_the_cleanup_target_after_restart()
-> anyhow::Result<()> {
    for hard_invalidation in [false, true] {
        let context = AuthenticationTestContext::new()?;
        let server = MatrixMockServer::new().await;
        let id: SessionStoreId = uuid::Uuid::new_v4().into();
        let store = session_store_path(context.data_dir(), ACCOUNT, Some(&id))?;
        std::fs::create_dir_all(store.parent().expect("managed root"))?;
        // A file at the selected store path deterministically prevents directory
        // cleanup, while an in-memory SDK client isolates lifecycle ownership.
        std::fs::write(&store, "temporarily blocked cleanup")?;
        let legacy = context.data_dir().join(ACCOUNT);
        std::fs::create_dir(&legacy)?;
        std::fs::write(legacy.join("keep"), "unrelated legacy directory")?;
        let client = server.client_builder().build().await;
        let session = context
            .manager
            .prepare_client_session_in_store(ACCOUNT, client, Some(id))?;
        assert!(context.manager.commit_client_session(session.clone())?);
        let search = context.manager.search.path();
        let sql = rusqlite::Connection::open(search)?;
        let insert = "INSERT INTO indexed_events(client_id,room_id,event_id,sender_id,origin_server_ts,event_type,body,indexed_at_ms)
            VALUES (?1, '!r', '$e', '@s', 1, 'm.room.message', ?2, 1)";
        sql.execute(insert, [ACCOUNT, "uniqueretiredsearchword"])?;
        sql.execute(insert, ["other", "othersearchword"])?;
        sql.execute(
            "INSERT INTO indexed_events_fts(rowid,body) SELECT rowid,body FROM indexed_events",
            [],
        )?;
        drop(sql);
        if hard_invalidation {
            let runtime = context
                .manager
                .get_runtime(ACCOUNT)
                .expect("registered runtime");
            let sync = SyncService::new(
                session.clone(),
                ACCOUNT.to_owned(),
                context.manager.events.clone(),
                context.manager.search.clone(),
                SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
            )
            .await?;
            let runtime_id = sync.runtime_id();
            context
                .manager
                .register_sync_service(ACCOUNT, &runtime, sync)?;
            let outcome = context
                .manager
                .teardown_invalidated_session(SessionInvalidation {
                    client_id: ACCOUNT.to_owned(),
                    soft_logout: false,
                    runtime_id,
                })
                .await?;
            assert!(matches!(outcome, SessionInvalidationDecision::Applied(_)));
        } else {
            server.mock_logout().ok().expect(1).mount().await;
            let outcome = context.manager.logout(ACCOUNT).await?;
            assert_eq!(outcome.local_credentials, LogoutLocalCleanup::Complete);
            assert_eq!(outcome.local_store, LogoutLocalCleanup::Incomplete);
        }
        let sql = rusqlite::Connection::open(search)?;
        let rows = |id| {
            sql.query_row(
                "SELECT count(*) FROM indexed_events WHERE client_id = ?1",
                [id],
                |r| r.get::<_, u32>(0),
            )
        };
        assert_eq!(rows(ACCOUNT)?, 0);
        assert_eq!(rows("other")?, 1);
        assert!(
            sql.execute(insert, [ACCOUNT, "uniqueretiredsearchword"])
                .is_err(),
            "queued search writer must stay fenced"
        );
        let has_term = |term| {
            sql.query_row(
                "SELECT count(*) FROM indexed_events_fts WHERE indexed_events_fts MATCH ?1",
                [term],
                |r| r.get::<_, u32>(0),
            )
        };
        assert_eq!(has_term("uniqueretiredsearchword")?, 0);
        assert_eq!(has_term("othersearchword")?, 1);
        let bytes = std::fs::read(search)?;
        assert!(
            !bytes
                .windows(b"uniqueretiredsearchword".len())
                .any(|bytes| bytes == b"uniqueretiredsearchword")
        );
        drop(sql);
        drop(session);
        assert!(context.manager.get_client(ACCOUNT).is_none());
        assert!(context.manager.read_sessions().is_empty());
        let restarted = Arc::new(ClientManager::new(
            context.data_dir().to_owned(),
            context.manager.events.clone(),
            context.manager.search.clone(),
        )?);
        assert!(restarted.restore_sessions().await.is_empty());
        assert!(restarted.prepare_explicit_login(ACCOUNT).is_err());
        std::fs::remove_file(&store)?;
        std::fs::create_dir(&store)?;
        std::fs::write(store.join("retired-keys"), "synthetic")?;
        restarted.retry_pending_cleanup()?;
        assert!(!store.exists());
        restarted.prepare_explicit_login(ACCOUNT)?;
        assert!(legacy.join("keep").is_file());
    }
    Ok(())
}

#[test]
fn retirement_receipts_are_bound_to_the_native_generation() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let mut manager = ClientManager::new(
        context.data_dir().to_owned(),
        context.manager.events.clone(),
        context.manager.search.clone(),
    )?;
    manager.require_desktop_receipt = true;
    manager.record_retirement(ACCOUNT, None, uuid::Uuid::new_v4());
    let record = manager.revocations.read()[ACCOUNT].clone();
    use sha2::{Digest, Sha256};
    let hash = format!("{:x}", Sha256::digest(ACCOUNT.as_bytes()));
    let receipt = |id| {
        context
            .data_dir()
            .join(format!(".desktop-clean-{hash}-{id}"))
    };
    std::fs::write(receipt(uuid::Uuid::new_v4()), [])?;
    assert!(manager.prepare_explicit_login(ACCOUNT).is_err());
    assert!(manager.is_explicitly_logged_out(ACCOUNT));
    std::fs::write(receipt(record.generation), [])?;
    manager.prepare_explicit_login(ACCOUNT)?;
    assert!(!manager.is_explicitly_logged_out(ACCOUNT));
    assert_eq!(
        std::fs::read_to_string(context.data_dir().join(format!(".last-retirement-{hash}")))?,
        record.generation.to_string(),
    );
    Ok(())
}

#[test]
fn another_profile_recovers_an_offline_desktop_retirement_before_account_adoption()
-> anyhow::Result<()> {
    use sha2::{Digest, Sha256};
    let context = AuthenticationTestContext::new()?;
    let make_manager = || {
        ClientManager::new(
            context.data_dir().to_owned(),
            context.manager.events.clone(),
            context.manager.search.clone(),
        )
    };
    let source_profile = context.data_dir().join("first-profile/account-storage");
    let mut first = make_manager()?;
    first.desktop_retirement_directory = Some(source_profile.clone());
    let generation = uuid::Uuid::new_v4();
    first.publish_runtime_generation(ACCOUNT, generation)?;
    let hash = format!("{:x}", Sha256::digest(ACCOUNT.as_bytes()));
    std::fs::create_dir_all(&source_profile)?;
    let fallback = source_profile.join(format!(".pending-hard-{hash}"));
    std::fs::write(
        &fallback,
        serde_json::to_vec(&crate::client::Retirement {
            owner: ACCOUNT.to_owned(),
            generation,
            store_id: None,
        })?,
    )?;
    drop(first);
    let mut second = make_manager()?;
    second.require_desktop_receipt = true;
    assert!(!second.retirement_path(ACCOUNT).exists());
    assert!(!second.logout_marker_path(ACCOUNT).exists());
    assert!(second.is_explicitly_logged_out(ACCOUNT));
    assert!(!second.is_explicitly_logged_out("other"));
    second.retry_pending_cleanup()?;
    assert!(second.retirement_path(ACCOUNT).is_file());
    assert!(second.prepare_explicit_login(ACCOUNT).is_err());
    std::fs::write(
        context
            .data_dir()
            .join(format!(".desktop-clean-{hash}-{generation}")),
        [],
    )?;
    second.prepare_explicit_login(ACCOUNT)?;
    assert!(fallback.is_file());
    assert!(!second.is_explicitly_logged_out(ACCOUNT));
    Ok(())
}

#[test]
fn historical_markers_recover_owners_from_the_search_index_and_preserve_other_accounts()
-> anyhow::Result<()> {
    for kind in ["empty", "legacy", "managed"] {
        let context = AuthenticationTestContext::new()?;
        let manager = &context.manager;
        let sql = rusqlite::Connection::open(manager.search.path())?;
        for owner in [ACCOUNT, "other"] {
            sql.execute(
                "INSERT INTO search_meta VALUES (?1,'fixture')",
                [format!("client:{owner}:current_room_id")],
            )?;
        }
        let store = if kind == "managed" {
            let id: SessionStoreId = uuid::Uuid::new_v4().into();
            std::fs::write(
                manager.logout_marker_path(ACCOUNT),
                serde_json::to_vec(&serde_json::json!({"type":"managed","store_id":id}))?,
            )?;
            Some(session_store_path(context.data_dir(), ACCOUNT, Some(&id))?)
        } else {
            let marker: &[u8] = if kind == "legacy" {
                br#"{"type":"legacy"}"#
            } else {
                b""
            };
            std::fs::write(manager.logout_marker_path(ACCOUNT), marker)?;
            None
        };
        if let Some(store) = &store {
            std::fs::create_dir_all(store)?;
            std::fs::write(store.join("secret"), "key")?;
        }
        manager.retry_pending_cleanup()?;
        let count = |owner| {
            sql.query_row(
                "SELECT COUNT(*) FROM search_meta WHERE key=?1",
                [format!("client:{owner}:current_room_id")],
                |r| r.get::<_, usize>(0),
            )
        };
        assert_eq!(count(ACCOUNT)?, 0);
        assert_eq!(count("other")?, 1);
        if let Some(store) = store {
            assert!(!store.exists());
        }
    }
    Ok(())
}
