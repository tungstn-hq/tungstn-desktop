use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use futures_util::StreamExt;
use matrix_sdk::{
    Client,
    authentication::oauth::qrcode::{GrantLoginProgress, QrCodeData},
    config::RequestConfig,
    ruma::{owned_device_id, owned_user_id},
    test_utils::mocks::MatrixMockServer,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::watch;
use wiremock::{
    Mock, Request, ResponseTemplate,
    matchers::{method, path, path_regex},
};

use super::{
    super::{QrLogin, QrLoginProgress},
    tls,
};
use crate::auth::{
    client_factory::{
        AuthenticationClientBuildFuture, AuthenticationClientBuildRequest,
        AuthenticationClientFactory, AuthenticationClientStore,
    },
    test_support::{AuthenticationTestContext, accepted_local_url},
};

pub(super) const USER: &str = "@alice:example.org";
pub(super) const CLIENT_ID: &str = "alice@example.org";

struct Factory {
    http: matrix_sdk::reqwest::Client,
    sync_supported: bool,
}

impl AuthenticationClientFactory for Factory {
    fn build(&self, request: AuthenticationClientBuildRequest) -> AuthenticationClientBuildFuture {
        let http = self.http.clone();
        let sync_supported = self.sync_supported;
        Box::pin(async move {
            let settings = request.encryption_settings();
            let builder = Client::builder()
                .homeserver_url(&request.homeserver_url)
                .http_client(http)
                .sliding_sync_version_builder(if sync_supported {
                    matrix_sdk::sliding_sync::VersionBuilder::Unstable
                } else {
                    matrix_sdk::sliding_sync::VersionBuilder::None
                })
                .request_config(RequestConfig::new().disable_retry())
                .handle_refresh_tokens()
                .with_encryption_settings(settings);
            let AuthenticationClientStore::Sqlite(path) = request.store else {
                panic!("QR must retain SQLite");
            };
            Ok(builder.sqlite_store(path, None).build().await?)
        })
    }
}

pub(super) struct Fixture {
    pub context: AuthenticationTestContext,
    pub server: MatrixMockServer,
    pub tls: tls::TlsServer,
    pub peer: Client,
    pub token_requested: Arc<AtomicBool>,
    pub issued: Arc<AtomicBool>,
    /// Stop delivering peer messages, even after the advertised expiry.
    pub interrupted_rendezvous: Arc<Mutex<Option<matrix_sdk::ruma::time::SystemTime>>>,
}

impl Fixture {
    pub(super) async fn new() -> anyhow::Result<Self> {
        Self::with_sync_support(true).await
    }

    pub(super) async fn with_sync_support(sync_supported: bool) -> anyhow::Result<Self> {
        // SDK initialization can outlive a fixture's last assertion. A dedicated
        // listener prevents late requests from reaching another test via the pool.
        let server = MatrixMockServer::from_server(wiremock::MockServer::builder().start().await);
        let tls = tls::TlsServer::start(&server.uri()).await?;
        let context = AuthenticationTestContext::with_factory(Arc::new(Factory {
            http: tls.http.clone(),
            sync_supported,
        }))?;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/versions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({"versions":["v1.11"],"unstable_features":{"org.matrix.msc4108":true}}),
            ))
            .mount(&server)
            .await;
        let interrupted_rendezvous = Arc::default();
        relay(&server, Arc::clone(&interrupted_rendezvous)).await;
        key_server(&server).await;
        let mut metadata = server.oauth().server_metadata();
        metadata.issuer = tls.base.clone();
        metadata.authorization_endpoint = tls.base.join("authorize")?;
        metadata.token_endpoint = tls.base.join("token")?;
        metadata.revocation_endpoint = tls.base.join("revoke")?;
        metadata.registration_endpoint = Some(tls.base.join("register")?);
        metadata.device_authorization_endpoint = Some(tls.base.join("device")?);
        server
            .oauth()
            .mock_server_metadata()
            .respond_with(ResponseTemplate::new(200).set_body_json(metadata))
            .mount()
            .await;
        Mock::given(method("POST"))
            .and(path("/register"))
            .respond_with(
                ResponseTemplate::new(201).set_body_json(json!({"client_id":"qr-fixture"})),
            )
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/device"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "device_code":"synthetic-device", "user_code":"synthetic-user",
                "verification_uri":tls.base.join("verify")?, "expires_in":30, "interval":1
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v3/account/whoami"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"user_id":USER})))
            .mount(&server)
            .await;
        let issued = Arc::new(AtomicBool::new(false));
        let device_issued = issued.clone();
        Mock::given(method("GET"))
            .and(path_regex("^/_matrix/client/v3/devices/[^/]+$"))
            .respond_with(move |_request: &Request| {
                if device_issued.load(Ordering::SeqCst) {
                    ResponseTemplate::new(200).set_body_json(json!({"device_id":"fixture"}))
                } else {
                    ResponseTemplate::new(404).set_body_json(json!({"errcode":"M_NOT_FOUND"}))
                }
            })
            .mount(&server)
            .await;
        let peer = server
            .client_builder()
            .unlogged()
            .on_builder(|builder| {
                builder
                    .homeserver_url(accepted_local_url(&server))
                    .http_client(tls.http.clone())
            })
            .build()
            .await;
        let mut session = matrix_sdk::test_utils::client::oauth::mock_session(
            matrix_sdk::authentication::SessionTokens {
                access_token: "synthetic-peer".into(),
                refresh_token: None,
            },
        );
        session.user.meta.user_id = owned_user_id!("@alice:example.org");
        session.user.meta.device_id = owned_device_id!("PEER");
        peer.restore_session(session).await?;
        peer.encryption().bootstrap_cross_signing(None).await?;
        Ok(Self {
            context,
            server,
            tls,
            peer,
            token_requested: Arc::new(AtomicBool::new(false)),
            issued,
            interrupted_rendezvous,
        })
    }

    pub(super) async fn pause_peer(&self) -> anyhow::Result<()> {
        self.peer
            .encryption()
            .wait_for_e2ee_initialization_tasks()
            .await;
        self.peer.pause().await?;
        Ok(())
    }

    pub(super) fn start(&self) -> anyhow::Result<QrLogin> {
        Ok(self
            .context
            .manager
            .begin_qr_login(&accepted_local_url(&self.server))?)
    }

    pub(super) async fn tokens(&self, delay: Duration) {
        let issued = self.issued.clone();
        let requested = self.token_requested.clone();
        Mock::given(method("POST")).and(path("/token"))
            .respond_with(move |_request: &Request| {
                requested.store(true, Ordering::SeqCst);
                issued.store(true, Ordering::SeqCst);
                ResponseTemplate::new(200).set_delay(delay).set_body_json(json!({
                    "access_token":"synthetic-access", "refresh_token":"synthetic-refresh", "token_type":"Bearer"
                }))
            }).expect(1).mount(&self.server).await;
    }

    pub(super) async fn revoke(&self, status: u16, count: u64) {
        Mock::given(method("POST"))
            .and(path("/revoke"))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({})))
            .expect(count)
            .mount(&self.server)
            .await;
    }

    /// Both ends use SDK protocol/cryptography; this helper only acts as a user
    /// entering the peer's check code and approving its authorization prompt.
    pub(super) async fn grant(&self, login: &QrLogin, wrong_code: bool) -> anyhow::Result<()> {
        let mut status = login.subscribe();
        let bytes = loop {
            match status.borrow_and_update().clone() {
                QrLoginProgress::ShowingQr { bytes } => break bytes,
                QrLoginProgress::Finished { outcome } => {
                    anyhow::bail!("login ended before QR: {outcome:?}")
                }
                _ => {}
            }
            status.changed().await?;
        };
        let qr = QrCodeData::from_bytes(&bytes)?;
        let oauth = self.peer.oauth();
        let grant = oauth
            .grant_login_with_qr_code()
            .device_creation_timeout(Duration::from_secs(10))
            .scan(&qr);
        let mut updates = grant.subscribe_to_progress();
        let future = std::future::IntoFuture::into_future(grant);
        tokio::pin!(future);
        loop {
            tokio::select! {
                result = &mut future => return result.map_err(Into::into),
                Some(update) = updates.next() => match update {
                    GrantLoginProgress::EstablishingSecureChannel(progress) => {
                        wait_for(&mut status, |p| matches!(p, QrLoginProgress::ConfirmCode)).await?;
                        let code = progress.check_code;
                        login.submit_check_code(if wrong_code { (code + 1) % 100 } else { code }).await?;
                    }
                    GrantLoginProgress::WaitingForAuth { continuation_sender, .. } => {
                        continuation_sender.confirm().await?;
                    }
                    _ => {}
                }
            }
        }
    }
}

