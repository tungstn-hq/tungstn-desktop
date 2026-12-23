use std::sync::atomic::{AtomicBool, Ordering};

use super::*;

#[test]
fn sas_is_the_only_product_verification_method() {
    assert_eq!(
        projection::method_names(&[VerificationMethod::SasV1]),
        vec!["m.sas.v1".to_owned()]
    );
    assert!(projection::supports_sas(&[VerificationMethod::SasV1]));
    assert!(!projection::supports_sas(&[
        VerificationMethod::QrCodeShowV1
    ]));
}

#[test]
fn terminal_phases_are_rejected_by_precise_actions() {
    let session = VerificationSession {
        client_id: "client".to_owned(),
        flow: VerificationFlowRef {
            other_user_id: "@alice:example.org".to_owned(),
            flow_id: "flow".to_owned(),
        },
        direction: VerificationDirection::Incoming,
        other_device_id: None,
        is_self_verification: true,
        room_id: None,
        event_id: None,
        state: VerificationSessionState::Done,
        sequence: 1,
    };

    let error = ensure_not_terminal(&session).expect_err("done session is stale");
    assert_eq!(
        error.to_string(),
        "Verification flow flow is already terminal (done)"
    );
}

#[tokio::test]
async fn stale_and_closed_actions_return_precise_errors() {
    let coordinator = VerificationLifecycleCoordinator::new();
    let flow = VerificationFlowRef {
        other_user_id: "@alice:example.org".to_owned(),
        flow_id: "missing".to_owned(),
    };

    assert_eq!(
        coordinator
            .confirm(&flow)
            .await
            .expect_err("untracked flow should be stale")
            .to_string(),
        "Verification flow is not tracked or is stale: missing"
    );

    drop(coordinator.close_and_take());
    assert!(coordinator.snapshot().is_empty());
    assert_eq!(
        coordinator
            .cancel(&flow)
            .await
            .expect_err("closed runtime should reject actions")
            .to_string(),
        "Verification lifecycle coordinator is closed"
    );
    assert_eq!(
        coordinator
            .ensure_can_start_outgoing()
            .expect_err("closed runtime should reject new flows")
            .to_string(),
        "Verification lifecycle coordinator is closed"
    );
}

#[tokio::test]
async fn retiring_a_runtime_aborts_owned_change_stream_tasks() {
    struct Dropped(Arc<AtomicBool>);

    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let coordinator = Arc::new(VerificationLifecycleCoordinator::new());
    let dropped = Arc::new(AtomicBool::new(false));
    let task_drop = dropped.clone();
    coordinator.spawn_owned(async move {
        let _guard = Dropped(task_drop);
        std::future::pending::<()>().await;
    });
    tokio::task::yield_now().await;

    let retired = coordinator.close_and_take();
    assert!(!dropped.load(Ordering::SeqCst));
    drop(retired);
    tokio::task::yield_now().await;
    assert!(dropped.load(Ordering::SeqCst));
}
