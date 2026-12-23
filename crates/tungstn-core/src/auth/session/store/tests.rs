use std::{path::PathBuf, sync::Arc};

use matrix_sdk::{
    authentication::SessionTokens,
    test_utils::{client::oauth::mock_session, mocks::MatrixMockServer},
};
use serde_json::json;
use tungstn_ipc_types::LogoutLocalCleanup;
use uuid::Uuid;

use super::{
    REMOVE_STORE_BACKOFF_MS, SessionStoreId, WINDOWS_ERROR_ACCESS_DENIED,
    WINDOWS_ERROR_DELETE_PENDING, WINDOWS_ERROR_DIR_NOT_EMPTY, WINDOWS_ERROR_LOCK_VIOLATION,
    WINDOWS_ERROR_SHARING_VIOLATION, is_transient_windows_store_removal_error, remove_store_dir,
    remove_store_dir_async, remove_store_dir_async_with, remove_store_dir_with, session_store_path,
};
mod sqlite_tests;
use crate::{
    auth::{
        client_factory::{
            AuthenticationClientBuildRequest, AuthenticationClientFactory,
            SdkAuthenticationClientFactory,
        },
        session::StoredSession,
        test_support::AuthenticationTestContext,
    },
    client::{ClientManager, ClientSession},
};

const CLIENT_ID: &str = "alice@example.org";

fn restart(context: &AuthenticationTestContext) -> anyhow::Result<Arc<ClientManager>> {
    Ok(Arc::new(ClientManager::new(
        context.data_dir().to_owned(),
        context.manager.events.clone(),
        context.manager.search.clone(),
    )?))
}

async fn candidate(
    context: &AuthenticationTestContext,
    server: &MatrixMockServer,
) -> anyhow::Result<(Arc<ClientSession>, PathBuf)> {
    server.mock_versions().ok().mount().await;
    let id: SessionStoreId = Uuid::new_v4().into();
    let path = session_store_path(context.data_dir(), CLIENT_ID, Some(&id))?;
    let client = SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::sqlite(
            url::Url::parse(&crate::auth::test_support::accepted_local_url(server))?,
            path.clone(),
        ))
        .await?;
    let session = context
        .manager
        .prepare_client_session_in_store(CLIENT_ID, client, Some(id))?;
    session
        .client
        .restore_session(mock_session(SessionTokens {
            access_token: "synthetic-access".into(),
            refresh_token: Some("synthetic-refresh".into()),
        }))
        .await?;
    Ok((session, path))
}

#[test]
fn persisted_locators_reject_paths_and_legacy_names_cannot_escape_the_root() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    for id in [
        "../other",
        "/tmp/other",
        "a/b",
        "a\\b",
        "",
        ".",
        "..",
        "C:\\store",
    ] {
        assert!(serde_json::from_value::<SessionStoreId>(json!(id)).is_err());
        assert!(session_store_path(context.data_dir(), id, None).is_err());
    }
    let id: SessionStoreId = Uuid::new_v4().into();
    let persisted = serde_json::to_string(&id)?;
    let decoded: SessionStoreId = serde_json::from_str(&persisted)?;
    assert_eq!(
        session_store_path(context.data_dir(), CLIENT_ID, Some(&decoded))?,
        context
            .data_dir()
            .join(".session-stores")
            .join(String::from(id))
    );
    assert_eq!(
        session_store_path(context.data_dir(), CLIENT_ID, None)?,
        context.data_dir().join(CLIENT_ID)
    );
    Ok(())
}

#[tokio::test]
async fn adoption_retains_the_exact_client_and_refresh_keeps_its_store() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let server = MatrixMockServer::new().await;
    let (session, store) = candidate(&context, &server).await?;
    assert!(context.manager.commit_client_session(session.clone())?);
    let live = context
        .manager
        .get_client(CLIENT_ID)
        .expect("adopted candidate");
    assert!(Arc::ptr_eq(&session, &live));
    assert!(!context.data_dir().join(CLIENT_ID).exists());
    crate::auth::test_support::mount_refresh_metadata(&server).await;
    server
        .oauth()
        .mock_token()
        .ok_with_tokens("rotated-access", "rotated-refresh")
        .expect(1)
        .mount()
        .await;
    session.client.oauth().refresh_access_token().await?;
    let stored = context
        .manager
        .stored_session(CLIENT_ID)
        .expect("refreshed checkpoint");
    assert_eq!(stored.store_id, session.store_id);
    assert_eq!(stored.access_token, "rotated-access");
    assert_eq!(stored.refresh_token.as_deref(), Some("rotated-refresh"));
    assert!(store.join("matrix-sdk-crypto.sqlite3").is_file());
    Ok(())
}

