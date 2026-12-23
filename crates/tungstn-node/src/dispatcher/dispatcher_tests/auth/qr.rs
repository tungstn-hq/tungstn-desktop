use std::time::Duration;

use serde_json::{Value, json};
use tungstn_ipc_types::{ErrorKind, LoginResult, QrLoginOutcome, QrLoginProgress};

use super::{dispatch, test_state};

#[tokio::test]
async fn qr_commands_preserve_exact_handles_and_terminal_outcomes() {
    let (state, data_dir) = test_state("qr-command-lifecycle");
    let id = dispatch(
        &state,
        "begin_qr_login",
        json!({"rendezvousUrl": "https://example.org/"}),
    )
    .await
    .expect("begin lease");
    let args = json!({"attemptId": id});
    assert_eq!(
        dispatch(&state, "continue_qr_login", args.clone())
            .await
            .expect("pending continuation"),
        json!({"status": "unavailable"})
    );
    assert_eq!(
        dispatch(&state, "qr_login_status", args.clone())
            .await
            .expect("initial status"),
        json!({"stage": "starting"})
    );
    assert!(
        dispatch(&state, "release_qr_login", args.clone())
            .await
            .is_err()
    );
    let error = dispatch(
        &state,
        "submit_qr_login_code",
        json!({"attemptId": id, "code": 42}),
    )
    .await
    .expect_err("no challenge yet");
    assert_eq!(error.message, "This check code cannot be submitted");
    assert_eq!(
        dispatch(&state, "cancel_qr_login", args.clone())
            .await
            .expect("cancel immediately"),
        Value::Null
    );
    assert_eq!(
        dispatch(&state, "qr_login_status", args.clone())
            .await
            .expect("cancelling status"),
        json!({"stage": "cancelling"})
    );
    let handle = state
        .qr_login(id.as_str().expect("attempt ID").parse().expect("UUID"))
        .expect("lease");
    let outcome = tokio::time::timeout(Duration::from_secs(10), handle.outcome())
        .await
        .expect("cleanup");
    assert!(matches!(outcome.result, Ok(LoginResult::Cancelled)));
    let terminal = dispatch(&state, "qr_login_status", args.clone())
        .await
        .expect("outcome");
    assert_eq!(
        terminal,
        json!({"stage": "finished", "outcome": {
            "result": {"Ok": "Cancelled"}, "local_cleanup_pending": false, "sync_started": false
        }})
    );
    // Repeated reads and cancellation preserve the outcome; only release forgets it.
    assert_eq!(
        dispatch(&state, "continue_qr_login", args.clone())
            .await
            .expect("cancelled continuation"),
        json!({"status": "unavailable"})
    );
    dispatch(&state, "cancel_qr_login", args.clone())
        .await
        .expect("repeat cancel");
    assert_eq!(
        dispatch(&state, "qr_login_status", args.clone())
            .await
            .expect("repeat query"),
        terminal
    );
    assert_eq!(
        dispatch(&state, "list_qr_logins", Value::Null)
            .await
            .expect("list retained"),
        json!([{"attempt_id": id, "progress": terminal}])
    );
    dispatch(&state, "release_qr_login", args.clone())
        .await
        .expect("acknowledge outcome");
    assert!(dispatch(&state, "cancel_qr_login", args).await.is_err());
    assert_eq!(
        dispatch(&state, "list_qr_logins", Value::Null)
            .await
            .expect("released list"),
        json!([])
    );
    state.shutdown_qr_logins().await;
    drop(handle);
    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn qr_arguments_reject_invalid_codes_ids_and_urls_without_echoing_secrets() {
    let (state, data_dir) = test_state("qr-command-validation");
    for command in [
        "qr_login_status",
        "cancel_qr_login",
        "release_qr_login",
        "continue_qr_login",
    ] {
        assert!(matches!(
            dispatch(&state, command, json!({"attemptId": "invalid"}))
                .await
                .expect_err("invalid UUID")
                .kind,
            ErrorKind::InvalidArguments
        ));
        assert!(
            dispatch(&state, command, json!({"attemptId": uuid::Uuid::new_v4()}))
                .await
                .is_err()
        );
    }
    for code in [
        json!(-1),
        json!(100),
        json!(256),
        json!(1.5),
        json!(null),
        json!("synthetic-sensitive-code"),
        json!({"payload": "synthetic-sensitive-code"}),
    ] {
        let error = dispatch(
            &state,
            "submit_qr_login_code",
            json!({"attemptId": uuid::Uuid::new_v4(), "code": code}),
        )
        .await
        .expect_err("invalid check code");
        assert!(matches!(error.kind, ErrorKind::InvalidArguments));
        assert!(!error.message.contains("synthetic-sensitive-code"));
    }
    let error = dispatch(
        &state,
        "begin_qr_login",
        json!({"rendezvousUrl": "https://synthetic-secret@example.org/"}),
    )
    .await
    .expect_err("URL credentials forbidden");
    assert_eq!(error.message, "Unable to begin QR sign-in");
    assert!(state.qr_login_attempts().is_empty());
    state.shutdown_qr_logins().await;
    assert!(
        dispatch(
            &state,
            "begin_qr_login",
            json!({"rendezvousUrl": "https://example.org/"})
        )
        .await
        .is_err()
    );
    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[test]
fn qr_cleanup_failure_is_distinct_from_cancelled_and_authentication_success() {
    let value = serde_json::to_value(QrLoginProgress::Finished {
        outcome: QrLoginOutcome {
            result: Ok(LoginResult::SsoCleanupFailed {
                user_id: "@alice:example.org".into(),
                device_id: "UNUSED".into(),
            }),
            local_cleanup_pending: true,
            sync_started: false,
        },
    })
    .expect("cleanup outcome");
    assert_eq!(
        value["outcome"]["result"]["Ok"]["SsoCleanupFailed"]["device_id"],
        "UNUSED"
    );
    assert_eq!(value["outcome"]["local_cleanup_pending"], true);
    assert_eq!(value["outcome"]["sync_started"], false);
}
