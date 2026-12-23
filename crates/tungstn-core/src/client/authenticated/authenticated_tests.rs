use std::sync::Arc;

use matrix_sdk::Client;
use matrix_sdk::test_utils::mocks::MatrixMockServer;
use uuid::Uuid;

use super::AuthenticatedClient;
use crate::client::{ClientManager, ClientRuntime, ClientSession};
use crate::error::Result;
use crate::event_bus::EventBus;
use crate::search::SearchIndexService;

const CLIENT_ID: &str = "primary";

struct TestContext {
    manager: ClientManager,
    data_dir: std::path::PathBuf,
}

impl TestContext {
    fn new() -> Result<Self> {
        let data_dir =
            std::env::temp_dir().join(format!("tungstn-capability-tests-{}", Uuid::new_v4()));
        let search = Arc::new(SearchIndexService::open(
            data_dir.join("search").join("search-index.sqlite3"),
        )?);
        let manager = ClientManager::new(data_dir.clone(), Arc::new(EventBus::new()), search)?;

        Ok(Self { manager, data_dir })
    }

    fn register_client(&self, client: Client) -> Arc<ClientRuntime> {
        self.manager
            .try_insert_session(Arc::new(ClientSession::new(
                CLIENT_ID.to_owned(),
                client,
                None,
            )))
            .expect("test client runtime should be vacant")
    }
}

impl Drop for TestContext {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

async fn matrix_client() -> Client {
    MatrixMockServer::new().await.client_builder().build().await
}

#[test]
fn authenticated_client_resolution_preserves_existing_error_contracts() -> Result<()> {
    let context = TestContext::new()?;

    let implicit_error = context
        .manager
        .resolve_authenticated_client(None)
        .err()
        .expect("an implicit lookup without sessions should fail");
    assert_eq!(implicit_error.to_string(), "No logged-in client");

    let explicit_error = context
        .manager
        .resolve_authenticated_client(Some("missing"))
        .err()
        .expect("an explicit missing client should fail");
    assert_eq!(explicit_error.to_string(), "Client not found: missing");

    Ok(())
}

#[tokio::test]
async fn capability_handles_pin_one_runtime_generation_across_same_id_replacement() -> Result<()> {
    let context = TestContext::new()?;
    let first_runtime = context.register_client(matrix_client().await);
    let first_client = context
        .manager
        .resolve_authenticated_client(Some(CLIENT_ID))?;
    let implicit_client = context.manager.resolve_authenticated_client(None)?;
    let first_session = first_runtime.session();
    let first_profile = first_client.profile();
    let first_capabilities = first_client.homeserver_capabilities();
    let first_spaces = first_client.spaces();
    let first_verification = context.manager.resolve_verification(Some(CLIENT_ID))?;

    assert!(Arc::ptr_eq(&first_runtime, &first_client.runtime));
    assert!(Arc::ptr_eq(&first_runtime, &implicit_client.runtime));
    assert!(first_profile.owns_session(&first_session));
    assert!(first_capabilities.owns_session(&first_session));
    assert!(first_spaces.owns_runtime(&first_runtime));
    assert!(first_verification.owns_runtime(&first_runtime));
    assert_eq!(first_client.client_id(), CLIENT_ID);
    assert_eq!(first_profile.client_id(), CLIENT_ID);
    assert_eq!(first_capabilities.client_id(), CLIENT_ID);
    assert_eq!(first_spaces.client_id(), CLIENT_ID);
    assert_eq!(first_verification.client_id(), CLIENT_ID);

    let replacement_session = Arc::new(ClientSession::new(
        CLIENT_ID.to_owned(),
        matrix_client().await,
        None,
    ));
    let displaced_runtime = context
        .manager
        .replace_session_for_test(replacement_session.clone())
        .expect("the first runtime should be displaced");
    let replacement_client = context
        .manager
        .resolve_authenticated_client(Some(CLIENT_ID))?;
    let replacement_profile = replacement_client.profile();
    let replacement_capabilities = replacement_client.homeserver_capabilities();
    let replacement_spaces = replacement_client.spaces();
    let replacement_verification = context.manager.resolve_verification(Some(CLIENT_ID))?;

    assert!(Arc::ptr_eq(&first_runtime, &displaced_runtime));
    assert!(displaced_runtime.verification_is_closed_for_test());
    assert!(!Arc::ptr_eq(&first_runtime, &replacement_client.runtime));
    assert!(replacement_profile.owns_session(&replacement_session));
    assert!(replacement_capabilities.owns_session(&replacement_session));
    assert!(replacement_spaces.owns_runtime(&replacement_client.runtime));
    assert!(replacement_verification.owns_runtime(&replacement_client.runtime));
    assert!(!first_profile.owns_session(&replacement_session));
    assert!(!first_capabilities.owns_session(&replacement_session));
    assert!(!first_spaces.owns_runtime(&replacement_client.runtime));
    assert!(!first_verification.owns_runtime(&replacement_client.runtime));

    let late_old_profile = first_client.profile();
    let late_old_capabilities = first_client.homeserver_capabilities();
    assert!(late_old_profile.owns_session(&first_session));
    assert!(late_old_capabilities.owns_session(&first_session));
    assert!(!late_old_profile.owns_session(&replacement_session));
    assert!(!late_old_capabilities.owns_session(&replacement_session));

    let cloned_client: AuthenticatedClient = first_client.clone();
    let cloned_profile = first_profile.clone();
    let cloned_capabilities = first_capabilities.clone();
    let cloned_spaces = first_spaces.clone();
    let cloned_verification = first_verification.clone();
    drop(first_client);
    drop(first_profile);
    drop(first_capabilities);
    drop(first_spaces);
    drop(first_verification);

    assert!(Arc::ptr_eq(&first_runtime, &cloned_client.runtime));
    assert!(cloned_profile.owns_session(&first_session));
    assert!(cloned_capabilities.owns_session(&first_session));
    assert!(cloned_spaces.owns_runtime(&first_runtime));
    assert!(cloned_verification.owns_runtime(&first_runtime));

    Ok(())
}

#[test]
fn focused_capability_entry_points_preserve_resolution_errors() -> Result<()> {
    let context = TestContext::new()?;

    let profile_error = context
        .manager
        .resolve_authenticated_client(Some("missing"))
        .err()
        .expect("the missing client should fail before a profile handle is created");
    assert_eq!(profile_error.to_string(), "Client not found: missing");

    let verification_error = context
        .manager
        .resolve_verification(Some("missing"))
        .err()
        .expect("the missing client should fail before a verification handle is created");
    assert_eq!(verification_error.to_string(), "Client not found: missing");

    let implicit_profile_error = context
        .manager
        .resolve_authenticated_client(None)
        .err()
        .expect("an implicit profile lookup without sessions should fail");
    assert_eq!(implicit_profile_error.to_string(), "No logged-in client");

    Ok(())
}