#[tokio::test]
async fn duplicate_and_failed_checkpoint_do_not_replace_the_store_authority() -> anyhow::Result<()>
{
    let context = AuthenticationTestContext::new()?;
    let server = MatrixMockServer::new().await;
    let (first, first_path) = candidate(&context, &server).await?;
    assert!(context.manager.commit_client_session(first.clone())?);
    let saved = std::fs::read(&context.manager.sessions_path)?;
    let (duplicate, duplicate_path) = candidate(&context, &server).await?;
    assert!(!context.manager.commit_client_session(duplicate.clone())?);
    assert!(Arc::ptr_eq(
        &first,
        &context
            .manager
            .get_client(CLIENT_ID)
            .expect("original client")
    ));
    assert!(
        saved == std::fs::read(&context.manager.sessions_path)?,
        "duplicate leaves the checkpoint intact"
    );
    assert!(first_path.is_dir() && duplicate_path.is_dir());
    context.manager.runtimes.write().remove(CLIENT_ID);
    context
        .manager
        .fail_session_writes
        .store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(context.manager.commit_client_session(duplicate).is_err());
    assert!(context.manager.get_client(CLIENT_ID).is_none());
    let stored = context
        .manager
        .stored_session(CLIENT_ID)
        .expect("old checkpoint remains barred");
    assert!(stored.invalidated);
    assert_eq!(stored.store_id, first.store_id);
    assert!(
        saved == std::fs::read(&context.manager.sessions_path)?,
        "failed checkpoint cannot retarget the store"
    );
    Ok(())
}

#[tokio::test]
async fn cleanup_locator_survives_removed_credentials_and_a_new_manager() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let server = MatrixMockServer::new().await;
    let (session, store) = candidate(&context, &server).await?;
    assert!(context.manager.commit_client_session(session.clone())?);
    // Simulate a sharing violation deterministically, without platform-specific
    // permission assumptions: remove_dir_all must reject this ordinary file.
    context.manager.runtimes.write().remove(CLIENT_ID);
    let store_id = session.store_id.clone();
    session.client.pause().await?;
    drop(session);
    remove_store_dir(&store)?;
    std::fs::write(&store, "blocked directory cleanup")?;
    let other_store = context.data_dir().join("bob@example.org");
    std::fs::create_dir(&other_store)?;
    std::fs::write(other_store.join("keep"), "other account")?;
    context
        .manager
        .mark_explicitly_logged_out(CLIENT_ID, store_id.as_ref())?;
    assert_eq!(
        context.manager.remove_session_persistence(CLIENT_ID),
        (LogoutLocalCleanup::Complete, LogoutLocalCleanup::Incomplete)
    );
    assert!(context.manager.read_sessions().is_empty());
    let restarted = restart(&context)?;
    assert!(restarted.restore_sessions().await.is_empty());
    assert!(restarted.prepare_explicit_login(CLIENT_ID).is_err());
    std::fs::remove_file(&store)?;
    std::fs::create_dir(&store)?;
    std::fs::write(store.join("remaining-keys"), "synthetic")?;
    restarted.prepare_explicit_login(CLIENT_ID)?;
    assert!(!store.exists());
    assert!(other_store.join("keep").is_file());
    assert!(!restarted.logout_marker_path(CLIENT_ID).exists());
    Ok(())
}

#[tokio::test]
async fn malformed_cleanup_marker_cannot_delete_credentials_or_guess_a_store() -> anyhow::Result<()>
{
    let context = AuthenticationTestContext::new()?;
    let server = MatrixMockServer::new().await;
    let (session, store) = candidate(&context, &server).await?;
    assert!(context.manager.commit_client_session(session)?);
    let credentials = std::fs::read(&context.manager.sessions_path)?;
    for marker in [
        "{",
        r#"{"store_id":"../other"}"#,
        r#"{"future_store":"unknown"}"#,
    ] {
        std::fs::write(context.manager.logout_marker_path(CLIENT_ID), marker)?;
        assert_eq!(
            context.manager.remove_session_persistence(CLIENT_ID),
            (
                LogoutLocalCleanup::Incomplete,
                LogoutLocalCleanup::Incomplete
            )
        );
        assert!(store.is_dir());
        assert!(
            credentials == std::fs::read(&context.manager.sessions_path)?,
            "credentials remain available to recover cleanup"
        );
    }
    Ok(())
}

