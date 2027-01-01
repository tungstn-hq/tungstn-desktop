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

struct DownloadEntry {
    cancel: CancellationToken,
    join: JoinHandle<()>,
}

#[derive(Default)]
struct RegistryInner {
    stdout_tx: Option<mpsc::Sender<String>>,
    closed: bool,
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

    pub(super) fn start(
        &self,
        download_id: Uuid,
        client_id: String,
        media: MediaHandle,
        source_json: Zeroizing<String>,
        staging_dir: PathBuf,
        max_bytes: Option<u64>,
    ) -> Result<String> {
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
        let guard = DownloadEntryGuard {
            inner: Arc::clone(&self.inner),
            download_id,
        };
        let task_download_id = download_id_str.clone();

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
                source_json,
                staging_dir,
                max_bytes,
                cancel: task_cancel,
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

        inner
            .entries
            .insert(download_id, DownloadEntry { cancel, join });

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

    pub(super) async fn shutdown(&self) {
        let (cancels, handles): (Vec<CancellationToken>, Vec<JoinHandle<()>>) = {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            inner.closed = true;
            let drained = std::mem::take(&mut inner.entries);
            let mut cancels = Vec::with_capacity(drained.len());
            let mut handles = Vec::with_capacity(drained.len());
            for (_, entry) in drained {
                cancels.push(entry.cancel);
                handles.push(entry.join);
            }
            (cancels, handles)
        };

        for cancel in cancels {
            cancel.cancel();
        }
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
        for entry in inner.entries.values() {
            entry.cancel.cancel();
        }
        inner.stdout_tx = None;
    }
}

impl super::AppState {
    pub(crate) fn attach_download_stdout(&self, tx: mpsc::Sender<String>) {
        self.downloads.attach_stdout(tx);
    }

    pub(crate) fn start_media_download(
        &self,
        download_id: Uuid,
        client_id: String,
        media: MediaHandle,
        source_json: Zeroizing<String>,
        staging_dir: PathBuf,
        max_bytes: Option<u64>,
    ) -> Result<String> {
        self.downloads.start(
            download_id,
            client_id,
            media,
            source_json,
            staging_dir,
            max_bytes,
        )
    }

    pub(crate) fn cancel_download(&self, download_id: &str) {
        self.downloads.cancel(download_id);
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
        } else if req.contains("/.well-known/matrix/client") {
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
}
