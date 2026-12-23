use std::{sync::atomic::Ordering, time::Duration};

use super::*;
use crate::auth::test_support::{AuthenticationTestContext, tls};

mod fixture;
#[path = "independent_tests.rs"]
mod independent_tests;
use fixture::{CLIENT_ID, Fixture, wait_for};
use tungstn_ipc_types::QrLoginContinuation;

mod continuation;

#[tokio::test]
async fn failed_sync_start_preserves_the_adopted_account_and_store() -> anyhow::Result<()> {
    let fixture = Fixture::with_sync_support(false).await?;
    fixture.tokens(Duration::ZERO).await;
    fixture.revoke(200, 0).await;
    let login = fixture.start()?;
    tokio::time::timeout(Duration::from_secs(30), fixture.grant(&login, false)).await??;
    let outcome = tokio::time::timeout(Duration::from_secs(20), login.outcome()).await?;
    assert!(
        matches!(outcome.result, Ok(LoginResult::Success { ref client_id }) if client_id == CLIENT_ID)
    );
    assert!(
        !outcome.sync_started,
        "failure is separate from successful adoption"
    );
    assert!(!outcome.local_cleanup_pending);
    assert_eq!(
        login.continuation().await,
        QrLoginContinuation::Current {
            client_id: CLIENT_ID.into(),
            newly_signed_in: true,
        }
    );
    let session = fixture
        .context
        .manager
        .get_client(CLIENT_ID)
        .expect("account retained");
    assert!(session.store_id.is_some());
    assert_eq!(
        session.store_id,
        fixture
            .context
            .manager
            .stored_session(CLIENT_ID)
            .expect("checkpoint retained")
            .store_id
    );
    let path = crate::auth::session_store_path(
        fixture.context.data_dir(),
        CLIENT_ID,
        session.store_id.as_ref(),
    )?;
    assert!(path.exists());
    assert!(
        fixture
            .context
            .manager
            .registered_sync_service(CLIENT_ID)
            .is_none()
    );
    login.cancel();
    assert!(matches!(
        login.outcome().await.result,
        Ok(LoginResult::Success { .. })
    ));
    fixture.context.manager.shutdown_qr_logins().await;
    session.client.pause().await?;
    Ok(())
}

#[tokio::test]
async fn sdk_peer_transfers_identity_to_exact_store_and_checkpoint() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::ZERO).await;
    fixture.revoke(200, 0).await;
    let login = fixture.start()?;
    tokio::time::timeout(Duration::from_secs(30), fixture.grant(&login, false)).await??;
    let outcome = tokio::time::timeout(Duration::from_secs(20), login.outcome()).await?;
    assert!(
        matches!(outcome.result, Ok(LoginResult::Success { ref client_id }) if client_id == CLIENT_ID),
        "{outcome:?}"
    );
    assert!(!outcome.local_cleanup_pending);
    assert!(outcome.sync_started);
    let session = fixture
        .context
        .manager
        .get_client(CLIENT_ID)
        .expect("adopted QR client");
    assert!(session.store_id.is_some());
    assert_eq!(
        session.store_id,
        fixture
            .context
            .manager
            .stored_session(CLIENT_ID)
            .expect("checkpoint")
            .store_id
    );
    assert!(
        session
            .client
            .encryption()
            .cross_signing_status()
            .await
            .expect("identity status")
            .is_complete()
    );
    assert_eq!(
        session.client.encryption().verification_state().get(),
        matrix_sdk::encryption::VerificationState::Verified
    );
    let sync = fixture
        .context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("QR starts sync");
    assert!(sync.belongs_to(&session));
    assert_eq!(
        login.continuation().await,
        QrLoginContinuation::Current {
            client_id: CLIENT_ID.into(),
            newly_signed_in: true,
        }
    );
    login.cancel();
    assert_eq!(login.continuation().await, QrLoginContinuation::Unavailable);
    assert!(matches!(
        login.outcome().await.result,
        Ok(LoginResult::Success { .. })
    ));
    assert!(Arc::ptr_eq(
        &sync,
        &fixture
            .context
            .manager
            .registered_sync_service(CLIENT_ID)
            .expect("same sync")
    ));
    sync.stop().await;
    fixture.context.manager.shutdown_qr_logins().await;
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("recorded requests");
    let registration: serde_json::Value = serde_json::from_slice(
        &requests
            .iter()
            .find(|r| r.url.path() == "/register")
            .expect("registration")
            .body,
    )?;
    assert_eq!(registration["client_uri"], "https://tungstn.io/");
    assert!(
        registration["grant_types"]
            .as_array()
            .expect("grants")
            .contains(&serde_json::json!(
                "urn:ietf:params:oauth:grant-type:device_code"
            ))
    );
    assert_eq!(
        session.client.oauth().server_metadata().await?.issuer,
        fixture.tls.base
    );
    session.client.pause().await?;
    let store_id = session.store_id.clone();
    let store_path =
        crate::auth::session_store_path(fixture.context.data_dir(), CLIENT_ID, store_id.as_ref())?;
    let before = matrix_sdk::encryption::export_secrets_bundle_from_store(&store_path, None)
        .await?
        .expect("QR secrets");
    fixture.context.manager.runtimes.write().remove(CLIENT_ID);
    drop(session);
    let restarted = Arc::new(ClientManager::new(
        fixture.context.data_dir().to_owned(),
        fixture.context.manager.events.clone(),
        fixture.context.manager.search.clone(),
    )?);
    assert_eq!(restarted.restore_sessions().await, vec![CLIENT_ID]);
    let restored = restarted
        .get_client(CLIENT_ID)
        .expect("restored QR account");
    assert_eq!(restored.store_id, store_id);
    if let Some(sync) = restarted.registered_sync_service(CLIENT_ID) {
        sync.stop().await;
    }
    restored.client.pause().await?;
    let after = matrix_sdk::encryption::export_secrets_bundle_from_store(&store_path, None)
        .await?
        .expect("restored secrets");
    assert!(
        serde_json::to_value(before.1)? == serde_json::to_value(after.1)?,
        "QR secrets retained after production restart"
    );
    Ok(())
}