#[test]
fn legacy_empty_logout_marker_still_cleans_the_account_directory() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let path = context.data_dir().join(CLIENT_ID);
    std::fs::create_dir(&path)?;
    std::fs::write(path.join("legacy-store"), "fixture")?;
    std::fs::write(context.manager.logout_marker_path(CLIENT_ID), "")?;
    context.manager.prepare_explicit_login(CLIENT_ID)?;
    assert!(!path.exists());
    Ok(())
}

#[test]
fn malformed_persisted_store_id_never_falls_back_to_the_account_directory() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let value = json!({
        "client_id": CLIENT_ID, "homeserver_url": "https://example.org",
        "user_id": "@alice:example.org", "device_id": "DEVICE",
        "access_token": "synthetic", "refresh_token": null, "store_id": "../../other",
    });
    assert!(serde_json::from_value::<StoredSession>(value.clone()).is_err());
    std::fs::write(
        &context.manager.sessions_path,
        serde_json::to_vec(&vec![value])?,
    )?;
    assert!(context.manager.stored_store_id(CLIENT_ID).is_err());
    assert_eq!(
        context.manager.remove_session_persistence(CLIENT_ID),
        (
            LogoutLocalCleanup::Incomplete,
            LogoutLocalCleanup::Incomplete
        )
    );
    Ok(())
}

#[test]
fn remove_store_dir_with_treats_not_found_as_success_without_sleeping() -> anyhow::Result<()> {
    let mut attempts = 0;
    let mut metadata_checks = 0;
    let mut sleeps = Vec::new();

    remove_store_dir_with(
        || {
            attempts += 1;
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        },
        || {
            metadata_checks += 1;
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        },
        |delay| sleeps.push(delay),
        is_transient_windows_store_removal_error,
    )?;

    assert_eq!(attempts, 1);
    assert_eq!(metadata_checks, 1);
    assert!(sleeps.is_empty());
    Ok(())
}

#[test]
fn remove_store_dir_with_retries_transient_windows_errors_until_success() -> anyhow::Result<()> {
    let transient_codes = [
        WINDOWS_ERROR_SHARING_VIOLATION,
        WINDOWS_ERROR_LOCK_VIOLATION,
        WINDOWS_ERROR_ACCESS_DENIED,
        WINDOWS_ERROR_DIR_NOT_EMPTY,
        WINDOWS_ERROR_DELETE_PENDING,
    ];
    let mut outcomes = transient_codes
        .into_iter()
        .map(|code| Err(std::io::Error::from_raw_os_error(code)))
        .chain(std::iter::once(Ok(())));
    let mut attempts = 0;
    let mut metadata_checks = 0;
    let mut sleeps = Vec::new();

    remove_store_dir_with(
        || {
            attempts += 1;
            outcomes.next().expect("scripted removal outcome")
        },
        || {
            metadata_checks += 1;
            Ok(())
        },
        |delay| sleeps.push(delay),
        is_transient_windows_store_removal_error,
    )?;

    assert_eq!(attempts, transient_codes.len() + 1);
    assert_eq!(metadata_checks, 0);
    let expected_sleeps: Vec<_> = REMOVE_STORE_BACKOFF_MS[..transient_codes.len()]
        .iter()
        .copied()
        .map(std::time::Duration::from_millis)
        .collect();
    assert_eq!(sleeps, expected_sleeps);
    Ok(())
}

