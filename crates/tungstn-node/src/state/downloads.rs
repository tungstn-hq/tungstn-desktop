//! Detached media download task registry owned by `AppState`.
//!
//! Tracks active and queued streaming downloads, enforces the aggregate
//! active+queued cap synchronously before spawning, emits throttled progress
//! and reliable terminal completion frames directly onto the shared stdout
//! writer channel (strict FIFO ordering), and cancels + joins all tasks on
//! sidecar shutdown before releasing the stdout channel sender.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use tokio::{sync::mpsc, task::JoinHandle};
use tokio_util::sync::CancellationToken;
use tungstn_core::{
    client::MediaHandle,
    event_bus::AppEvent,
    media_download::{DownloadProgressCallback, MAX_TOTAL_DOWNLOADS, MediaDownloadRequest},
};
use tungstn_ipc_types::{
    CommandErrorCode, MediaDownloadErrorCode, MediaDownloadFinished, MediaDownloadOutcome,
    MediaDownloadProgress,
};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{CommandError, ErrorKind, Result};

pub(crate) struct StartDownloadParams {
    pub download_id: Uuid,
    pub client_id: String,
    pub media: MediaHandle,
    pub source_json: Zeroizing<String>,
    pub staging_dir: PathBuf,
    pub max_bytes: Option<u64>,
    pub resume_key: Option<String>,
    pub discard_partial: bool,
}

struct DownloadEntry {
    client_id: String,
    resume_key: Option<String>,
    cancel: CancellationToken,
    join: JoinHandle<()>,
}

#[derive(Default)]
struct RegistryInner {
    stdout_tx: Option<mpsc::Sender<String>>,
    closed: bool,
    shutdown: CancellationToken,
    entries: HashMap<Uuid, DownloadEntry>,
}

struct DownloadEntryGuard {
    inner: Arc<Mutex<RegistryInner>>,
    download_id: Uuid,
}

impl Drop for DownloadEntryGuard {
    fn drop(&mut self) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.entries.remove(&self.download_id);
    }
}

#[derive(Default)]
pub(super) struct MediaDownloadRegistry {
    inner: Arc<Mutex<RegistryInner>>,
}

impl MediaDownloadRegistry {
    pub(super) fn attach_stdout(&self, tx: mpsc::Sender<String>) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.stdout_tx = Some(tx);
    }

    pub(super) fn start(&self, params: StartDownloadParams) -> Result<String> {
        let StartDownloadParams {
            download_id,
            client_id,
            media,
            source_json,
            staging_dir,
            max_bytes,
            resume_key,
            discard_partial,
        } = params;
        let runtime = tokio::runtime::Handle::try_current()
            .map_err(|_| CommandError::new(ErrorKind::Other, "Download runtime unavailable"))?;

        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if inner.closed {
            return Err(
                CommandError::new(ErrorKind::Other, "Media downloads are shutting down")
                    .with_code(CommandErrorCode::MediaDownloadShuttingDown),
            );
        }
        let Some(stdout_tx) = inner.stdout_tx.clone() else {
            return Err(CommandError::new(
                ErrorKind::Other,
                "Download event channel is not attached",
            ));
        };
        if inner.entries.contains_key(&download_id) {
            return Err(CommandError::invalid_arguments(
                "Media download ID is already active",
            ));
        }
        if inner.entries.len() >= MAX_TOTAL_DOWNLOADS {
            return Err(
                CommandError::new(ErrorKind::Other, "Too many downloads in progress.")
                    .with_code(CommandErrorCode::TooManyConcurrentDownloads),
            );
        }

        let download_id_str = download_id.hyphenated().to_string();
        let cancel = CancellationToken::new();
        let task_cancel = cancel.clone();
        let task_shutdown = inner.shutdown.clone();
        let guard = DownloadEntryGuard {
            inner: Arc::clone(&self.inner),
            download_id,
        };
        let task_download_id = download_id_str.clone();
        let entry_client_id = client_id.clone();
        let entry_resume_key = resume_key.clone();

        let join = runtime.spawn(async move {
            let _guard = guard;

            let progress_tx = stdout_tx.clone();
            let progress_download_id = task_download_id.clone();
            let progress_client_id = client_id.clone();
            let progress: DownloadProgressCallback =
                Arc::new(move |phase, bytes_received, total_bytes| {
                    let event = AppEvent::MediaDownloadProgress(MediaDownloadProgress {
                        download_id: progress_download_id.clone(),
                        client_id: progress_client_id.clone(),
                        phase,
                        bytes_received,
                        total_bytes,
                    });
                    if let Ok(line) = crate::event_bridge::serialize_event_line(&event) {
                        let _ = progress_tx.try_send(line);
                    }
                });

            let request = MediaDownloadRequest {
                download_id,
                client_id: client_id.clone(),
                source_json,
                staging_dir,
                max_bytes,
                resume_key,
                discard_partial,
                cancel: task_cancel,
                shutdown: task_shutdown,
                progress: Some(progress),
            };

            let outcome = match media.download_to_staged_file(request).await {
                Ok(completed) => MediaDownloadOutcome::Completed {
                    staged_filename: completed.staged_filename,
                    size: completed.size,
                    sha256: completed.sha256,
                    content_type: completed.content_type,
                },
                Err(failure) if failure.code == MediaDownloadErrorCode::Cancelled => {
                    MediaDownloadOutcome::Cancelled
                }
                Err(failure) => MediaDownloadOutcome::Failed {
                    code: failure.code,
                    message: failure.message,
                    retry_after_ms: failure.retry_after_ms,
                    resumable: failure.resumable,
                    bytes_received: failure.bytes_received,
                    total_bytes: failure.total_bytes,
                },
            };

            let finished = AppEvent::MediaDownloadFinished(MediaDownloadFinished {
                download_id: task_download_id,
                client_id,
                outcome,
            });
            if let Ok(line) = crate::event_bridge::serialize_event_line(&finished) {
                let _ = stdout_tx.send(line).await;
            }
        });

        inner.entries.insert(
            download_id,
            DownloadEntry {
                client_id: entry_client_id,
                resume_key: entry_resume_key,
                cancel,
                join,
            },
        );

        Ok(download_id_str)
    }

    pub(super) fn cancel(&self, raw_id: &str) {
        let Ok(download_id) = Uuid::try_parse(raw_id) else {
            return;
        };
        if download_id.hyphenated().to_string() != raw_id {
            return;
        }
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(entry) = inner.entries.get(&download_id) {
            entry.cancel.cancel();
        }
    }

    pub(super) fn cancel_for_resume_key(&self, client_id: &str, resume_key: &str) {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for entry in inner.entries.values() {
            if entry.client_id == client_id && entry.resume_key.as_deref() == Some(resume_key) {
                entry.cancel.cancel();
            }
        }
    }

    pub(super) fn cancel_for_client(&self, client_id: &str) -> Vec<String> {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut keys = Vec::new();
        for entry in inner.entries.values() {
            if entry.client_id == client_id {
                entry.cancel.cancel();
                if let Some(ref key) = entry.resume_key {
                    keys.push(key.clone());
                }
            }
        }
        keys
    }

    pub(super) async fn shutdown(&self) {
        let (shutdown_token, handles): (CancellationToken, Vec<JoinHandle<()>>) = {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            inner.closed = true;
            let shutdown_token = inner.shutdown.clone();
            let drained = std::mem::take(&mut inner.entries);
            let handles = drained.into_values().map(|entry| entry.join).collect();
            (shutdown_token, handles)
        };

        shutdown_token.cancel();
        for handle in handles {
            let _ = handle.await;
        }

        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.stdout_tx = None;
    }

    #[cfg(test)]
    pub(super) fn active_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entries
            .len()
    }
}

