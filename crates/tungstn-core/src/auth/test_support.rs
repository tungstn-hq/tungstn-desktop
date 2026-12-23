pub(super) mod tls;

use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::Arc,
};

use matrix_sdk::{
    Client as MatrixClient,
    encryption::CryptoStoreError,
    ruma::{OwnedDeviceId, UserId},
    test_utils::mocks::MatrixMockServer,
};
use parking_lot::Mutex;
use uuid::Uuid;

use super::client_factory::{
    AuthenticationClientBuildFuture, AuthenticationClientBuildRequest, AuthenticationClientFactory,
};
use crate::{
    client::ClientManager,
    error::{CoreError, Result},
    event_bus::EventBus,
    search::SearchIndexService,
};

pub(crate) struct AuthenticationTestContext {
    pub(crate) manager: Arc<ClientManager>,
    data_dir: PathBuf,
}

impl AuthenticationTestContext {
    pub(crate) fn new() -> Result<Self> {
        Self::build(None)
    }

    pub(crate) fn with_factory(
        authentication_client_factory: Arc<dyn AuthenticationClientFactory>,
    ) -> Result<Self> {
        Self::build(Some(authentication_client_factory))
    }

    pub(crate) fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn build(
        authentication_client_factory: Option<Arc<dyn AuthenticationClientFactory>>,
    ) -> Result<Self> {
        let data_dir = std::env::temp_dir().join(format!("tungstn-auth-tests-{}", Uuid::new_v4()));
        let search = Arc::new(SearchIndexService::open(
            data_dir.join("search").join("search-index.sqlite3"),
        )?);
        let events = Arc::new(EventBus::new());
        let manager = match authentication_client_factory {
            Some(factory) => ClientManager::new_with_authentication_client_factory(
                data_dir.clone(),
                events,
                search,
                factory,
            )?,
            None => ClientManager::new(data_dir.clone(), events, search)?,
        };

        Ok(Self {
            manager: Arc::new(manager),
            data_dir,
        })
    }
}

impl Drop for AuthenticationTestContext {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

pub(crate) fn accepted_local_url(server: &MatrixMockServer) -> String {
    crate::testing::loopback_fixture::endpoint(*server.server().address(), false)
}

/// The SDK's default mock metadata points to its literal loopback address.
pub(crate) async fn mount_refresh_metadata(server: &MatrixMockServer) {
    let mut metadata = server.oauth().server_metadata();
    metadata.token_endpoint = url::Url::parse(&accepted_local_url(server))
        .expect("test endpoint")
        .join("/oauth2/token")
        .expect("test token URL");
    server
        .oauth()
        .mock_server_metadata()
        .respond_with(wiremock::ResponseTemplate::new(200).set_body_json(metadata))
        .mount()
        .await;
}

pub(crate) fn crypto_store_mismatch_error() -> CoreError {
    CoreError::from(CryptoStoreError::MismatchedAccount {
        expected: (
            UserId::parse("@expected:example.org").expect("expected user ID"),
            OwnedDeviceId::from("EXPECTED"),
        ),
        got: (
            UserId::parse("@actual:example.org").expect("actual user ID"),
            OwnedDeviceId::from("ACTUAL"),
        ),
    })
}

pub(crate) struct RecordingAuthenticationClientFactory {
    requests: Mutex<Vec<AuthenticationClientBuildRequest>>,
    responses: Mutex<VecDeque<Result<MatrixClient>>>,
}

impl RecordingAuthenticationClientFactory {
    pub(crate) fn returning(response: Result<MatrixClient>) -> Self {
        Self::with_responses([response])
    }

    pub(crate) fn returning_in_order(
        responses: impl IntoIterator<Item = Result<MatrixClient>>,
    ) -> Self {
        Self::with_responses(responses)
    }

    pub(crate) fn recording_only() -> Self {
        Self::with_responses([])
    }

    pub(crate) fn requests(&self) -> Vec<AuthenticationClientBuildRequest> {
        self.requests.lock().clone()
    }

    fn with_responses(responses: impl IntoIterator<Item = Result<MatrixClient>>) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            responses: Mutex::new(responses.into_iter().collect()),
        }
    }
}

impl AuthenticationClientFactory for RecordingAuthenticationClientFactory {
    fn build(&self, request: AuthenticationClientBuildRequest) -> AuthenticationClientBuildFuture {
        self.requests.lock().push(request);
        let response = self.responses.lock().pop_front().unwrap_or_else(|| {
            Err(CoreError::msg(
                "recording authentication client factory exhausted",
            ))
        });
        Box::pin(async move { response })
    }
}
