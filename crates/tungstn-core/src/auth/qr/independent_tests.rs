use std::{sync::atomic::Ordering, time::Duration};

use super::{AuthenticationTestContext, LoginResult, QrLoginFailure, fixture::Fixture, store};

#[tokio::test]
async fn missing_server_identity_never_installs_authenticated_candidate() -> anyhow::Result<()> {
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path},
    };

    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::ZERO).await;
    fixture.revoke(200, 1).await;
    // The peer retains its private identity, but the server no longer reports
    // its public identity. Possessing tokens and transferred private secrets
    // must not substitute for SDK-confirmed trust in this account identity.
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/query"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "device_keys":{}, "master_keys":{}, "self_signing_keys":{},
            "user_signing_keys":{}, "failures":{}
        })))
        .with_priority(1)
        .mount(&fixture.server)
        .await;
    let login = fixture.start()?;
    let outcome = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::select! {
            outcome = login.outcome() => outcome,
            _ = fixture.grant(&login, false) => login.outcome().await,
        }
    })
    .await?;
    assert!(
        matches!(
            outcome.result,
            Err(QrLoginFailure::Protocol | QrLoginFailure::DeviceNotVerified)
        ),
        "{outcome:?}"
    );
    assert!(!outcome.local_cleanup_pending);
    assert!(fixture.context.manager.runtimes.read().is_empty());
    assert!(fixture.context.manager.read_sessions_checked()?.is_empty());
    fixture.server.verify().await;
    Ok(())
}

#[tokio::test]
async fn abandoning_shutdown_waiter_still_drains_and_revokes_issued_tokens() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    fixture.tokens(Duration::from_millis(500)).await;
    fixture.revoke(200, 1).await;
    let login = fixture.start()?;
    let shutdown = async {
        while !fixture.token_requested.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // Timeout drops the drain caller while the SDK still owns a pending
        // successful token response. The lifecycle must retain its join owner.
        assert!(
            tokio::time::timeout(
                Duration::from_millis(20),
                fixture.context.manager.shutdown_qr_logins()
            )
            .await
            .is_err()
        );
        assert!(fixture.start().is_err(), "shutdown remains terminal");
    };
    let (grant, ()) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::join!(fixture.grant(&login, false), shutdown)
    })
    .await?;
    grant?;
    tokio::time::timeout(
        Duration::from_secs(10),
        fixture.context.manager.shutdown_qr_logins(),
    )
    .await?;
    let outcome = login.outcome().await;
    assert!(matches!(outcome.result, Ok(LoginResult::Cancelled)));
    assert!(!outcome.local_cleanup_pending);
    assert!(fixture.context.manager.read_sessions_checked()?.is_empty());
    assert!(fixture.context.manager.runtimes.read().is_empty());
    fixture.server.verify().await;
    Ok(())
}

#[tokio::test]
async fn unknown_reservation_version_preserves_all_orphans_until_repaired() -> anyhow::Result<()> {
    let context = AuthenticationTestContext::new()?;
    let first = store::Reservation::allocate(&context.manager)?;
    let second = store::Reservation::allocate(&context.manager)?;
    std::fs::create_dir(&first.path)?;
    std::fs::create_dir(&second.path)?;
    let first_path = first.path.clone();
    let second_path = second.path.clone();
    let second_marker = context
        .data_dir()
        .join(".session-stores/.pending-qr")
        .join(String::from(second.id.clone()));
    drop(first);
    drop(second);
    std::fs::write(&second_marker, "2\n")?;
    assert!(context.manager.cleanup_abandoned_qr_stores().is_err());
    assert!(first_path.exists(), "validation must precede any deletion");
    assert!(second_path.exists());
    assert!(store::Reservation::allocate(&context.manager).is_err());
    std::fs::write(&second_marker, "1\n")?;
    context.manager.cleanup_abandoned_qr_stores()?;
    assert!(!first_path.exists());
    assert!(!second_path.exists());
    Ok(())
}