#[tokio::test]
async fn cancelling_generated_qr_removes_candidate_without_account_markers() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let login = fixture.start()?;
    let mut progress = login.subscribe();
    tokio::time::timeout(
        Duration::from_secs(10),
        wait_for(&mut progress, |p| {
            matches!(p, QrLoginProgress::ShowingQr { .. })
        }),
    )
    .await??;
    login.cancel();
    let outcome = tokio::time::timeout(Duration::from_secs(10), login.outcome()).await?;
    assert!(matches!(outcome.result, Ok(LoginResult::Cancelled)));
    assert!(!outcome.local_cleanup_pending);
    assert!(fixture.context.manager.read_sessions_checked()?.is_empty());
    assert!(
        !fixture
            .context
            .manager
            .logout_marker_path(CLIENT_ID)
            .exists()
    );
    assert_eq!(
        std::fs::read_dir(fixture.context.data_dir().join(".session-stores"))?.count(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn cancellation_during_token_request_drains_then_revokes() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::from_millis(500)).await;
    fixture.revoke(200, 1).await;
    let login = fixture.start()?;
    let cancel = async {
        while !fixture.token_requested.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        login.cancel();
    };
    let (granted, ()) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::join!(fixture.grant(&login, false), cancel)
    })
    .await?;
    granted?;
    let outcome = login.outcome().await;
    assert!(
        matches!(outcome.result, Ok(LoginResult::Cancelled)),
        "{outcome:?}"
    );
    assert!(!outcome.local_cleanup_pending);
    assert!(fixture.context.manager.get_client(CLIENT_ID).is_none());
    assert!(fixture.context.manager.read_sessions_checked()?.is_empty());
    Ok(())
}

#[tokio::test]
async fn expired_secret_transfer_revokes_tokens_and_allows_shutdown() -> anyhow::Result<()> {
    interrupted_transfer(false, 200).await
}

#[tokio::test]
async fn shutdown_during_token_request_retains_credentials_until_expired_transfer_cleanup()
-> anyhow::Result<()> {
    interrupted_transfer(true, 200).await
}

#[tokio::test]
async fn expired_transfer_retains_failed_remote_revocation_outcome() -> anyhow::Result<()> {
    interrupted_transfer(true, 500).await
}