#[test]
fn remove_store_dir_with_succeeds_when_retry_observes_not_found() -> anyhow::Result<()> {
    let mut outcomes = [
        Err(std::io::Error::from_raw_os_error(
            WINDOWS_ERROR_SHARING_VIOLATION,
        )),
        Err(std::io::Error::from_raw_os_error(
            WINDOWS_ERROR_DIR_NOT_EMPTY,
        )),
        Err(std::io::Error::from(std::io::ErrorKind::NotFound)),
    ]
    .into_iter();
    let mut attempts = 0;
    let mut metadata_checks = 0;
    let mut sleeps = Vec::new();

    remove_store_dir_with(
        || {
            attempts += 1;
            outcomes.next().expect("scripted removal outcome")
        },
        || {
            metadata_checks += 1;
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        },
        |delay| sleeps.push(delay),
        is_transient_windows_store_removal_error,
    )?;

    assert_eq!(attempts, 3);
    assert_eq!(metadata_checks, 1);
    assert_eq!(
        sleeps,
        vec![
            std::time::Duration::from_millis(REMOVE_STORE_BACKOFF_MS[0]),
            std::time::Duration::from_millis(REMOVE_STORE_BACKOFF_MS[1]),
        ]
    );
    Ok(())
}

#[test]
fn remove_store_dir_with_retries_mid_traversal_not_found_until_absent() -> anyhow::Result<()> {
    let mut metadata_outcomes = [
        Ok(()),
        Err(std::io::Error::from_raw_os_error(
            WINDOWS_ERROR_DELETE_PENDING,
        )),
        Err(std::io::Error::from(std::io::ErrorKind::NotFound)),
    ]
    .into_iter();
    let mut attempts = 0;
    let mut sleeps = Vec::new();

    remove_store_dir_with(
        || {
            attempts += 1;
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        },
        || metadata_outcomes.next().expect("scripted metadata outcome"),
        |delay| sleeps.push(delay),
        is_transient_windows_store_removal_error,
    )?;

    assert_eq!(attempts, 3);
    assert_eq!(
        sleeps,
        vec![
            std::time::Duration::from_millis(REMOVE_STORE_BACKOFF_MS[0]),
            std::time::Duration::from_millis(REMOVE_STORE_BACKOFF_MS[1]),
        ]
    );
    Ok(())
}

#[test]
fn remove_store_dir_with_fails_closed_if_directory_remains_after_not_found() {
    let mut attempts = 0;
    let mut sleeps = Vec::new();
    let total_attempts = REMOVE_STORE_BACKOFF_MS.len() + 1;

    let error = remove_store_dir_with(
        || {
            attempts += 1;
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        },
        || Ok(()),
        |delay| sleeps.push(delay),
        |_| false,
    )
    .expect_err("directory remaining after NotFound must fail closed");

    assert_eq!(attempts, total_attempts);
    assert_eq!(error.kind(), std::io::ErrorKind::Other);
    assert!(
        error
            .to_string()
            .contains("store directory still exists after removal reported NotFound")
    );
    let expected_sleeps: Vec<_> = REMOVE_STORE_BACKOFF_MS
        .iter()
        .copied()
        .map(std::time::Duration::from_millis)
        .collect();
    assert_eq!(sleeps, expected_sleeps);
}

#[test]
fn remove_store_dir_with_fails_closed_on_non_transient_metadata_error_after_not_found() {
    const WINDOWS_ERROR_DIRECTORY: i32 = 267;

    for (label, make_error) in [
        (
            "NotADirectory",
            Box::new(|| std::io::Error::from(std::io::ErrorKind::NotADirectory))
                as Box<dyn Fn() -> std::io::Error>,
        ),
        (
            "ERROR_DIRECTORY",
            Box::new(|| std::io::Error::from_raw_os_error(WINDOWS_ERROR_DIRECTORY)),
        ),
    ] {
        let mut attempts = 0;
        let mut metadata_checks = 0;
        let mut sleeps = Vec::new();

        let error = remove_store_dir_with(
            || {
                attempts += 1;
                Err(std::io::Error::from(std::io::ErrorKind::NotFound))
            },
            || {
                metadata_checks += 1;
                Err(make_error())
            },
            |delay| sleeps.push(delay),
            is_transient_windows_store_removal_error,
        )
        .expect_err(label);

        assert_eq!(attempts, 1, "{label} must fail closed without retrying");
        assert_eq!(metadata_checks, 1);
        assert!(sleeps.is_empty(), "{label} must not sleep before failing");
        if label == "ERROR_DIRECTORY" {
            assert_eq!(error.raw_os_error(), Some(WINDOWS_ERROR_DIRECTORY));
        } else {
            assert_eq!(error.kind(), std::io::ErrorKind::NotADirectory);
        }
    }
}