impl Drop for MediaDownloadRegistry {
    fn drop(&mut self) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.closed = true;
        inner.shutdown.cancel();
        inner.stdout_tx = None;
    }
}

impl super::AppState {
    pub(crate) fn attach_download_stdout(&self, tx: mpsc::Sender<String>) {
        self.downloads.attach_stdout(tx);
    }

    pub(crate) fn start_media_download(&self, params: StartDownloadParams) -> Result<String> {
        self.downloads.start(params)
    }

    pub(crate) fn cancel_download(&self, download_id: &str) {
        self.downloads.cancel(download_id);
    }

    pub(crate) fn cancel_downloads_for_resume_key(&self, client_id: &str, resume_key: &str) {
        self.downloads.cancel_for_resume_key(client_id, resume_key);
    }

    pub(crate) fn cancel_downloads_for_client(&self, client_id: &str) -> Vec<String> {
        self.downloads.cancel_for_client(client_id)
    }

    pub(crate) async fn shutdown_downloads(&self) {
        self.downloads.shutdown().await;
    }

    #[cfg(test)]
    pub(crate) fn active_download_count(&self) -> usize {
        self.downloads.active_count()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use matrix_sdk::test_utils::mocks::MatrixMockServer;
    use serde_json::{Value, json};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::sync::mpsc;
    use tokio::time::timeout;
    use tungstn_core::App;
    use tungstn_ipc_types::LoginResult;
    use uuid::Uuid;

    use crate::dispatcher::dispatch;
    use crate::state::AppState;

    async fn setup_state_with_login(
        homeserver_url: &str,
        staging_dir: Option<std::path::PathBuf>,
    ) -> (
        Arc<AppState>,
        String,
        std::path::PathBuf,
        mpsc::Receiver<String>,
    ) {
        let data_dir =
            std::env::temp_dir().join(format!("tungstn-node-dl-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        let app = App::new(data_dir.clone()).expect("init app");
        let mut state = AppState::new_for_test(app);
        if let Some(dir) = staging_dir {
            state = state.with_download_staging_dir(dir);
        }
        let state = Arc::new(state);
        let (tx, rx) = mpsc::channel::<String>(128);
        state.attach_download_stdout(tx);

        let client_id = match state
            .app
            .clients()
            .login_password(homeserver_url, "alice", "password")
            .await
            .expect("mock login should succeed")
        {
            LoginResult::Success { client_id } => client_id,
            other => panic!("unexpected login result: {other:?}"),
        };
        (state, client_id, data_dir, rx)
    }

    async fn respond_matrix_auth_request(socket: &mut tokio::net::TcpStream, req: &str) -> bool {
        let body = if req.contains("/_matrix/client/versions") {
            Some(r#"{"versions":["v1.11"]}"#)
        } else if req.contains("/_matrix/client/v3/login") {
            Some(
                r#"{"user_id":"@alice:example.org","access_token":"test-token","device_id":"TESTDEV"}"#,
            )
        } else if req.contains("/_matrix/client/v3/keys/upload") {
            Some(r#"{"one_time_key_counts":{"signed_curve25519":50}}"#)
        } else if req.contains("/_matrix/client/v3/keys/query") {
            Some(r#"{"device_keys":{}}"#)
        } else if req.contains("/_matrix/client/v3/logout")
            || req.contains("/.well-known/matrix/client")
        {
            Some(r#"{}"#)
        } else {
            None
        };
        if let Some(body) = body {
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = socket.write_all(resp.as_bytes()).await;
            return true;
        }
        false
    }

    #[tokio::test]
    async fn start_media_download_validates_uuid_staging_dir_and_emits_fifo_progress_before_finished()
     {
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        let server = MatrixMockServer::new().await;
        server.mock_versions().ok().mount().await;
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/login"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "user_id": "@alice:example.org",
                "access_token": "test-token",
                "device_id": "TESTDEV"
            })))
            .mount(server.server())
            .await;
        server.mock_upload_keys().ok().mount().await;
        server.mock_query_keys().ok().mount().await;

        let payload = vec![0x5Au8; 192 * 1024];
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/item1"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "application/octet-stream")
                    .set_body_bytes(payload.clone()),
            )
            .expect(1)
            .mount(server.server())
            .await;

        let homeserver =
            tungstn_core::testing::loopback_fixture::endpoint(*server.server().address(), false);

        // Missing staging directory is rejected cleanly.
        let (no_staging_state, no_staging_client_id, no_staging_dir, _no_staging_rx) =
            setup_state_with_login(&homeserver, None).await;
        let missing_err = dispatch(
            &no_staging_state,
            "start_media_download",
            json!({
                "downloadId": Uuid::new_v4().hyphenated().to_string(),
                "clientId": no_staging_client_id,
                "sourceJson": "\"mxc://example.org/item1\""
            }),
        )
        .await
        .expect_err("missing staging dir must fail");
        assert!(matches!(
            missing_err.kind,
            tungstn_ipc_types::ErrorKind::Storage
        ));
        no_staging_state.shutdown_downloads().await;
        drop(no_staging_state);
        let _ = std::fs::remove_dir_all(&no_staging_dir);

        let staging_dir =
            std::env::temp_dir().join(format!("tungstn-node-dl-staging-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&staging_dir).expect("create staging dir");
        let (state, client_id, data_dir, mut rx) =
            setup_state_with_login(&homeserver, Some(staging_dir.clone())).await;

        // Reject invalid / uppercase UUIDs.
        for bad_id in [
            "",
            "not-a-uuid",
            &Uuid::new_v4().hyphenated().to_string().to_uppercase(),
        ] {
            let err = dispatch(
                &state,
                "start_media_download",
                json!({
                    "downloadId": bad_id,
                    "clientId": client_id,
                    "sourceJson": "\"mxc://example.org/item1\""
                }),
            )
            .await
            .expect_err("invalid downloadId must be rejected");
            assert!(matches!(
                err.kind,
                tungstn_ipc_types::ErrorKind::InvalidArguments
            ));
        }

        // Valid download emits progress frames strictly before MediaDownloadFinished.
        let download_id = Uuid::new_v4().hyphenated().to_string();
        let response = dispatch(
            &state,
            "start_media_download",
            json!({
                "downloadId": download_id,
                "clientId": client_id,
                "sourceJson": "\"mxc://example.org/item1\""
            }),
        )
        .await
        .expect("start_media_download should succeed");
        assert_eq!(response, json!({ "downloadId": download_id }));

        let mut events = Vec::new();
        loop {
            let line = timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("receive stdout line")
                .expect("stdout open");
            let value: Value = serde_json::from_str(&line).expect("parse JSON line");
            let is_finished = value["payload"]["domain"] == "MediaDownloadFinished";
            events.push(value);
            if is_finished {
                break;
            }
        }

        assert!(
            events.len() >= 2,
            "expected at least one progress event before finished, got {events:?}"
        );
        for progress in &events[..events.len() - 1] {
            assert_eq!(progress["type"], "event");
            assert_eq!(progress["payload"]["domain"], "MediaDownloadProgress");
            assert_eq!(progress["payload"]["payload"]["downloadId"], download_id);
        }
        let finished = events.last().expect("finished event");
        assert_eq!(finished["type"], "event");
        assert_eq!(finished["payload"]["domain"], "MediaDownloadFinished");
        assert_eq!(
            finished["payload"]["payload"]["outcome"]["status"],
            "completed"
        );
        assert_eq!(
            finished["payload"]["payload"]["outcome"]["stagedFilename"],
            format!("{download_id}.verified")
        );
        assert_eq!(
            finished["payload"]["payload"]["outcome"]["size"],
            payload.len() as u64
        );

        // Give the spawned task a tick to drop its RAII guard after tx.send().await.
        for _ in 0..20 {
            if state.active_download_count() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(state.active_download_count(), 0);
        // No trailing progress events may arrive after MediaDownloadFinished.
        assert!(rx.try_recv().is_err());

        state.shutdown_downloads().await;
        drop(state);
        let _ = std::fs::remove_dir_all(&staging_dir);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[tokio::test]
    async fn shutdown_downloads_cancels_inflight_and_releases_stdout_without_deadlock() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let homeserver = tungstn_core::testing::loopback_fixture::endpoint(
            listener.local_addr().expect("addr"),
            false,
        );

        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if respond_matrix_auth_request(&mut socket, &req).await {
                        return;
                    }
                    // Send headers for a 10 MiB body and stall forever.
                    let _ = socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10485760\r\n\r\nhello")
                        .await;
                    tokio::time::sleep(Duration::from_secs(60)).await;
                });
            }
        });

        let staging_dir = std::env::temp_dir().join(format!(
            "tungstn-node-dl-shutdown-staging-{}",
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&staging_dir).expect("create staging dir");
        let (state, client_id, data_dir, mut rx) =
            setup_state_with_login(&homeserver, Some(staging_dir.clone())).await;

        let download_id = Uuid::new_v4().hyphenated().to_string();
        dispatch(
            &state,
            "start_media_download",
            json!({
                "downloadId": download_id,
                "clientId": client_id,
                "sourceJson": "\"mxc://example.org/stalled\""
            }),
        )
        .await
        .expect("start stalled download");

        // Wait until the download enters Downloading phase so the socket and writer are active.
        loop {
            let line = timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("wait for downloading progress")
                .expect("stdout open");
            let val: Value = serde_json::from_str(&line).expect("parse event");
            if val["payload"]["domain"] == "MediaDownloadProgress"
                && val["payload"]["payload"]["phase"] == "downloading"
            {
                break;
            }
        }

        // Emulate main() shutdown: call shutdown_downloads() while `state` stays alive!
        // Because shutdown_downloads cancels, joins, and clears `stdout_tx`, draining `rx`
        // MUST hit EOF (None) promptly even though `state: Arc<AppState>` is still alive.
        let drain_task = tokio::spawn(async move {
            let mut saw_cancelled = false;
            while let Some(line) = rx.recv().await {
                let val: Value = serde_json::from_str(&line).expect("parse line");
                if val["payload"]["domain"] == "MediaDownloadFinished"
                    && val["payload"]["payload"]["outcome"]["status"] == "cancelled"
                {
                    saw_cancelled = true;
                }
            }
            saw_cancelled
        });

        timeout(Duration::from_secs(5), state.shutdown_downloads())
            .await
            .expect("shutdown_downloads must finish promptly");
        let saw_cancelled = timeout(Duration::from_secs(5), drain_task)
            .await
            .expect("stdout_writer must not deadlock while AppState is alive")
            .expect("drain task join");
        assert!(
            saw_cancelled,
            "expected cancelled finished event on shutdown"
        );
        assert_eq!(state.active_download_count(), 0);
        assert_eq!(
            std::fs::read_dir(&staging_dir)
                .expect("read staging dir")
                .count(),
            0
        );

        server_task.abort();
        drop(state);
        let _ = std::fs::remove_dir_all(&staging_dir);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[tokio::test]
    async fn registry_enforces_16_total_active_and_queued_download_cap() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let homeserver = tungstn_core::testing::loopback_fixture::endpoint(
            listener.local_addr().expect("addr"),
            false,
        );

        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if respond_matrix_auth_request(&mut socket, &req).await {
                        return;
                    }
                    let _ = socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\n\r\n")
                        .await;
                    tokio::time::sleep(Duration::from_secs(60)).await;
                });
            }
        });

        let staging_dir =
            std::env::temp_dir().join(format!("tungstn-node-dl-cap-staging-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&staging_dir).expect("create staging dir");
        let (state, client_id, data_dir, _rx) =
            setup_state_with_login(&homeserver, Some(staging_dir.clone())).await;

        for idx in 0..tungstn_core::media_download::MAX_TOTAL_DOWNLOADS {
            dispatch(
                &state,
                "start_media_download",
                json!({
                    "downloadId": Uuid::new_v4().hyphenated().to_string(),
                    "clientId": client_id,
                    "sourceJson": format!("\"mxc://example.org/slow_{idx}\"")
                }),
            )
            .await
            .expect("within 16-download cap");
        }

        let err = dispatch(
            &state,
            "start_media_download",
            json!({
                "downloadId": Uuid::new_v4().hyphenated().to_string(),
                "clientId": client_id,
                "sourceJson": "\"mxc://example.org/slow_17\""
            }),
        )
        .await
        .expect_err("17th download must be rejected synchronously");
        assert!(err.message.contains("Too many downloads"));
        assert_eq!(
            err.code,
            Some(tungstn_ipc_types::CommandErrorCode::TooManyConcurrentDownloads)
        );

        state.shutdown_downloads().await;
        server_task.abort();
        drop(state);
        let _ = std::fs::remove_dir_all(&staging_dir);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[tokio::test]
    async fn interactive_cancel_download_stops_inflight_task_and_is_idempotent() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let homeserver = tungstn_core::testing::loopback_fixture::endpoint(
            listener.local_addr().expect("addr"),
            false,
        );

        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if respond_matrix_auth_request(&mut socket, &req).await {
                        return;
                    }
                    let _ = socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10485760\r\n\r\nchunk")
                        .await;
                    tokio::time::sleep(Duration::from_secs(60)).await;
                });
            }
        });

        let staging_dir =
            std::env::temp_dir().join(format!("tungstn-node-dl-cancel-staging-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&staging_dir).expect("create staging dir");
        let (state, client_id, data_dir, mut rx) =
            setup_state_with_login(&homeserver, Some(staging_dir.clone())).await;

        let download_id = Uuid::new_v4().hyphenated().to_string();
        dispatch(
            &state,
            "start_media_download",
            json!({
                "downloadId": download_id,
                "clientId": client_id,
                "sourceJson": "\"mxc://example.org/cancel_me\""
            }),
        )
        .await
        .expect("start download");

        loop {
            let line = timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("wait for downloading progress")
                .expect("stdout open");
            let val: Value = serde_json::from_str(&line).expect("parse event");
            if val["payload"]["domain"] == "MediaDownloadProgress"
                && val["payload"]["payload"]["phase"] == "downloading"
            {
                break;
            }
        }

        // Idempotent no-ops for invalid or unknown IDs, then cancel the active ID twice.
        state.cancel_download("not-a-uuid");
        state.cancel_download(&Uuid::new_v4().hyphenated().to_string());
        state.cancel_download(&download_id);
        state.cancel_download(&download_id);

        let finished = loop {
            let line = timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("wait for cancelled finished")
                .expect("stdout open");
            let val: Value = serde_json::from_str(&line).expect("parse event");
            if val["payload"]["domain"] == "MediaDownloadFinished" {
                break val;
            }
        };
        assert_eq!(finished["payload"]["payload"]["downloadId"], download_id);
        assert_eq!(
            finished["payload"]["payload"]["outcome"]["status"],
            "cancelled"
        );
        assert_eq!(
            std::fs::read_dir(&staging_dir)
                .expect("read staging dir")
                .count(),
            0
        );

        state.shutdown_downloads().await;
        server_task.abort();
        drop(state);
        let _ = std::fs::remove_dir_all(&staging_dir);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[tokio::test]
    async fn resumable_download_commands_list_discard_purge_and_shutdown_retention() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        const TOTAL: usize = 64 * 1024;
        const SPLIT: usize = 20_000;
        let payload: Vec<u8> = (0..TOTAL).map(|i| ((i * 19 + 5) % 251) as u8).collect();
        let payload_srv = payload.clone();
        let resume_attempt = Arc::new(AtomicUsize::new(0));
        let resume_attempt_srv = Arc::clone(&resume_attempt);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let homeserver = tungstn_core::testing::loopback_fixture::endpoint(
            listener.local_addr().expect("addr"),
            false,
        );

        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let data = payload_srv.clone();
                let att = Arc::clone(&resume_attempt_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if respond_matrix_auth_request(&mut socket, &req).await {
                        return;
                    }
                    if req.contains("/resumable_item") {
                        let idx = att.fetch_add(1, Ordering::AcqRel);
                        if idx == 0 {
                            let hdr = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {TOTAL}\r\nETag: \"node-v1\"\r\nConnection: close\r\n\r\n"
                            );
                            let _ = socket.write_all(hdr.as_bytes()).await;
                            let _ = socket.write_all(&data[..SPLIT]).await;
                            let _ = socket.shutdown().await;
                        } else {
                            let rem = &data[SPLIT..];
                            let hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Range: bytes {SPLIT}-{}/{TOTAL}\r\nContent-Length: {}\r\nETag: \"node-v1\"\r\nConnection: close\r\n\r\n",
                                TOTAL - 1,
                                rem.len()
                            );
                            let _ = socket.write_all(hdr.as_bytes()).await;
                            let _ = socket.write_all(rem).await;
                            let _ = socket.shutdown().await;
                        }
                    } else if req.contains("/stall_for_shutdown") {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\nETag: \"shut-v1\"\r\n\r\n",
                            )
                            .await;
                        let _ = socket.write_all(&vec![0x44u8; 4096]).await;
                        tokio::time::sleep(Duration::from_secs(60)).await;
                    }
                });
            }
        });

        let staging_dir = std::env::temp_dir().join(format!(
            "tungstn-node-dl-resumable-staging-{}",
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&staging_dir).expect("create staging dir");
        let (state, client_id, data_dir, mut rx) =
            setup_state_with_login(&homeserver, Some(staging_dir.clone())).await;

        // Invalid resumeKey is rejected with InvalidArguments.
        for bad_key in ["", "short", &"A".repeat(64), &"g".repeat(64)] {
            let err = dispatch(
                &state,
                "start_media_download",
                json!({
                    "downloadId": Uuid::new_v4().hyphenated().to_string(),
                    "clientId": client_id,
                    "sourceJson": "\"mxc://example.org/resumable_item\"",
                    "resumeKey": bad_key
                }),
            )
            .await
            .expect_err("invalid resumeKey must be rejected");
            assert!(matches!(
                err.kind,
                tungstn_ipc_types::ErrorKind::InvalidArguments
            ));
        }

        let resume_key = "a".repeat(64);
        let dl1 = Uuid::new_v4().hyphenated().to_string();
        dispatch(
            &state,
            "start_media_download",
            json!({
                "downloadId": dl1,
                "clientId": client_id,
                "sourceJson": "\"mxc://example.org/resumable_item\"",
                "resumeKey": resume_key
            }),
        )
        .await
        .expect("start resumable attempt 1");

        let finished1 = loop {
            let line = timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("receive attempt 1 event")
                .expect("stdout open");
            let val: Value = serde_json::from_str(&line).expect("parse line");
            if val["payload"]["domain"] == "MediaDownloadFinished" {
                break val;
            }
        };
        assert_eq!(finished1["payload"]["payload"]["downloadId"], dl1);
        assert_eq!(
            finished1["payload"]["payload"]["outcome"]["status"],
            "failed"
        );
        assert_eq!(
            finished1["payload"]["payload"]["outcome"]["code"],
            "network"
        );
        assert_eq!(
            finished1["payload"]["payload"]["outcome"]["resumable"],
            true
        );
        assert_eq!(
            finished1["payload"]["payload"]["outcome"]["bytesReceived"],
            SPLIT as u64
        );
        assert_eq!(
            finished1["payload"]["payload"]["outcome"]["totalBytes"],
            TOTAL as u64
        );

        // list_resumable_media_downloads returns the saved partial.
        let listed = dispatch(
            &state,
            "list_resumable_media_downloads",
            json!({ "clientId": client_id }),
        )
        .await
        .expect("list_resumable_media_downloads");
        let list_arr = listed.as_array().expect("array");
        assert_eq!(list_arr.len(), 1);
        assert_eq!(list_arr[0]["resumeKey"], resume_key);
        assert_eq!(list_arr[0]["bytesReceived"], SPLIT as u64);
        assert_eq!(list_arr[0]["totalBytes"], TOTAL as u64);
        assert!(list_arr[0]["updatedAtMs"].as_u64().is_some());

        // Attempt 2 resumes and completes!
        let dl2 = Uuid::new_v4().hyphenated().to_string();
        dispatch(
            &state,
            "start_media_download",
            json!({
                "downloadId": dl2,
                "clientId": client_id,
                "sourceJson": "\"mxc://example.org/resumable_item\"",
                "resumeKey": resume_key
            }),
        )
        .await
        .expect("start resumable attempt 2");

        let finished2 = loop {
            let line = timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("receive attempt 2 event")
                .expect("stdout open");
            let val: Value = serde_json::from_str(&line).expect("parse line");
            if val["payload"]["domain"] == "MediaDownloadFinished" {
                break val;
            }
        };
        assert_eq!(
            finished2["payload"]["payload"]["outcome"]["status"],
            "completed"
        );
        assert_eq!(
            finished2["payload"]["payload"]["outcome"]["size"],
            TOTAL as u64
        );

        // Seed two partials for client_id and one for another account to test discard & purge.
        let seed = |key: &str, owner: &str| {
            std::fs::write(
                staging_dir.join(format!("tungstn-res-{key}.part")),
                b"12345",
            )
            .expect("write part");
            let meta = json!({
                "version": 1,
                "resumeKey": key,
                "clientId": owner,
                "sourceHash": "c".repeat(64),
                "encrypted": false,
                "bytesWritten": 5,
                "totalBytes": 100,
                "etag": "\"tag\"",
                "lastModified": null,
                "contentType": null,
                "updatedAtMs": 4_000_000_000_000u64
            });
            std::fs::write(
                staging_dir.join(format!("tungstn-res-{key}.meta.json")),
                serde_json::to_vec(&meta).expect("encode"),
            )
            .expect("write meta");
        };
        let k1 = "1".repeat(64);
        let k2 = "2".repeat(64);
        let k_other = "3".repeat(64);
        seed(&k1, &client_id);
        seed(&k2, &client_id);
        seed(&k_other, "other-account");

        // Invalid resumeKey rejected by discard_resumable_media_download.
        let bad_discard = dispatch(
            &state,
            "discard_resumable_media_download",
            json!({ "clientId": client_id, "resumeKey": "not-hex" }),
        )
        .await
        .expect_err("invalid key must fail");
        assert!(matches!(
            bad_discard.kind,
            tungstn_ipc_types::ErrorKind::InvalidArguments
        ));

        // Cross-account discard returns removed: false without deleting.
        let cross = dispatch(
            &state,
            "discard_resumable_media_download",
            json!({ "clientId": client_id, "resumeKey": k_other }),
        )
        .await
        .expect("cross discard");
        assert_eq!(cross, json!({ "removed": false }));

        // Own discard removes k1.
        let disc = dispatch(
            &state,
            "discard_resumable_media_download",
            json!({ "clientId": client_id, "resumeKey": k1 }),
        )
        .await
        .expect("own discard");
        assert_eq!(disc, json!({ "removed": true }));

        // Purge removes remaining k2 for client_id and leaves other-account intact.
        let purged = dispatch(
            &state,
            "purge_account_download_partials",
            json!({ "clientId": client_id }),
        )
        .await
        .expect("purge account partials");
        assert_eq!(purged, json!({ "removedCount": 1 }));
        assert!(
            staging_dir
                .join(format!("tungstn-res-{k_other}.part"))
                .exists()
        );

        // Resumable download active during shutdown_downloads() flushes & retains partial.
        let shut_key = "4".repeat(64);
        let dl_shut = Uuid::new_v4().hyphenated().to_string();
        dispatch(
            &state,
            "start_media_download",
            json!({
                "downloadId": dl_shut,
                "clientId": client_id,
                "sourceJson": "\"mxc://example.org/stall_for_shutdown\"",
                "resumeKey": shut_key
            }),
        )
        .await
        .expect("start stalled resumable download");

        loop {
            let line = timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("wait for downloading progress")
                .expect("stdout open");
            let val: Value = serde_json::from_str(&line).expect("parse line");
            if val["payload"]["domain"] == "MediaDownloadProgress"
                && val["payload"]["payload"]["phase"] == "downloading"
            {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(80)).await;

        let drain_task = tokio::spawn(async move {
            let mut finished_ev = None;
            while let Some(line) = rx.recv().await {
                let val: Value = serde_json::from_str(&line).expect("parse line");
                if val["payload"]["domain"] == "MediaDownloadFinished" {
                    finished_ev = Some(val);
                }
            }
            finished_ev
        });

        timeout(Duration::from_secs(5), state.shutdown_downloads())
            .await
            .expect("shutdown completes promptly");
        let finished_shut = timeout(Duration::from_secs(5), drain_task)
            .await
            .expect("drain completes")
            .expect("join")
            .expect("must emit finished event");
        assert_eq!(
            finished_shut["payload"]["payload"]["outcome"]["status"],
            "failed"
        );
        assert_eq!(
            finished_shut["payload"]["payload"]["outcome"]["resumable"],
            true
        );
        assert_eq!(
            finished_shut["payload"]["payload"]["outcome"]["bytesReceived"],
            4096
        );
        assert!(
            staging_dir
                .join(format!("tungstn-res-{shut_key}.part"))
                .exists()
        );
        assert!(
            staging_dir
                .join(format!("tungstn-res-{shut_key}.meta.json"))
                .exists()
        );

        server_task.abort();
        drop(state);
        let _ = std::fs::remove_dir_all(&staging_dir);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[tokio::test]
    async fn fetch_media_range_command_matches_frozen_wire_contract_and_sanitizes_errors() {
        use base64::{Engine as _, engine::general_purpose};
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{header, method, path},
        };

        let server = MatrixMockServer::new().await;
        server.mock_versions().ok().mount().await;
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/login"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "user_id": "@alice:example.org",
                "access_token": "test-token",
                "device_id": "TESTDEV"
            })))
            .mount(server.server())
            .await;
        server.mock_upload_keys().ok().mount().await;
        server.mock_query_keys().ok().mount().await;

        let chunk = b"range-wire-bytes".to_vec();
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/stream1",
            ))
            .and(header("range", "bytes=10-25"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-type", "video/mp4")
                    .insert_header("content-range", "bytes 10-25/1000")
                    .insert_header("etag", "\"r-etag\"")
                    .insert_header("last-modified", "Wed, 21 Oct 2026 07:28:00 GMT")
                    .set_body_bytes(chunk.clone()),
            )
            .expect(1)
            .mount(server.server())
            .await;

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/missing1",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_string("secret internal path"))
            .expect(1)
            .mount(server.server())
            .await;

        let homeserver =
            tungstn_core::testing::loopback_fixture::endpoint(*server.server().address(), false);
        let (state, client_id, data_dir, _rx) = setup_state_with_login(&homeserver, None).await;

        let res = dispatch(
            &state,
            "fetch_media_range",
            json!({
                "clientId": client_id,
                "url": "mxc://example.org/stream1",
                "start": 10,
                "maxBytes": 16
            }),
        )
        .await
        .expect("fetch_media_range should succeed");

        assert_eq!(
            res,
            json!({
                "status": 206,
                "data": general_purpose::STANDARD.encode(&chunk),
                "mimeType": "video/mp4",
                "start": 10,
                "end": 25,
                "totalSize": 1000,
                "etag": "\"r-etag\"",
                "lastModified": "Wed, 21 Oct 2026 07:28:00 GMT",
                "rangeUnsupported": false
            })
        );

        let err_404 = dispatch(
            &state,
            "fetch_media_range",
            json!({
                "clientId": client_id,
                "url": "mxc://example.org/missing1",
                "start": 0
            }),
        )
        .await
        .expect_err("404 must map cleanly");
        assert_eq!(err_404.http_status_code, Some(404));
        assert!(!err_404.message.contains("secret internal path"));
        assert!(!err_404.message.contains("mxc://"));

        let err_bad_mxc = dispatch(
            &state,
            "fetch_media_range",
            json!({
                "clientId": client_id,
                "url": "https://evil.example/a",
                "start": 0
            }),
        )
        .await
        .expect_err("non-mxc must fail");
        assert!(matches!(
            err_bad_mxc.kind,
            tungstn_ipc_types::ErrorKind::InvalidArguments
        ));

        state.shutdown_downloads().await;
        drop(state);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[tokio::test]
    async fn logout_purges_staged_and_active_partials_without_touching_other_accounts() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let homeserver = tungstn_core::testing::loopback_fixture::endpoint(
            listener.local_addr().expect("addr"),
            false,
        );

        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if respond_matrix_auth_request(&mut socket, &req).await {
                        return;
                    }
                    if req.contains("/stall_during_logout") {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\nETag: \"logout-v1\"\r\n\r\n",
                            )
                            .await;
                        let _ = socket.write_all(&vec![0x33u8; 4096]).await;
                        tokio::time::sleep(Duration::from_secs(60)).await;
                    }
                });
            }
        });

        let staging_dir =
            std::env::temp_dir().join(format!("tungstn-node-dl-logout-staging-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&staging_dir).expect("create staging dir");
        let (state, client_id, data_dir, mut rx) =
            setup_state_with_login(&homeserver, Some(staging_dir.clone())).await;

        let seed = |key: &str, owner: &str| {
            std::fs::write(
                staging_dir.join(format!("tungstn-res-{key}.part")),
                b"partial-bytes",
            )
            .expect("write part");
            let meta = json!({
                "version": 1,
                "resumeKey": key,
                "clientId": owner,
                "sourceHash": "c".repeat(64),
                "encrypted": false,
                "bytesWritten": 13,
                "totalBytes": 1000,
                "etag": "\"tag\"",
                "lastModified": null,
                "contentType": null,
                "updatedAtMs": 4_000_000_000_000u64
            });
            std::fs::write(
                staging_dir.join(format!("tungstn-res-{key}.meta.json")),
                serde_json::to_vec(&meta).expect("encode meta"),
            )
            .expect("write meta");
        };

        let k_own_1 = "a".repeat(64);
        let k_own_2 = "b".repeat(64);
        let k_other = "d".repeat(64);
        let k_active = "e".repeat(64);
        seed(&k_own_1, &client_id);
        seed(&k_own_2, &client_id);
        seed(&k_other, "other-client");

        // Start an active resumable download for `client_id` so we verify logout retires/cancels
        // it and leaves zero `.part` / `.meta.json` residue behind.
        dispatch(
            &state,
            "start_media_download",
            json!({
                "downloadId": Uuid::new_v4().hyphenated().to_string(),
                "clientId": client_id,
                "sourceJson": "\"mxc://example.org/stall_during_logout\"",
                "resumeKey": k_active
            }),
        )
        .await
        .expect("start active resumable download");

        loop {
            let line = timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("wait for downloading progress")
                .expect("stdout open");
            let val: Value = serde_json::from_str(&line).expect("parse line");
            if val["payload"]["domain"] == "MediaDownloadProgress"
                && val["payload"]["payload"]["phase"] == "downloading"
            {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(80)).await;

        dispatch(&state, "logout", json!({ "clientId": client_id }))
            .await
            .expect("logout should succeed");

        for removed in [&k_own_1, &k_own_2, &k_active] {
            assert!(
                !staging_dir
                    .join(format!("tungstn-res-{removed}.part"))
                    .exists(),
                "expected part removed on logout for {removed}"
            );
            assert!(
                !staging_dir
                    .join(format!("tungstn-res-{removed}.meta.json"))
                    .exists(),
                "expected meta removed on logout for {removed}"
            );
        }
        assert!(
            staging_dir
                .join(format!("tungstn-res-{k_other}.part"))
                .exists(),
            "other account's partial must remain untouched"
        );
        assert!(
            staging_dir
                .join(format!("tungstn-res-{k_other}.meta.json"))
                .exists(),
            "other account's metadata must remain untouched"
        );

        state.shutdown_downloads().await;
        server_task.abort();
        drop(state);
        let _ = std::fs::remove_dir_all(&staging_dir);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[tokio::test]
    async fn purge_account_download_partials_holds_all_resume_key_locks_across_purge() {
        let staging_dir = std::env::temp_dir().join(format!(
            "tungstn-node-dl-purge-lock-staging-{}",
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&staging_dir).expect("create staging dir");

        let data_dir =
            std::env::temp_dir().join(format!("tungstn-node-dl-purge-lock-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        let app = App::new(data_dir.clone()).expect("init app");
        let state =
            Arc::new(AppState::new_for_test(app).with_download_staging_dir(staging_dir.clone()));

        let client_id = "lock-test-client".to_owned();
        let seed = |key: &str, owner: &str| {
            std::fs::write(
                staging_dir.join(format!("tungstn-res-{key}.part")),
                b"locked-data",
            )
            .expect("write part");
            let meta = json!({
                "version": 1,
                "resumeKey": key,
                "clientId": owner,
                "sourceHash": "c".repeat(64),
                "encrypted": false,
                "bytesWritten": 11,
                "totalBytes": 100,
                "etag": "\"tag\"",
                "lastModified": null,
                "contentType": null,
                "updatedAtMs": 4_000_000_000_000u64
            });
            std::fs::write(
                staging_dir.join(format!("tungstn-res-{key}.meta.json")),
                serde_json::to_vec(&meta).expect("encode meta"),
            )
            .expect("write meta");
        };

        // Use unique canonical keys unlikely to collide with parallel tests.
        let k1 = format!("{:064x}", 0x1001u64);
        let k2 = format!("{:064x}", 0x1002u64);
        let k_other = format!("{:064x}", 0x1003u64);
        seed(&k1, &client_id);
        seed(&k2, &client_id);
        seed(&k_other, "other-account");

        // Hold k2's lock so purge (which locks in sorted order: k1 then k2) acquires k1 and
        // waits on k2 before running the blocking purge.
        let guard_k2 = tungstn_core::media_download::lock_resume_key(&k2).await;

        let purge_task = tokio::spawn({
            let state = Arc::clone(&state);
            let client_id = client_id.clone();
            async move {
                dispatch(
                    &state,
                    "purge_account_download_partials",
                    json!({ "clientId": client_id }),
                )
                .await
            }
        });

        // Wait until purge_task has acquired k1's lock.
        let mut acquired_k1 = false;
        for _ in 0..50 {
            if timeout(
                Duration::from_millis(20),
                tungstn_core::media_download::lock_resume_key(&k1),
            )
            .await
            .is_err()
            {
                acquired_k1 = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            acquired_k1,
            "purge_account_download_partials must acquire and hold k1's lock while awaiting k2"
        );

        // Confirm k1 remains locked (not dropped inside the acquisition loop) and files are still
        // untouched while k2 is held.
        assert!(
            timeout(
                Duration::from_millis(120),
                tungstn_core::media_download::lock_resume_key(&k1),
            )
            .await
            .is_err(),
            "k1 lock must stay held until purge finishes"
        );
        assert!(staging_dir.join(format!("tungstn-res-{k1}.part")).exists());
        assert!(staging_dir.join(format!("tungstn-res-{k2}.part")).exists());

        // Release k2 so purge runs while holding both k1 and k2, deletes both, and releases locks.
        drop(guard_k2);
        let result = timeout(Duration::from_secs(5), purge_task)
            .await
            .expect("purge finishes promptly after k2 released")
            .expect("join purge")
            .expect("purge succeeds");
        assert_eq!(result, json!({ "removedCount": 2 }));

        assert!(!staging_dir.join(format!("tungstn-res-{k1}.part")).exists());
        assert!(!staging_dir.join(format!("tungstn-res-{k2}.part")).exists());
        assert!(
            staging_dir
                .join(format!("tungstn-res-{k_other}.part"))
                .exists()
        );

        // Both locks must be released once purge returns.
        let _g1 = timeout(
            Duration::from_secs(1),
            tungstn_core::media_download::lock_resume_key(&k1),
        )
        .await
        .expect("k1 lock released");
        let _g2 = timeout(
            Duration::from_secs(1),
            tungstn_core::media_download::lock_resume_key(&k2),
        )
        .await
        .expect("k2 lock released");

        state.shutdown_downloads().await;
        drop(state);
        let _ = std::fs::remove_dir_all(&staging_dir);
        let _ = std::fs::remove_dir_all(&data_dir);
    }
}
