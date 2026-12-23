use std::sync::{Mutex, mpsc};

use serde_json::json;
use wiremock::{
    Mock, Request, Respond, ResponseTemplate,
    matchers::{method, path, path_regex},
};

use super::*;
use crate::verification::IdentityResetResult;

const CROSS_SIGNING_UPLOAD_PATH: &str = "/_matrix/client/v3/keys/device_signing/upload";
const SECRET_STORAGE_DEFAULT_KEY_PATH: &str =
    r"^/_matrix/client/v3/user/[^/]+/account_data/m\.secret_storage\.default_key$";

struct GatedUiaaResponse {
    arrived: Mutex<Option<mpsc::Sender<()>>>,
}

fn password_uiaa_response() -> ResponseTemplate {
    ResponseTemplate::new(401).set_body_json(json!({
        "flows": [{
            "stages": ["m.login.password"]
        }],
        "params": {},
        "session": "reset-session"
    }))
}

impl Respond for GatedUiaaResponse {
    fn respond(&self, _request: &Request) -> ResponseTemplate {
        self.arrived
            .lock()
            .expect("arrival sender lock")
            .take()
            .expect("gated responder must run once")
            .send(())
            .expect("test must wait for reset request");

        password_uiaa_response().set_delay(Duration::from_secs(2))
    }
}

async fn wait_for_gated_request(arrived: mpsc::Receiver<()>) {
    tokio::task::spawn_blocking(move || {
        arrived
            .recv_timeout(Duration::from_secs(10))
            .expect("reset request must reach the gated responder");
    })
    .await
    .expect("request waiter must not panic");
}

async fn mount_identity_reset_prerequisites(mock: &MatrixMockServer) {
    // SDK 0.20 starts with cross-signing upload and defers backup/recovery
    // deletion until UIAA succeeds so cancelled or abandoned resets never wipe
    // secret storage or room-key backups.
    mock.mock_room_keys_version().none().expect(0).mount().await;
    mock.mock_upload_keys().ok().expect(0).mount().await;
    Mock::given(method("PUT"))
        .and(path_regex(SECRET_STORAGE_DEFAULT_KEY_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(0)
        .mount(mock)
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn identity_reset_finishing_after_logout_cannot_leak_into_same_id_replacement() -> Result<()>
{
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    tokio::time::timeout(
        Duration::from_secs(10),
        client.encryption().wait_for_e2ee_initialization_tasks(),
    )
    .await
    .expect("mock client encryption initialization must finish");
    context.register_client(client).await?;
    let old_runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("registered client runtime");
    mount_identity_reset_prerequisites(&mock).await;
    mock.mock_logout().ok().expect(1).mount().await;

    let (arrived_tx, arrived_rx) = mpsc::channel();
    Mock::given(method("POST"))
        .and(path(CROSS_SIGNING_UPLOAD_PATH))
        .respond_with(GatedUiaaResponse {
            arrived: Mutex::new(Some(arrived_tx)),
        })
        .up_to_n_times(1)
        .expect(1)
        .mount(&mock)
        .await;

    let reset = {
        let verification = context.manager.resolve_verification(Some(CLIENT_ID))?;
        tokio::spawn(async move { verification.reset_identity().await })
    };
    wait_for_gated_request(arrived_rx).await;

    tokio::time::timeout(Duration::from_secs(10), context.manager.logout(CLIENT_ID))
        .await
        .expect("logout while identity reset is pending must not deadlock")?;
    assert!(
        old_runtime.verification_is_closed_for_test(),
        "logout must close verification state even while the old runtime is retained"
    );
    let reset_outcome = tokio::time::timeout(Duration::from_secs(10), reset)
        .await
        .expect("identity reset finishing after logout must not deadlock")
        .expect("identity reset task must not panic")?;
    assert!(matches!(
        reset_outcome,
        IdentityResetResult::AuthRequired { .. }
    ));
    assert!(
        old_runtime.verification().identity().is_none(),
        "a closed old runtime must reject the delayed identity reset handle"
    );

    let replacement_client = mock.client_builder().build().await;
    let replacement_session = Arc::new(ClientSession::new(
        CLIENT_ID.to_owned(),
        replacement_client,
        None,
    ));
    let replacement_runtime = context
        .manager
        .try_insert_session(replacement_session)
        .expect("same-ID replacement runtime should be vacant after logout");
    assert!(
        !replacement_runtime.verification_is_closed_for_test(),
        "the replacement runtime must have independent open verification state"
    );

    let replacement_verification = context.manager.resolve_verification(Some(CLIENT_ID))?;
    let error = tokio::time::timeout(
        Duration::from_secs(10),
        replacement_verification.continue_reset_identity_oauth(),
    )
    .await
    .expect("local identity continuation must not hang")
    .expect_err("replacement runtime must not see the old generation's identity reset handle");
    assert_eq!(
        error.to_string(),
        "No encrypted identity reset is in progress"
    );
    Ok(())
}

#[tokio::test]
async fn active_identity_reset_is_stored_and_cancelled_for_its_runtime() -> Result<()> {
    let context = TestContext::new()?;
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    tokio::time::timeout(
        Duration::from_secs(10),
        client.encryption().wait_for_e2ee_initialization_tasks(),
    )
    .await
    .expect("mock client encryption initialization must finish");
    context.register_client(client).await?;
    let runtime = context
        .manager
        .get_runtime(CLIENT_ID)
        .expect("registered client runtime");
    mount_identity_reset_prerequisites(&mock).await;
    Mock::given(method("POST"))
        .and(path(CROSS_SIGNING_UPLOAD_PATH))
        .respond_with(password_uiaa_response())
        .up_to_n_times(1)
        .expect(1)
        .mount(&mock)
        .await;

    let verification = context.manager.resolve_verification(Some(CLIENT_ID))?;
    let reset_outcome = verification.reset_identity().await?;
    assert!(matches!(
        reset_outcome,
        IdentityResetResult::AuthRequired { .. }
    ));
    assert!(
        runtime.verification().identity().is_some(),
        "an active runtime must retain the pending identity reset"
    );

    verification.cancel_reset_identity().await?;
    assert!(
        runtime.verification().identity().is_none(),
        "cancelling must consume the runtime's identity reset handle"
    );
    let error = verification
        .continue_reset_identity_oauth()
        .await
        .expect_err("a cancelled identity reset must no longer be available");
    assert_eq!(
        error.to_string(),
        "No encrypted identity reset is in progress"
    );
    Ok(())
}