async fn interrupted_transfer(
    shutdown_during_tokens: bool,
    revoke_status: u16,
) -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::from_millis(500)).await;
    fixture.revoke(revoke_status, 1).await;
    let login = fixture.start()?;
    tokio::time::timeout(Duration::from_secs(20), async {
        // Drive the SDK peer until credentials may be issued, then disconnect it
        // before it can transfer secrets. The relay continues replying 304 even
        // after expiry: only the SDK's local deadline can end the receive loop.
        tokio::select! {
            result = fixture.grant(&login, false) => {
                result?;
                anyhow::bail!("peer completed before interruption");
            },
            () = async {
                while !fixture.token_requested.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            } => {}
        }
        *fixture.interrupted_rendezvous.lock() =
            Some(matrix_sdk::ruma::time::SystemTime::now() + Duration::from_secs(3));
        if shutdown_during_tokens {
            fixture.context.manager.shutdown_qr_logins().await;
        }
        let outcome = login.outcome().await;
        match (shutdown_during_tokens, revoke_status) {
            (_, 500) => assert!(matches!(
                outcome.result,
                Ok(LoginResult::SsoCleanupFailed { .. })
            )),
            (true, _) => assert!(matches!(outcome.result, Ok(LoginResult::Cancelled))),
            (false, _) => assert!(matches!(outcome.result, Err(QrLoginFailure::Protocol))),
        }
        assert!(!outcome.local_cleanup_pending);
        assert!(!outcome.sync_started);
        assert!(fixture.context.manager.get_client(CLIENT_ID).is_none());
        assert!(fixture.context.manager.read_sessions_checked()?.is_empty());
        assert_eq!(
            std::fs::read_dir(fixture.context.data_dir().join(".session-stores"))?.count(),
            1,
            "only the reservation directory remains; the candidate store was removed"
        );
        assert_eq!(
            std::fs::read_dir(
                fixture
                    .context
                    .data_dir()
                    .join(".session-stores/.pending-qr")
            )?
            .count(),
            0,
            "candidate deletion was acknowledged"
        );
        fixture.context.manager.shutdown_qr_logins().await;
        Ok::<(), anyhow::Error>(())
    })
    .await??;
    Ok(())
}

#[tokio::test]
async fn abandoned_reservation_cleanup_preserves_active_and_malformed_records() -> anyhow::Result<()>
{
    let context = AuthenticationTestContext::new()?;
    let reservation = store::Reservation::allocate(&context.manager)?;
    std::fs::create_dir(&reservation.path)?;
    std::fs::write(reservation.path.join("fixture"), "synthetic")?;
    context.manager.cleanup_abandoned_qr_stores()?;
    assert!(reservation.path.exists(), "active store retained");
    let path = reservation.path.clone();
    drop(reservation);
    std::fs::write(&context.manager.sessions_path, "unreadable credentials")?;
    assert!(context.manager.cleanup_abandoned_qr_stores().is_err());
    assert!(path.exists());
    std::fs::write(&context.manager.sessions_path, "[]")?;
    context.manager.cleanup_abandoned_qr_stores()?;
    assert!(!path.exists());
    Ok(())
}

#[tokio::test]
async fn unsupported_rendezvous_never_starts_protocol() -> anyhow::Result<()> {
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path},
    };
    let fixture = Fixture::new().await?;
    Mock::given(method("GET")).and(path("/_matrix/client/versions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"versions":["v1.11"], "unstable_features":{"io.element.msc4388":true}})))
        .with_priority(1)
        .mount(&fixture.server).await;
    let login = fixture.start()?;
    let outcome = tokio::time::timeout(Duration::from_secs(10), login.outcome()).await?;
    assert!(matches!(
        outcome.result,
        Err(QrLoginFailure::UnsupportedRendezvous)
    ));
    assert!(!outcome.local_cleanup_pending);
    assert!(
        !fixture
            .server
            .received_requests()
            .await
            .expect("requests")
            .iter()
            .any(|r| r.url.path().ends_with("/rendezvous"))
    );
    Ok(())
}

#[tokio::test]
async fn wrong_check_code_cannot_issue_tokens_or_adopt() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let login = fixture.start()?;
    assert!(login.submit_check_code(100).await.is_err());
    let outcome = tokio::time::timeout(Duration::from_secs(20), async {
        tokio::select! {
            outcome = login.outcome() => outcome,
            _ = fixture.grant(&login, true) => login.outcome().await,
        }
    })
    .await?;
    assert!(matches!(outcome.result, Err(QrLoginFailure::Protocol)));
    assert!(!outcome.local_cleanup_pending);
    assert!(
        !fixture
            .server
            .received_requests()
            .await
            .expect("requests")
            .iter()
            .any(|r| r.url.path() == "/token")
    );
    assert!(login.submit_check_code(0).await.is_err());
    Ok(())
}