#[test]
fn remove_store_dir_with_fails_immediately_on_non_transient_errors() {
    const WINDOWS_ERROR_DIRECTORY: i32 = 267;

    for (label, make_error) in [
        (
            "NotADirectory",
            Box::new(|| std::io::Error::from(std::io::ErrorKind::NotADirectory))
                as Box<dyn Fn() -> std::io::Error>,
        ),
        (
            "ERROR_DIRECTORY",
            Box::new(|| std::io::Error::from_raw_os_error(WINDOWS_ERROR_DIRECTORY)),
        ),
    ] {
        let mut attempts = 0;
        let mut metadata_checks = 0;
        let mut sleeps = Vec::new();
        let error = remove_store_dir_with(
            || {
                attempts += 1;
                Err(make_error())
            },
            || {
                metadata_checks += 1;
                Ok(())
            },
            |delay| sleeps.push(delay),
            is_transient_windows_store_removal_error,
        )
        .expect_err(label);

        assert_eq!(attempts, 1, "{label} must fail fast without retrying");
        assert_eq!(metadata_checks, 0);
        assert!(sleeps.is_empty(), "{label} must not sleep before failing");
        if label == "ERROR_DIRECTORY" {
            assert_eq!(error.raw_os_error(), Some(WINDOWS_ERROR_DIRECTORY));
        } else {
            assert_eq!(error.kind(), std::io::ErrorKind::NotADirectory);
        }
    }
}

#[test]
fn remove_store_dir_with_returns_final_error_when_retries_exhausted() {
    let mut attempts = 0;
    let mut sleeps = Vec::new();
    let total_attempts = REMOVE_STORE_BACKOFF_MS.len() + 1;

    let error = remove_store_dir_with(
        || {
            attempts += 1;
            let code = if attempts == total_attempts {
                WINDOWS_ERROR_DELETE_PENDING
            } else {
                WINDOWS_ERROR_SHARING_VIOLATION
            };
            Err(std::io::Error::from_raw_os_error(code))
        },
        || Ok(()),
        |delay| sleeps.push(delay),
        is_transient_windows_store_removal_error,
    )
    .expect_err("exhausted transient retries must return final error");

    assert_eq!(attempts, total_attempts);
    assert_eq!(error.raw_os_error(), Some(WINDOWS_ERROR_DELETE_PENDING));
    let expected_sleeps: Vec<_> = REMOVE_STORE_BACKOFF_MS
        .iter()
        .copied()
        .map(std::time::Duration::from_millis)
        .collect();
    assert_eq!(sleeps, expected_sleeps);
}

#[cfg(windows)]
#[test]
fn remove_store_dir_retries_until_background_windows_file_handle_closes() -> anyhow::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;

    // Match SQLite's winOpen share mode (FILE_SHARE_READ | FILE_SHARE_WRITE,
    // without FILE_SHARE_DELETE) so remove_dir_all observes ERROR_SHARING_VIOLATION
    // until the background handle closes.
    const FILE_SHARE_READ_WRITE: u32 = 0x1 | 0x2;

    let temp = tempfile::tempdir()?;
    let store = temp.path().join("closing-store");
    std::fs::create_dir(&store)?;
    let db_file = store.join("matrix-sdk-crypto.sqlite3");
    std::fs::write(&db_file, b"sqlite-fixture")?;

    let open_handle = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(FILE_SHARE_READ_WRITE)
        .open(&db_file)?;
    let releaser = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(40));
        drop(open_handle);
    });

    remove_store_dir(&store)?;
    releaser.join().expect("handle releaser thread");
    assert!(!store.exists());
    Ok(())
}

#[tokio::test]
async fn remove_store_dir_async_with_treats_not_found_as_success_without_sleeping()
-> anyhow::Result<()> {
    let mut attempts = 0;
    let mut metadata_checks = 0;
    let mut sleeps = Vec::new();

    remove_store_dir_async_with(
        || {
            attempts += 1;
            std::future::ready(Err(std::io::Error::from(std::io::ErrorKind::NotFound)))
        },
        || {
            metadata_checks += 1;
            std::future::ready(Err(std::io::Error::from(std::io::ErrorKind::NotFound)))
        },
        |delay| {
            sleeps.push(delay);
            std::future::ready(())
        },
        is_transient_windows_store_removal_error,
    )
    .await?;

    assert_eq!(attempts, 1);
    assert_eq!(metadata_checks, 1);
    assert!(sleeps.is_empty());
    Ok(())
}

