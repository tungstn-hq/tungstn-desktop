use std::time::Duration;

use tungstn_core::App;
use tungstn_ipc_types::LoginResult;

use super::*;

const RENDEZVOUS: &str = "https://example.org/";

struct Context {
    app: Arc<App>,
    path: std::path::PathBuf,
}

impl Context {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("tungstn-qr-leases-{}", Uuid::new_v4()));
        Self {
            app: App::new(path.clone()).expect("test app"),
            path,
        }
    }
}

impl Drop for Context {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn begin(registry: &QrLoginRegistry, context: &Context) -> Uuid {
    registry
        .begin(context.app.clients(), RENDEZVOUS)
        .expect("begin lease")
        .parse()
        .expect("UUID lease")
}

async fn cancelled(login: &QrLogin) {
    let outcome = tokio::time::timeout(Duration::from_secs(10), login.outcome())
        .await
        .expect("candidate cleanup completes");
    assert!(matches!(outcome.result, Ok(LoginResult::Cancelled)));
    assert!(!outcome.local_cleanup_pending);
    assert!(!outcome.sync_started);
}

#[tokio::test]
async fn replacement_and_stale_clones_cannot_cancel_or_submit_to_the_new_lease() {
    let context = Context::new();
    let registry = QrLoginRegistry::default();
    let first_id = begin(&registry, &context);
    let first = registry.get(first_id).expect("first lease");
    let second_id = begin(&registry, &context);
    let second = registry.get(second_id).expect("second lease");
    assert_ne!(first_id, second_id);
    first.cancel();
    assert!(matches!(
        &*second.subscribe().borrow(),
        QrLoginProgress::Starting
    ));
    assert!(first.submit_check_code(42).await.is_err());
    assert!(matches!(
        &*second.subscribe().borrow(),
        QrLoginProgress::Starting
    ));
    assert!(
        registry.release(second_id).is_err(),
        "pending cleanup retained"
    );
    second.cancel();
    cancelled(&first).await;
    cancelled(&second).await;
    registry
        .release(first_id)
        .expect("acknowledge first outcome");
    assert!(registry.get(first_id).is_err());
    assert!(Arc::ptr_eq(
        &registry.get(second_id).expect("second retained"),
        &second
    ));
    assert_eq!(registry.list().len(), 1);
    context.app.clients().shutdown_qr_logins().await;
}

#[tokio::test]
async fn dropping_registry_cancels_even_when_a_request_retains_the_handle() {
    let context = Context::new();
    let registry = QrLoginRegistry::default();
    let id = begin(&registry, &context);
    let request_lease = registry.get(id).expect("request owns a clone");
    drop(registry);
    assert!(matches!(
        &*request_lease.subscribe().borrow(),
        QrLoginProgress::Cancelling
    ));
    cancelled(&request_lease).await;
    context.app.clients().shutdown_qr_logins().await;
}

#[tokio::test]
async fn result_retention_is_bounded_and_requires_explicit_acknowledgement() {
    let context = Context::new();
    let registry = QrLoginRegistry::default();
    let mut ids = Vec::new();
    for _ in 0..MAX_RETAINED_ATTEMPTS {
        let id = begin(&registry, &context);
        let login = registry.get(id).expect("retained attempt");
        login.cancel();
        cancelled(&login).await;
        ids.push(id);
    }
    assert!(registry.begin(context.app.clients(), RENDEZVOUS).is_err());
    assert_eq!(registry.list().len(), MAX_RETAINED_ATTEMPTS);
    registry
        .release(ids[0])
        .expect("release acknowledged result");
    let next = begin(&registry, &context);
    registry.close();
    cancelled(&registry.get(next).expect("new lease")).await;
    assert!(registry.begin(context.app.clients(), RENDEZVOUS).is_err());
    context.app.clients().shutdown_qr_logins().await;
}

#[tokio::test]
async fn interrupted_shutdown_closes_admission_and_can_be_retried() {
    let context = Context::new();
    let state = super::super::AppState::new_for_test(context.app.clone());
    let id = state.begin_qr_login(RENDEZVOUS).expect("begin attempt");
    let id = id.parse().expect("UUID");
    {
        let shutdown = state.shutdown_qr_logins();
        tokio::pin!(shutdown);
        assert!(futures_util::poll!(&mut shutdown).is_pending());
    }
    assert!(state.begin_qr_login(RENDEZVOUS).is_err());
    state.shutdown_qr_logins().await;
    cancelled(&state.qr_login(id).expect("terminal outcome retained")).await;
}