#[tokio::test]
async fn tokens_are_revoked_even_when_whoami_does_not_return_an_account() -> anyhow::Result<()> {
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path},
    };
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::ZERO).await;
    fixture.revoke(200, 1).await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .respond_with(ResponseTemplate::new(500))
        .with_priority(1)
        .mount(&fixture.server)
        .await;
    let login = fixture.start()?;
    let outcome = tokio::time::timeout(Duration::from_secs(20), async {
        tokio::select! {
            outcome = login.outcome() => outcome,
            _ = fixture.grant(&login, false) => login.outcome().await,
        }
    })
    .await?;
    assert!(
        matches!(outcome.result, Err(QrLoginFailure::Protocol)),
        "{outcome:?}"
    );
    assert!(!outcome.local_cleanup_pending);
    assert!(fixture.context.manager.read_sessions_checked()?.is_empty());
    Ok(())
}

#[tokio::test]
async fn duplicate_preserves_existing_runtime_and_credentials() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::ZERO).await;
    fixture.revoke(200, 1).await;
    let retained = fixture
        .context
        .manager
        .prepare_client_session(CLIENT_ID, fixture.peer.clone())?;
    assert!(
        fixture
            .context
            .manager
            .commit_client_session(retained.clone())?
    );
    let saved = std::fs::read(&fixture.context.manager.sessions_path)?;
    let login = fixture.start()?;
    tokio::time::timeout(Duration::from_secs(30), fixture.grant(&login, false)).await??;
    let outcome = login.outcome().await;
    assert!(
        matches!(outcome.result, Ok(LoginResult::AlreadyLoggedIn { ref client_id }) if client_id == CLIENT_ID),
        "{outcome:?}"
    );
    assert!(!outcome.local_cleanup_pending);
    assert_eq!(
        login.continuation().await,
        QrLoginContinuation::Current {
            client_id: CLIENT_ID.into(),
            newly_signed_in: false,
        }
    );
    assert!(Arc::ptr_eq(
        &retained,
        &fixture
            .context
            .manager
            .get_client(CLIENT_ID)
            .expect("retained runtime")
    ));
    assert!(
        saved == std::fs::read(&fixture.context.manager.sessions_path)?,
        "duplicate preserved credentials"
    );
    assert!(
        !fixture
            .context
            .manager
            .logout_marker_path(CLIENT_ID)
            .exists()
    );
    // The same account/device in a new session is still a different generation.
    fixture.context.manager.runtimes.write().remove(CLIENT_ID);
    let replacement_fixture = Fixture::new().await?;
    let replacement = fixture
        .context
        .manager
        .prepare_client_session(CLIENT_ID, replacement_fixture.peer.clone())?;
    assert!(fixture.context.manager.commit_client_session(replacement)?);
    assert_eq!(login.continuation().await, QrLoginContinuation::Unavailable);
    fixture.pause_peer().await?;
    replacement_fixture.pause_peer().await?;
    Ok(())
}

#[tokio::test]
async fn failed_checkpoint_revokes_and_does_not_install_runtime() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::ZERO).await;
    fixture.revoke(200, 1).await;
    fixture
        .context
        .manager
        .fail_session_writes
        .store(true, std::sync::atomic::Ordering::Relaxed);
    let login = fixture.start()?;
    tokio::time::timeout(Duration::from_secs(30), fixture.grant(&login, false)).await??;
    let outcome = login.outcome().await;
    assert!(
        matches!(outcome.result, Err(QrLoginFailure::Storage)),
        "{outcome:?}"
    );
    assert!(!outcome.local_cleanup_pending);
    assert!(fixture.context.manager.get_client(CLIENT_ID).is_none());
    assert!(fixture.context.manager.read_sessions_checked()?.is_empty());
    Ok(())
}

#[tokio::test]
async fn failed_candidate_store_deletion_is_retryable_after_restart() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let reservation = store::Reservation::allocate(&context.manager)?;
    // remove_dir_all cannot remove a regular file: deterministic sharing-error substitute.
    std::fs::write(&reservation.path, "simulate cleanup failure")?;
    assert!(reservation.cleanup().is_err());
    let path = reservation.path.clone();
    drop(reservation);
    let restarted = ClientManager::new(
        context.data_dir().to_owned(),
        context.manager.events.clone(),
        context.manager.search.clone(),
    )?;
    assert!(restarted.cleanup_abandoned_qr_stores().is_err());
    std::fs::remove_file(&path)?;
    std::fs::create_dir(&path)?;
    std::fs::write(path.join("remaining-store"), "synthetic")?;
    restarted.cleanup_abandoned_qr_stores()?;
    assert!(!path.exists());
    Ok(())
}