#[tokio::test]
async fn remove_store_dir_async_with_retries_transient_windows_errors_until_success()
-> anyhow::Result<()> {
    let transient_codes = [
        WINDOWS_ERROR_SHARING_VIOLATION,
        WINDOWS_ERROR_LOCK_VIOLATION,
        WINDOWS_ERROR_ACCESS_DENIED,
        WINDOWS_ERROR_DIR_NOT_EMPTY,
        WINDOWS_ERROR_DELETE_PENDING,
    ];
    let mut outcomes = transient_codes
        .into_iter()
        .map(|code| Err(std::io::Error::from_raw_os_error(code)))
        .chain(std::iter::once(Ok(())));
    let mut attempts = 0;
    let mut metadata_checks = 0;
    let mut sleeps = Vec::new();

    remove_store_dir_async_with(
        || {
            attempts += 1;
            std::future::ready(outcomes.next().expect("scripted removal outcome"))
        },
        || {
            metadata_checks += 1;
            std::future::ready(Ok(()))
        },
        |delay| {
            sleeps.push(delay);
            std::future::ready(())
        },
        is_transient_windows_store_removal_error,
    )
    .await?;

    assert_eq!(attempts, transient_codes.len() + 1);
    assert_eq!(metadata_checks, 0);
    let expected_sleeps: Vec<_> = REMOVE_STORE_BACKOFF_MS[..transient_codes.len()]
        .iter()
        .copied()
        .map(std::time::Duration::from_millis)
        .collect();
    assert_eq!(sleeps, expected_sleeps);
    Ok(())
}

#[tokio::test]
async fn remove_store_dir_async_with_succeeds_when_retry_observes_not_found() -> anyhow::Result<()>
{
    let mut outcomes = [
        Err(std::io::Error::from_raw_os_error(
            WINDOWS_ERROR_SHARING_VIOLATION,
        )),
        Err(std::io::Error::from_raw_os_error(
            WINDOWS_ERROR_DIR_NOT_EMPTY,
        )),
        Err(std::io::Error::from(std::io::ErrorKind::NotFound)),
    ]
    .into_iter();
    let mut attempts = 0;
    let mut metadata_checks = 0;
    let mut sleeps = Vec::new();

    remove_store_dir_async_with(
        || {
            attempts += 1;
            std::future::ready(outcomes.next().expect("scripted removal outcome"))
        },
        || {
            metadata_checks += 1;
            std::future::ready(Err(std::io::Error::from(std::io::ErrorKind::NotFound)))
        },
        |delay| {
            sleeps.push(delay);
            std::future::ready(())
        },
        is_transient_windows_store_removal_error,
    )
    .await?;

    assert_eq!(attempts, 3);
    assert_eq!(metadata_checks, 1);
    assert_eq!(
        sleeps,
        vec![
            std::time::Duration::from_millis(REMOVE_STORE_BACKOFF_MS[0]),
            std::time::Duration::from_millis(REMOVE_STORE_BACKOFF_MS[1]),
        ]
    );
    Ok(())
}

#[tokio::test]
async fn remove_store_dir_async_with_retries_mid_traversal_not_found_until_absent()
-> anyhow::Result<()> {
    let mut metadata_outcomes = [
        Ok(()),
        Err(std::io::Error::from_raw_os_error(
            WINDOWS_ERROR_DELETE_PENDING,
        )),
        Err(std::io::Error::from(std::io::ErrorKind::NotFound)),
    ]
    .into_iter();
    let mut attempts = 0;
    let mut sleeps = Vec::new();

    remove_store_dir_async_with(
        || {
            attempts += 1;
            std::future::ready(Err(std::io::Error::from(std::io::ErrorKind::NotFound)))
        },
        || std::future::ready(metadata_outcomes.next().expect("scripted metadata outcome")),
        |delay| {
            sleeps.push(delay);
            std::future::ready(())
        },
        is_transient_windows_store_removal_error,
    )
    .await?;

    assert_eq!(attempts, 3);
    assert_eq!(
        sleeps,
        vec![
            std::time::Duration::from_millis(REMOVE_STORE_BACKOFF_MS[0]),
            std::time::Duration::from_millis(REMOVE_STORE_BACKOFF_MS[1]),
        ]
    );
    Ok(())
}