pub(super) async fn wait_for(
    status: &mut watch::Receiver<QrLoginProgress>,
    predicate: impl Fn(&QrLoginProgress) -> bool,
) -> anyhow::Result<()> {
    loop {
        let value = status.borrow_and_update().clone();
        if predicate(&value) {
            return Ok(());
        }
        if let QrLoginProgress::Finished { outcome } = value {
            anyhow::bail!("unexpected completion: {outcome:?}");
        }
        status.changed().await?;
    }
}

async fn key_server(server: &MatrixMockServer) {
    let devices = Arc::new(Mutex::new(serde_json::Map::new()));
    let signing = Arc::new(Mutex::new(json!({})));
    let uploaded = devices.clone();
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/upload"))
        .respond_with(move |request: &Request| {
            let body: Value = serde_json::from_slice(&request.body).expect("SDK upload JSON");
            if let Some(device) = body.get("device_keys") {
                uploaded.lock().insert(
                    device["device_id"].as_str().expect("device ID").to_owned(),
                    device.clone(),
                );
            }
            ResponseTemplate::new(200)
                .set_body_json(json!({"one_time_key_counts":{"signed_curve25519":50}}))
        })
        .mount(server)
        .await;
    let uploaded = signing.clone();
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/device_signing/upload"))
        .respond_with(move |request: &Request| {
            *uploaded.lock() = serde_json::from_slice(&request.body).expect("SDK signing JSON");
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .mount(server)
        .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/signatures/upload"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"failures":{}})))
        .mount(server)
        .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/query"))
        .respond_with(move |_request: &Request| {
            let keys = signing.lock();
            let mut response = json!({"device_keys":{USER:devices.lock().clone()},"failures":{}});
            for (source, target) in [
                ("master_key", "master_keys"),
                ("self_signing_key", "self_signing_keys"),
                ("user_signing_key", "user_signing_keys"),
            ] {
                if let Some(key) = keys.get(source) {
                    response[target] = json!({USER:key});
                }
            }
            ResponseTemplate::new(200).set_body_json(response)
        })
        .mount(server)
        .await;
}

/// Opaque HTTP relay only; all message formats and encryption remain in SDK.
async fn relay(
    server: &MatrixMockServer,
    interrupted: Arc<Mutex<Option<matrix_sdk::ruma::time::SystemTime>>>,
) {
    type Sessions = Arc<Mutex<HashMap<String, (u64, Vec<u8>)>>>;
    let sessions: Sessions = Arc::default();
    let base = server.uri();
    let created = sessions.clone();
    Mock::given(method("POST"))
        .and(path(
            "/_matrix/client/unstable/org.matrix.msc4108/rendezvous",
        ))
        .respond_with(move |_request: &Request| {
            let id = uuid::Uuid::new_v4().to_string();
            let path = format!("/rendezvous/{id}");
            created.lock().insert(path.clone(), (1, Vec::new()));
            ResponseTemplate::new(200)
                .append_header("etag", "1")
                .append_header("expires", "Wed, 11 Nov 2037 12:00:00 GMT")
                .append_header("last-modified", "Wed, 11 Nov 2026 12:00:00 GMT")
                .set_body_json(json!({"url":format!("{base}{path}")}))
        })
        .mount(server)
        .await;
    let stored = sessions.clone();
    Mock::given(method("PUT"))
        .and(path_regex("^/rendezvous/"))
        .respond_with(move |request: &Request| {
            let mut sessions = stored.lock();
            let (etag, content) = sessions
                .get_mut(request.url.path())
                .expect("session exists");
            *etag += 1;
            *content = request.body.clone();
            ResponseTemplate::new(200).append_header("etag", etag.to_string())
        })
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex("^/rendezvous/"))
        .respond_with(move |request: &Request| {
            let sessions = sessions.lock();
            let (etag, content) = sessions.get(request.url.path()).expect("session exists");
            if let Some(expires) = *interrupted.lock() {
                return ResponseTemplate::new(304)
                    .append_header("etag", etag.to_string())
                    .append_header(
                        "expires",
                        matrix_sdk::ruma::http_headers::system_time_to_http_date(&expires)
                            .expect("fixture expiry"),
                    )
                    .append_header("last-modified", "Wed, 11 Nov 2026 12:00:00 GMT");
            }
            let unchanged = request
                .headers
                .get("if-none-match")
                .is_some_and(|v| v.as_bytes() == etag.to_string().as_bytes());
            let response = ResponseTemplate::new(if unchanged { 304 } else { 200 })
                .append_header("etag", etag.to_string())
                .append_header("expires", "Wed, 11 Nov 2037 12:00:00 GMT")
                .append_header("last-modified", "Wed, 11 Nov 2026 12:00:00 GMT");
            if unchanged {
                response
            } else {
                response.set_body_raw(content.clone(), "text/plain")
            }
        })
        .mount(server)
        .await;
}