#[tokio::test]
async fn dropping_replacing_and_expiring_leases_cannot_adopt() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let first = fixture.start()?;
    let mut first_progress = first.subscribe();
    wait_for(&mut first_progress, |p| {
        matches!(p, QrLoginProgress::ShowingQr { .. })
    })
    .await?;
    let second = fixture.start()?;
    assert!(matches!(
        first.outcome().await.result,
        Ok(LoginResult::Cancelled)
    ));
    let mut second_progress = second.subscribe();
    wait_for(&mut second_progress, |p| {
        matches!(p, QrLoginProgress::ShowingQr { .. })
    })
    .await?;
    drop(second);
    wait_for(&mut second_progress, |p| {
        matches!(p, QrLoginProgress::Finished { .. })
    })
    .await?;
    assert!(matches!(
        &*second_progress.borrow(),
        QrLoginProgress::Finished {
            outcome: QrLoginOutcome {
                result: Ok(LoginResult::Cancelled),
                local_cleanup_pending: false,
                ..
            }
        }
    ));
    // A completed worker is reaped; retry is not blocked by earlier attempts.
    let third = fixture.start()?;
    let mut third_progress = third.subscribe();
    wait_for(&mut third_progress, |p| {
        matches!(p, QrLoginProgress::ShowingQr { .. })
    })
    .await?;
    tokio::time::pause();
    tokio::time::advance(ATTEMPT_LIFETIME + Duration::from_secs(1)).await;
    assert!(matches!(
        third.outcome().await.result,
        Ok(LoginResult::Cancelled)
    ));
    fixture.context.manager.shutdown_qr_logins().await;
    assert!(fixture.start().is_err(), "shutdown is terminal");
    Ok(())
}

#[tokio::test]
async fn logout_during_token_request_revokes_and_reports_failed_revocation() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::from_millis(500)).await;
    fixture.revoke(503, 1).await;
    let login = fixture.start()?;
    let logout = async {
        while !fixture.token_requested.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // There is no installed account yet; logout must still revoke attempts.
        assert!(fixture.context.manager.logout(CLIENT_ID).await.is_err());
    };
    let (granted, ()) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::join!(fixture.grant(&login, false), logout)
    })
    .await?;
    granted?;
    let outcome = login.outcome().await;
    assert!(
        matches!(outcome.result, Ok(LoginResult::SsoCleanupFailed { .. })),
        "{outcome:?}"
    );
    assert!(!outcome.local_cleanup_pending);
    assert!(fixture.context.manager.get_client(CLIENT_ID).is_none());
    assert!(fixture.context.manager.read_sessions_checked()?.is_empty());
    Ok(())
}

#[tokio::test]
async fn saved_offline_device_is_preserved_for_reauthentication() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::ZERO).await;
    fixture.revoke(200, 1).await;
    let retained = fixture
        .context
        .manager
        .prepare_client_session(CLIENT_ID, fixture.peer.clone())?;
    assert!(fixture.context.manager.commit_client_session(retained)?);
    fixture.context.manager.runtimes.write().remove(CLIENT_ID);
    let saved = std::fs::read(&fixture.context.manager.sessions_path)?;
    let login = fixture.start()?;
    tokio::time::timeout(Duration::from_secs(30), fixture.grant(&login, false)).await??;
    let outcome = login.outcome().await;
    assert!(
        matches!(
            outcome.result,
            Err(QrLoginFailure::SavedSessionRequiresReauthentication)
        ),
        "{outcome:?}"
    );
    assert!(!outcome.local_cleanup_pending);
    assert!(
        saved == std::fs::read(&fixture.context.manager.sessions_path)?,
        "old checkpoint preserved"
    );
    assert!(fixture.context.manager.get_client(CLIENT_ID).is_none());
    Ok(())
}

#[tokio::test]
async fn production_qr_transport_rejects_plain_http_before_requests() -> anyhow::Result<()> {
    use crate::auth::client_factory::{
        AuthenticationClientBuildRequest, AuthenticationClientFactory,
        SdkAuthenticationClientFactory,
    };
    let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
    let context = AuthenticationTestContext::new()?;
    let reservation = store::Reservation::allocate(&context.manager)?;
    assert!(
        SdkAuthenticationClientFactory
            .build(AuthenticationClientBuildRequest::qr_candidate(
                url::Url::parse(&server.uri())?,
                reservation.path.clone(),
            ))
            .await
            .is_err()
    );
    assert!(
        server
            .received_requests()
            .await
            .expect("requests")
            .is_empty()
    );
    reservation.cleanup()?;
    Ok(())
}