#[tokio::test]
async fn remove_store_dir_async_with_fails_closed_if_directory_remains_after_not_found() {
    let mut attempts = 0;
    let mut sleeps = Vec::new();
    let total_attempts = REMOVE_STORE_BACKOFF_MS.len() + 1;

    let error = remove_store_dir_async_with(
        || {
            attempts += 1;
            std::future::ready(Err(std::io::Error::from(std::io::ErrorKind::NotFound)))
        },
        || std::future::ready(Ok(())),
        |delay| {
            sleeps.push(delay);
            std::future::ready(())
        },
        |_| false,
    )
    .await
    .expect_err("directory remaining after NotFound must fail closed");

    assert_eq!(attempts, total_attempts);
    assert_eq!(error.kind(), std::io::ErrorKind::Other);
    assert!(
        error
            .to_string()
            .contains("store directory still exists after removal reported NotFound")
    );
    let expected_sleeps: Vec<_> = REMOVE_STORE_BACKOFF_MS
        .iter()
        .copied()
        .map(std::time::Duration::from_millis)
        .collect();
    assert_eq!(sleeps, expected_sleeps);
}

#[tokio::test]
async fn remove_store_dir_async_with_fails_closed_on_non_transient_metadata_error_after_not_found()
{
    const WINDOWS_ERROR_DIRECTORY: i32 = 267;

    for (label, make_error) in [
        (
            "NotADirectory",
            Box::new(|| std::io::Error::from(std::io::ErrorKind::NotADirectory))
                as Box<dyn Fn() -> std::io::Error>,
        ),
        (
            "ERROR_DIRECTORY",
            Box::new(|| std::io::Error::from_raw_os_error(WINDOWS_ERROR_DIRECTORY)),
        ),
    ] {
        let mut attempts = 0;
        let mut metadata_checks = 0;
        let mut sleeps = Vec::new();

        let error = remove_store_dir_async_with(
            || {
                attempts += 1;
                std::future::ready(Err(std::io::Error::from(std::io::ErrorKind::NotFound)))
            },
            || {
                metadata_checks += 1;
                std::future::ready(Err(make_error()))
            },
            |delay| {
                sleeps.push(delay);
                std::future::ready(())
            },
            is_transient_windows_store_removal_error,
        )
        .await
        .expect_err(label);

        assert_eq!(attempts, 1, "{label} must fail closed without retrying");
        assert_eq!(metadata_checks, 1);
        assert!(sleeps.is_empty(), "{label} must not sleep before failing");
        if label == "ERROR_DIRECTORY" {
            assert_eq!(error.raw_os_error(), Some(WINDOWS_ERROR_DIRECTORY));
        } else {
            assert_eq!(error.kind(), std::io::ErrorKind::NotADirectory);
        }
    }
}

#[tokio::test]
async fn remove_store_dir_async_with_fails_immediately_on_non_transient_errors() {
    const WINDOWS_ERROR_DIRECTORY: i32 = 267;

    for (label, make_error) in [
        (
            "NotADirectory",
            Box::new(|| std::io::Error::from(std::io::ErrorKind::NotADirectory))
                as Box<dyn Fn() -> std::io::Error>,
        ),
        (
            "ERROR_DIRECTORY",
            Box::new(|| std::io::Error::from_raw_os_error(WINDOWS_ERROR_DIRECTORY)),
        ),
    ] {
        let mut attempts = 0;
        let mut metadata_checks = 0;
        let mut sleeps = Vec::new();
        let error = remove_store_dir_async_with(
            || {
                attempts += 1;
                std::future::ready(Err(make_error()))
            },
            || {
                metadata_checks += 1;
                std::future::ready(Ok(()))
            },
            |delay| {
                sleeps.push(delay);
                std::future::ready(())
            },
            is_transient_windows_store_removal_error,
        )
        .await
        .expect_err(label);

        assert_eq!(attempts, 1, "{label} must fail fast without retrying");
        assert_eq!(metadata_checks, 0);
        assert!(sleeps.is_empty(), "{label} must not sleep before failing");
        if label == "ERROR_DIRECTORY" {
            assert_eq!(error.raw_os_error(), Some(WINDOWS_ERROR_DIRECTORY));
        } else {
            assert_eq!(error.kind(), std::io::ErrorKind::NotADirectory);
        }
    }
}