#[test]
fn progress_diagnostics_do_not_display_qr_or_oauth_codes() {
    assert_eq!(
        format!(
            "{:?}",
            QrLoginProgress::ShowingQr {
                bytes: b"sensitive-qr".to_vec()
            }
        ),
        "ShowingQr([redacted])"
    );
    assert_eq!(
        format!(
            "{:?}",
            QrLoginProgress::WaitingForApproval {
                user_code: "sensitive-code".into()
            }
        ),
        "WaitingForApproval([redacted])"
    );
}

#[tokio::test]
async fn async_abandoned_reservation_cleanup_preserves_active_and_releases_claim_on_error()
-> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let active = store::Reservation::allocate_async(&context.manager).await?;
    std::fs::create_dir(&active.path)?;
    std::fs::write(active.path.join("fixture"), "synthetic")?;

    // Active reservations are skipped by async abandoned-store cleanup.
    context.manager.cleanup_abandoned_qr_stores_async().await?;
    assert!(active.path.exists(), "active store retained");

    let abandoned = store::Reservation::allocate_async(&context.manager).await?;
    // A regular file deterministically fails remove_dir_all.
    std::fs::write(&abandoned.path, "simulate cleanup failure")?;
    assert!(abandoned.cleanup_async().await.is_err());
    let abandoned_path = abandoned.path.clone();
    drop(abandoned);

    // Failed cleanup must release its active-set RAII claim so a later retry
    // can clean the store once the obstruction is cleared.
    assert!(
        context
            .manager
            .cleanup_abandoned_qr_stores_async()
            .await
            .is_err()
    );
    assert!(active.path.exists(), "active store still retained");

    std::fs::remove_file(&abandoned_path)?;
    std::fs::create_dir(&abandoned_path)?;
    std::fs::write(abandoned_path.join("remaining"), "synthetic")?;
    context.manager.cleanup_abandoned_qr_stores_async().await?;
    assert!(!abandoned_path.exists());
    assert!(active.path.exists());

    active.cleanup_async().await?;
    assert!(!active.path.exists());
    Ok(())
}

#[tokio::test]
async fn async_reservation_cleanup_protects_store_referenced_by_saved_session() -> anyhow::Result<()>
{
    let context = AuthenticationTestContext::new()?;
    let reservation = store::Reservation::allocate_async(&context.manager).await?;
    std::fs::create_dir(&reservation.path)?;
    std::fs::write(reservation.path.join("crypto"), "synthetic")?;
    context
        .manager
        .save_session(&crate::auth::session::StoredSession {
            client_id: CLIENT_ID.to_owned(),
            homeserver_url: "https://example.org".to_owned(),
            user_id: "@alice:example.org".to_owned(),
            device_id: "DEVICE".to_owned(),
            access_token: "synthetic-access".to_owned(),
            refresh_token: None,
            authentication: Default::default(),
            store_id: Some(reservation.id.clone()),
            invalidated: false,
            soft_logout: false,
        });

    let err = reservation
        .cleanup_async()
        .await
        .expect_err("referenced store must not be deleted");
    assert_eq!(
        err.to_string(),
        "QR store is still referenced by a saved session"
    );
    assert!(reservation.path.exists());
    Ok(())
}

#[tokio::test]
async fn async_abandoned_cleanup_skips_active_zero_byte_marker_but_rejects_inactive_ones()
-> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let active = store::Reservation::allocate_async(&context.manager).await?;
    let pending_dir = context
        .data_dir()
        .join(".session-stores")
        .join(".pending-qr");
    let active_marker = pending_dir.join(String::from(active.id.clone()));

    // Simulate a concurrent `allocate_async` that created the marker file but
    // has not yet written `b"1\n"`. Because `active.id` is in the active set,
    // abandoned-store cleanup must skip reading/validating it.
    std::fs::write(&active_marker, b"")?;
    context.manager.cleanup_abandoned_qr_stores_async().await?;

    // Once the reservation is dropped (no longer active), a 0-byte marker is
    // invalid and must fail closed.
    drop(active);
    let err = context
        .manager
        .cleanup_abandoned_qr_stores_async()
        .await
        .expect_err("inactive 0-byte reservation marker must fail closed");
    assert_eq!(err.to_string(), "Invalid QR store reservation");
    Ok(())
}