#[tokio::test]
async fn remove_store_dir_async_with_returns_final_error_when_retries_exhausted() {
    let mut attempts = 0;
    let mut sleeps = Vec::new();
    let total_attempts = REMOVE_STORE_BACKOFF_MS.len() + 1;

    let error = remove_store_dir_async_with(
        || {
            attempts += 1;
            let code = if attempts == total_attempts {
                WINDOWS_ERROR_DELETE_PENDING
            } else {
                WINDOWS_ERROR_SHARING_VIOLATION
            };
            std::future::ready(Err(std::io::Error::from_raw_os_error(code)))
        },
        || std::future::ready(Ok(())),
        |delay| {
            sleeps.push(delay);
            std::future::ready(())
        },
        is_transient_windows_store_removal_error,
    )
    .await
    .expect_err("exhausted transient retries must return final error");

    assert_eq!(attempts, total_attempts);
    assert_eq!(error.raw_os_error(), Some(WINDOWS_ERROR_DELETE_PENDING));
    let expected_sleeps: Vec<_> = REMOVE_STORE_BACKOFF_MS
        .iter()
        .copied()
        .map(std::time::Duration::from_millis)
        .collect();
    assert_eq!(sleeps, expected_sleeps);
}

#[tokio::test]
async fn remove_store_dir_async_removes_existing_and_absent_directories() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let store = temp.path().join("async-store");
    std::fs::create_dir(&store)?;
    std::fs::write(store.join("matrix-sdk-crypto.sqlite3"), b"sqlite-fixture")?;

    remove_store_dir_async(&store).await?;
    assert!(!store.exists());

    // Confirmed-absent directory succeeds immediately.
    remove_store_dir_async(&store).await?;
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn remove_store_dir_async_retries_until_background_windows_file_handle_closes()
-> anyhow::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_SHARE_READ_WRITE: u32 = 0x1 | 0x2;

    let temp = tempfile::tempdir()?;
    let store = temp.path().join("closing-store-async");
    std::fs::create_dir(&store)?;
    let db_file = store.join("matrix-sdk-crypto.sqlite3");
    std::fs::write(&db_file, b"sqlite-fixture")?;

    let open_handle = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(FILE_SHARE_READ_WRITE)
        .open(&db_file)?;
    let releaser = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        drop(open_handle);
    });

    remove_store_dir_async(&store).await?;
    releaser.await?;
    assert!(!store.exists());
    Ok(())
}

#[tokio::test]
async fn explicit_login_clearance_keeps_barrier_until_committed_and_rechecks_store()
-> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let path = context.data_dir().join(CLIENT_ID);
    std::fs::create_dir(&path)?;
    std::fs::write(path.join("legacy-store"), "fixture")?;
    context
        .manager
        .mark_explicitly_logged_out(CLIENT_ID, None)?;

    // Dropping phase-1 clearance (e.g. cancelled attempt) must leave the logout
    // barrier intact even though local store cleanup completed.
    let clearance = context
        .manager
        .prepare_explicit_login_cleanup_async(CLIENT_ID)
        .await?
        .expect("explicit logout barrier requires clearance");
    assert!(!path.exists());
    drop(clearance);
    assert!(context.manager.is_explicitly_logged_out(CLIENT_ID));
    assert!(context.manager.logout_marker_path(CLIENT_ID).is_file());

    // If the store path reappears before phase-2 commit, commit fails closed
    // without clearing the logout barrier.
    let clearance = context
        .manager
        .prepare_explicit_login_cleanup_async(CLIENT_ID)
        .await?
        .expect("barrier still requires clearance");
    std::fs::create_dir(&path)?;
    let err = context
        .manager
        .commit_explicit_login_clearance(CLIENT_ID, clearance)
        .expect_err("reappearing store must fail commit closed");
    assert_eq!(
        err.to_string(),
        "Previous logout cleanup must finish before signing in again"
    );
    assert!(context.manager.is_explicitly_logged_out(CLIENT_ID));
    assert!(context.manager.logout_marker_path(CLIENT_ID).is_file());

    // Completing both phases with the store absent removes the barrier.
    context
        .manager
        .prepare_explicit_login_async(CLIENT_ID)
        .await?;
    assert!(!path.exists());
    assert!(!context.manager.is_explicitly_logged_out(CLIENT_ID));
    assert!(!context.manager.logout_marker_path(CLIENT_ID).exists());
    Ok(())
}
