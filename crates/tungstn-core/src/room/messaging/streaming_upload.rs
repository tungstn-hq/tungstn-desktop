use std::fs::File as StdFile;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use matrix_sdk::ruma::OwnedMxcUri;
use matrix_sdk::ruma::api::MatrixVersion;
use matrix_sdk::ruma::events::room::EncryptedFile;
use matrix_sdk_base::crypto::AttachmentEncryptor;
use serde::Deserialize;
use tempfile::NamedTempFile;
use tokio::io::AsyncReadExt;
use tungstn_ipc_types::events::AttachmentUploadPhase;

use crate::error::{CoreError, Result};
use crate::image_upload::{CancellationToken, PreparationError};

const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const MAX_UPLOAD_RESPONSE_BYTES: usize = 64 * 1024;
const MIN_UPLOAD_TIMEOUT_SECS: u64 = 300;
const MIN_UPLOAD_BYTES_PER_SEC: u64 = 125_000;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(75);

/// Throttled progress callback invoked during streaming attachment uploads.
pub type UploadProgressCallback = Arc<dyn Fn(AttachmentUploadPhase, u64, u64) + Send + Sync>;

/// An open local attachment file ready for streaming upload.
pub struct AttachmentFileUpload {
    pub file: StdFile,
    pub size: u64,
    pub filename: String,
    pub mime_type: String,
    pub temp_dir: Option<PathBuf>,
    pub progress: Option<UploadProgressCallback>,
}

#[derive(Clone, Default)]
pub(super) struct ProgressReporter {
    callback: Option<UploadProgressCallback>,
    last_emitted: Arc<Mutex<Option<(AttachmentUploadPhase, Instant)>>>,
}

impl ProgressReporter {
    pub(super) fn new(callback: Option<UploadProgressCallback>) -> Self {
        Self {
            callback,
            last_emitted: Arc::new(Mutex::new(None)),
        }
    }

    pub(super) fn report(&self, phase: AttachmentUploadPhase, bytes_sent: u64, total_bytes: u64) {
        let Some(callback) = &self.callback else {
            return;
        };
        let now = Instant::now();
        let should_emit = {
            let mut guard = self
                .last_emitted
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let boundary = bytes_sent == 0 || bytes_sent >= total_bytes;
            let emit = match *guard {
                None => true,
                Some((last_phase, _)) if last_phase != phase => true,
                Some((_, last_time))
                    if boundary || now.duration_since(last_time) >= PROGRESS_EMIT_INTERVAL =>
                {
                    true
                }
                _ => false,
            };
            if emit {
                *guard = Some((phase, now));
            }
            emit
        };
        if should_emit {
            callback(phase, bytes_sent.min(total_bytes), total_bytes);
        }
    }
}

#[derive(Deserialize)]
struct CreateContentResponse {
    content_uri: OwnedMxcUri,
}

#[derive(Deserialize)]
struct MatrixErrorPayload {
    errcode: Option<String>,
    error: Option<String>,
    #[serde(default)]
    soft_logout: bool,
}

pub(super) struct EncryptedTempFile {
    pub(super) temp_file: NamedTempFile,
    pub(super) size: u64,
    pub(super) encryption_info: matrix_sdk_base::crypto::MediaEncryptionInfo,
}

pub(super) fn reasonable_upload_timeout(size: u64) -> Duration {
    Duration::from_secs((size / MIN_UPLOAD_BYTES_PER_SEC).max(MIN_UPLOAD_TIMEOUT_SECS))
}

pub(super) async fn ensure_within_homeserver_upload_limit(
    client: &matrix_sdk::Client,
    size: u64,
) -> Result<()> {
    match client.load_or_fetch_max_upload_size().await {
        Ok(limit) => {
            let max_upload_size = u64::from(limit);
            if size > max_upload_size {
                return Err(CoreError::media_too_large(
                    max_upload_size,
                    size,
                    format!(
                        "The provided media is too large to upload. Maximum upload file size is {max_upload_size} bytes, tried to upload {size} bytes"
                    ),
                ));
            }
            Ok(())
        }
        Err(error) => {
            let core_error = CoreError::from(error);
            if matches!(core_error, CoreError::SessionInvalidated { .. }) {
                return Err(core_error);
            }
            tracing::warn!(
                "Could not load homeserver max upload size; deferring limit enforcement to upload endpoint: {core_error:#}"
            );
            Ok(())
        }
    }
}

pub(super) fn create_private_temp_file(
    temp_dir: Option<&Path>,
    prefix: &str,
) -> std::io::Result<NamedTempFile> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    match temp_dir {
        Some(dir) => builder.tempfile_in(dir),
        None => builder.tempfile(),
    }
}

fn check_cancelled(cancel_token: Option<&CancellationToken>) -> Result<()> {
    if cancel_token.is_some_and(CancellationToken::is_cancelled) {
        return Err(CoreError::ImagePreparation(PreparationError::Cancelled));
    }
    Ok(())
}

/// Streams AES-256-CTR encryption from `source` into a private temporary file
/// using a fixed 64 KiB buffer so large E2EE uploads do not buffer plaintext or
/// ciphertext in memory.
pub(super) async fn encrypt_file_to_tempfile(
    mut source: StdFile,
    expected_size: u64,
    temp_dir: Option<PathBuf>,
    reporter: ProgressReporter,
    cancel_token: Option<CancellationToken>,
) -> Result<EncryptedTempFile> {
    check_cancelled(cancel_token.as_ref())?;
    reporter.report(AttachmentUploadPhase::Encrypting, 0, expected_size);

    tokio::task::spawn_blocking(move || {
        source.seek(SeekFrom::Start(0))?;
        let mut bounded = source.take(expected_size.saturating_add(1));
        let mut encryptor = AttachmentEncryptor::new(&mut bounded);
        let temp_file = create_private_temp_file(temp_dir.as_deref(), "tungstn-e2ee-upload-")?;
        let mut writer = BufWriter::with_capacity(STREAM_CHUNK_BYTES, temp_file);
        let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
        let mut written = 0u64;

        loop {
            check_cancelled(cancel_token.as_ref())?;
            let read = encryptor.read(&mut buf)?;
            if read == 0 {
                break;
            }
            written = written
                .checked_add(read as u64)
                .ok_or_else(|| CoreError::msg("Encrypted attachment size overflow"))?;
            if written > expected_size {
                return Err(CoreError::msg("Attachment file grew during upload"));
            }
            writer.write_all(&buf[..read])?;
            reporter.report(AttachmentUploadPhase::Encrypting, written, expected_size);
        }
        if written != expected_size {
            return Err(CoreError::msg("Attachment file truncated during upload"));
        }
        writer.flush()?;
        let mut temp_file = writer
            .into_inner()
            .map_err(|error| CoreError::Io(error.into_error()))?;
        temp_file.as_file_mut().seek(SeekFrom::Start(0))?;
        let encryption_info = encryptor.finish();
        reporter.report(
            AttachmentUploadPhase::Encrypting,
            expected_size,
            expected_size,
        );

        Ok(EncryptedTempFile {
            temp_file,
            size: written,
            encryption_info,
        })
    })
    .await
    .map_err(|error| CoreError::msg(format!("Failed to encrypt attachment: {error}")))?
}

fn bounded_file_body(
    file: tokio::fs::File,
    expected_size: u64,
    reporter: ProgressReporter,
    cancel_token: Option<CancellationToken>,
) -> reqwest::Body {
    let stream = futures_util::stream::try_unfold(
        (file, 0u64, expected_size, reporter, cancel_token),
        move |(mut file, sent, remaining, reporter, cancel_token)| async move {
            if cancel_token
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "Attachment upload cancelled",
                ));
            }
            if remaining == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            let chunk_len = remaining.min(STREAM_CHUNK_BYTES as u64) as usize;
            let mut buf = vec![0u8; chunk_len];
            let read = file.read(&mut buf).await?;
            if read == 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "Attachment file ended before expected length",
                ));
            }
            buf.truncate(read);
            let next_sent = sent.saturating_add(read as u64);
            reporter.report(AttachmentUploadPhase::Uploading, next_sent, expected_size);
            Ok(Some((
                buf,
                (
                    file,
                    next_sent,
                    remaining - read as u64,
                    reporter,
                    cancel_token,
                ),
            )))
        },
    );
    reqwest::Body::wrap_stream(stream)
}

async fn media_upload_url(client: &matrix_sdk::Client) -> Result<url::Url> {
    let endpoint = match client.supported_versions().await {
        Ok(versions)
            if versions
                .versions
                .iter()
                .any(|version| *version >= MatrixVersion::V1_1) =>
        {
            "/_matrix/media/v3/upload"
        }
        Ok(_) => "/_matrix/media/r0/upload",
        Err(_) => "/_matrix/media/v3/upload",
    };
    let base = client.homeserver();
    let combined = format!("{}{}", base.as_str().trim_end_matches('/'), endpoint);
    Ok(url::Url::parse(&combined)?)
}

/// Streams a file directly to the homeserver's media upload endpoint with an
/// explicit `Content-Length`, bounded response reading, live progress reporting,
/// cooperative mid-stream cancellation, and single automatic token refresh retry
/// on `M_UNKNOWN_TOKEN`.
pub(super) async fn stream_upload_file(
    client: &matrix_sdk::Client,
    source: &StdFile,
    size: u64,
    content_type: &mime::Mime,
    reporter: ProgressReporter,
    cancel_token: Option<CancellationToken>,
) -> Result<OwnedMxcUri> {
    check_cancelled(cancel_token.as_ref())?;
    let upload_url = media_upload_url(client).await?;
    let timeout = reasonable_upload_timeout(size);

    for attempt in 0..2u8 {
        check_cancelled(cancel_token.as_ref())?;
        let mut cloned = source.try_clone()?;
        cloned.seek(SeekFrom::Start(0))?;
        let async_file = tokio::fs::File::from_std(cloned);
        let access_token = client
            .access_token()
            .ok_or_else(|| CoreError::session_invalidated(false, "Missing access token"))?;

        reporter.report(AttachmentUploadPhase::Uploading, 0, size);

        let send_fut = client
            .http_client()
            .raw()
            .post(upload_url.clone())
            .bearer_auth(&access_token)
            .header(reqwest::header::CONTENT_TYPE, content_type.as_ref())
            .header(reqwest::header::CONTENT_LENGTH, size)
            .timeout(timeout)
            .body(bounded_file_body(
                async_file,
                size,
                reporter.clone(),
                cancel_token.clone(),
            ))
            .send();

        let response = match &cancel_token {
            Some(token) => tokio::select! {
                biased;
                () = token.cancelled() => {
                    return Err(CoreError::ImagePreparation(PreparationError::Cancelled));
                }
                result = send_fut => match result {
                    Ok(response) => response,
                    Err(error) => {
                        check_cancelled(Some(token))?;
                        return Err(error.into());
                    }
                },
            },
            None => send_fut.await?,
        };

        let status = response.status();
        let body = crate::net::ssrf::read_limited(response, MAX_UPLOAD_RESPONSE_BYTES).await?;

        if status.is_success() {
            let parsed: CreateContentResponse = serde_json::from_slice(&body)?;
            crate::media::validated_mxc(parsed.content_uri.as_str())
                .ok_or_else(|| CoreError::msg("Invalid uploaded media URL"))?;
            reporter.report(AttachmentUploadPhase::Uploading, size, size);
            return Ok(parsed.content_uri);
        }

        let payload = serde_json::from_slice::<MatrixErrorPayload>(&body).ok();
        let errcode = payload
            .as_ref()
            .and_then(|value| value.errcode.clone())
            .unwrap_or_else(|| {
                if status == reqwest::StatusCode::PAYLOAD_TOO_LARGE {
                    "M_TOO_LARGE".to_owned()
                } else {
                    "M_UNKNOWN".to_owned()
                }
            });
        let message = payload
            .as_ref()
            .and_then(|value| value.error.clone())
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| format!("Media upload failed with HTTP {}", status.as_u16()));
        let soft_logout = payload.as_ref().is_some_and(|value| value.soft_logout);

        if errcode == "M_UNKNOWN_TOKEN" {
            if attempt == 0 && client.refresh_access_token().await.is_ok() {
                continue;
            }
            return Err(CoreError::session_invalidated(soft_logout, message));
        }

        return Err(CoreError::MatrixApi {
            kind: errcode,
            code: Some(status.as_u16().to_string()),
            msg: message,
        });
    }

    Err(CoreError::msg("Media upload failed after token refresh"))
}

pub(super) async fn stream_upload_encrypted_file(
    client: &matrix_sdk::Client,
    source: StdFile,
    size: u64,
    temp_dir: Option<PathBuf>,
    reporter: ProgressReporter,
    cancel_token: Option<CancellationToken>,
) -> Result<EncryptedFile> {
    let encrypted = encrypt_file_to_tempfile(
        source,
        size,
        temp_dir,
        reporter.clone(),
        cancel_token.clone(),
    )
    .await?;
    let content_uri = stream_upload_file(
        client,
        encrypted.temp_file.as_file(),
        encrypted.size,
        &mime::APPLICATION_OCTET_STREAM,
        reporter,
        cancel_token,
    )
    .await?;
    Ok(EncryptedFile::new(
        content_uri,
        encrypted.encryption_info.encryption_info,
        encrypted.encryption_info.hashes,
    ))
}

#[cfg(test)]
mod tests {
    use std::io::Read;
    use std::sync::{Arc, Mutex};

    use matrix_sdk::authentication::matrix::MatrixSession;
    use matrix_sdk::ruma::{DeviceId, UserId};
    use matrix_sdk::{Client, SessionMeta, SessionTokens};
    use matrix_sdk_base::crypto::AttachmentDecryptor;
    use serde_json::json;
    use wiremock::matchers::{header, header_exists, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;

    async fn mock_authenticated_client(server: &MockServer) -> Client {
        Mock::given(method("GET"))
            .and(path("/_matrix/client/versions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "versions": ["v1.11", "v1.14"]
            })))
            .mount(server)
            .await;

        let client = Client::builder()
            .homeserver_url(server.uri())
            .request_config(matrix_sdk::config::RequestConfig::new().disable_retry())
            .build()
            .await
            .expect("build mock client");
        client
            .matrix_auth()
            .restore_session(
                MatrixSession {
                    meta: SessionMeta {
                        user_id: UserId::parse("@alice:example.org").expect("user id"),
                        device_id: DeviceId::new(),
                    },
                    tokens: SessionTokens {
                        access_token: "test-access-token".to_owned(),
                        refresh_token: None,
                    },
                },
                matrix_sdk::store::RoomLoadSettings::default(),
            )
            .await
            .expect("restore mock session");
        client
    }

    #[tokio::test]
    async fn streams_plaintext_file_with_exact_content_length_and_no_chunked_encoding() {
        let server = MockServer::start().await;
        let client = mock_authenticated_client(&server).await;

        let payload: Vec<u8> = (0..(200 * 1024)).map(|i| (i % 251) as u8).collect();
        let mut source = NamedTempFile::new().expect("create source file");
        source.write_all(&payload).expect("write payload");
        source.flush().expect("flush payload");

        Mock::given(method("POST"))
            .and(path("/_matrix/media/v3/upload"))
            .and(header("authorization", "Bearer test-access-token"))
            .and(header("content-type", "video/mp4"))
            .and(header("content-length", payload.len().to_string().as_str()))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "content_uri": "mxc://example.org/streamed-video"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let updates = Arc::new(Mutex::new(Vec::<(AttachmentUploadPhase, u64, u64)>::new()));
        let updates_clone = Arc::clone(&updates);
        let reporter = ProgressReporter::new(Some(Arc::new(move |phase, sent, total| {
            updates_clone
                .lock()
                .expect("lock updates")
                .push((phase, sent, total));
        })));

        let mime_type: mime::Mime = "video/mp4".parse().expect("mime");
        let uri = stream_upload_file(
            &client,
            source.as_file(),
            payload.len() as u64,
            &mime_type,
            reporter,
            None,
        )
        .await
        .expect("plaintext stream upload");
        assert_eq!(uri.as_str(), "mxc://example.org/streamed-video");

        let recorded = updates.lock().expect("lock updates").clone();
        assert_eq!(
            recorded.first().copied(),
            Some((AttachmentUploadPhase::Uploading, 0, payload.len() as u64))
        );
        assert_eq!(
            recorded.last().copied(),
            Some((
                AttachmentUploadPhase::Uploading,
                payload.len() as u64,
                payload.len() as u64
            ))
        );

        let received = server.received_requests().await.expect("received requests");
        let upload_req = received
            .iter()
            .find(|req| req.url.path() == "/_matrix/media/v3/upload")
            .expect("upload request captured");
        assert_eq!(upload_req.body, payload);
        assert!(!upload_req.headers.contains_key("transfer-encoding"));
    }

    #[tokio::test]
    async fn streams_e2ee_file_via_tempfile_and_decrypts_back_to_original_bytes() {
        let server = MockServer::start().await;
        let client = mock_authenticated_client(&server).await;

        let payload: Vec<u8> = (0..(180 * 1024)).map(|i| ((i * 7) % 256) as u8).collect();
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let source_path = temp_dir.path().join("source.bin");
        std::fs::write(&source_path, &payload).expect("write source");
        let source = StdFile::open(&source_path).expect("open source");

        Mock::given(method("POST"))
            .and(path("/_matrix/media/v3/upload"))
            .and(header("content-type", "application/octet-stream"))
            .and(header("content-length", payload.len().to_string().as_str()))
            .and(header_exists("authorization"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "content_uri": "mxc://example.org/encrypted-blob"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let updates = Arc::new(Mutex::new(Vec::<(AttachmentUploadPhase, u64, u64)>::new()));
        let updates_clone = Arc::clone(&updates);
        let reporter = ProgressReporter::new(Some(Arc::new(move |phase, sent, total| {
            updates_clone
                .lock()
                .expect("lock updates")
                .push((phase, sent, total));
        })));

        let encrypted_file = stream_upload_encrypted_file(
            &client,
            source,
            payload.len() as u64,
            Some(temp_dir.path().to_path_buf()),
            reporter,
            None,
        )
        .await
        .expect("e2ee stream upload");
        assert_eq!(
            encrypted_file.url.as_str(),
            "mxc://example.org/encrypted-blob"
        );

        let recorded = updates.lock().expect("lock updates").clone();
        assert!(
            recorded
                .iter()
                .any(|(phase, _, _)| *phase == AttachmentUploadPhase::Encrypting)
        );
        assert!(
            recorded
                .iter()
                .any(|(phase, _, _)| *phase == AttachmentUploadPhase::Uploading)
        );
        assert_eq!(
            recorded.last().copied(),
            Some((
                AttachmentUploadPhase::Uploading,
                payload.len() as u64,
                payload.len() as u64
            ))
        );

        // Ciphertext temp file must be cleaned up automatically after upload.
        let remaining: Vec<_> = std::fs::read_dir(temp_dir.path())
            .expect("list temp dir")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(remaining, vec![std::ffi::OsString::from("source.bin")]);

        // Uploaded ciphertext must differ from plaintext and decrypt identically.
        let received = server.received_requests().await.expect("received requests");
        let upload_req = received
            .iter()
            .find(|req| req.url.path() == "/_matrix/media/v3/upload")
            .expect("upload request captured");
        assert_eq!(upload_req.body.len(), payload.len());
        assert_ne!(upload_req.body, payload);

        let info = matrix_sdk_base::crypto::MediaEncryptionInfo {
            encryption_info: encrypted_file.info,
            hashes: encrypted_file.hashes,
        };
        let mut cursor = std::io::Cursor::new(&upload_req.body);
        let mut decryptor = AttachmentDecryptor::new(&mut cursor, info).expect("init decryptor");
        let mut decrypted = Vec::new();
        decryptor
            .read_to_end(&mut decrypted)
            .expect("decrypt ciphertext");
        assert_eq!(decrypted, payload);
    }

    #[tokio::test]
    async fn cancellation_token_aborts_in_flight_streaming_upload() {
        let server = MockServer::start().await;
        let client = mock_authenticated_client(&server).await;

        let mut source = NamedTempFile::new().expect("create source");
        source.write_all(&vec![0xAB; 128 * 1024]).expect("write");
        source.flush().expect("flush");

        Mock::given(method("POST"))
            .and(path("/_matrix/media/v3/upload"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_secs(5))
                    .set_body_json(json!({ "content_uri": "mxc://example.org/late" })),
            )
            .mount(&server)
            .await;

        let token = CancellationToken::new();
        let cancel_handle = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            cancel_handle.cancel();
        });

        let mime_type: mime::Mime = "application/octet-stream".parse().expect("mime");
        let err = stream_upload_file(
            &client,
            source.as_file(),
            128 * 1024,
            &mime_type,
            ProgressReporter::default(),
            Some(token),
        )
        .await
        .expect_err("cancelled streaming upload must fail");
        assert!(matches!(
            err,
            CoreError::ImagePreparation(PreparationError::Cancelled)
        ));
    }

    #[tokio::test]
    async fn cancellation_token_aborts_encryption_and_cleans_up_temp_file() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let source_path = temp_dir.path().join("source.bin");
        std::fs::write(&source_path, vec![0xCD; 256 * 1024]).expect("write source");
        let source = StdFile::open(&source_path).expect("open source");

        let token = CancellationToken::new();
        let cancel_on_first_chunk = token.clone();
        let reporter = ProgressReporter::new(Some(Arc::new(move |phase, sent, _total| {
            if phase == AttachmentUploadPhase::Encrypting && sent > 0 {
                cancel_on_first_chunk.cancel();
            }
        })));

        let err = encrypt_file_to_tempfile(
            source,
            256 * 1024,
            Some(temp_dir.path().to_path_buf()),
            reporter,
            Some(token),
        )
        .await
        .err()
        .expect("cancelled encryption must fail");
        assert!(matches!(
            err,
            CoreError::ImagePreparation(PreparationError::Cancelled)
        ));

        let remaining: Vec<_> = std::fs::read_dir(temp_dir.path())
            .expect("list temp dir")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(remaining, vec![std::ffi::OsString::from("source.bin")]);
    }

    #[tokio::test]
    async fn enforces_homeserver_max_upload_size_and_maps_http_413_too_large() {
        let server = MockServer::start().await;
        let client = mock_authenticated_client(&server).await;

        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/config"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "m.upload.size": 500_000_000u64
            })))
            .mount(&server)
            .await;

        // Larger than 256 MiB is allowed when within the homeserver's 500 MB limit.
        ensure_within_homeserver_upload_limit(&client, 400_000_000)
            .await
            .expect("400 MB should pass 500 MB server limit");
        let err = ensure_within_homeserver_upload_limit(&client, 500_000_001)
            .await
            .expect_err("exceeding server limit must fail");
        assert!(matches!(
            err,
            CoreError::MediaTooLarge {
                max: 500_000_000,
                current: 500_000_001,
                ..
            }
        ));

        // Server 413 M_TOO_LARGE maps to MatrixApi("M_TOO_LARGE", 413).
        let mut source = NamedTempFile::new().expect("temp source");
        source.write_all(b"hello").expect("write");
        source.flush().expect("flush");
        Mock::given(method("POST"))
            .and(path("/_matrix/media/v3/upload"))
            .respond_with(ResponseTemplate::new(413).set_body_json(json!({
                "errcode": "M_TOO_LARGE",
                "error": "Upload exceeds server limit"
            })))
            .mount(&server)
            .await;
        let mime_type: mime::Mime = "application/octet-stream".parse().expect("mime");
        let server_err = stream_upload_file(
            &client,
            source.as_file(),
            5,
            &mime_type,
            ProgressReporter::default(),
            None,
        )
        .await
        .expect_err("413 must fail");
        assert!(matches!(
            server_err,
            CoreError::MatrixApi { ref kind, ref code, .. }
                if kind == "M_TOO_LARGE" && code.as_deref() == Some("413")
        ));
    }

    #[tokio::test]
    async fn handles_zero_byte_plaintext_and_e2ee_uploads() {
        let server = MockServer::start().await;
        let client = mock_authenticated_client(&server).await;

        let source = NamedTempFile::new().expect("empty file");
        Mock::given(method("POST"))
            .and(path("/_matrix/media/v3/upload"))
            .and(header("content-length", "0"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "content_uri": "mxc://example.org/empty"
            })))
            .expect(2)
            .mount(&server)
            .await;

        let mime_type: mime::Mime = "text/plain".parse().expect("mime");
        let plain_uri = stream_upload_file(
            &client,
            source.as_file(),
            0,
            &mime_type,
            ProgressReporter::default(),
            None,
        )
        .await
        .expect("empty plain upload");
        assert_eq!(plain_uri.as_str(), "mxc://example.org/empty");

        let e2ee_source = source.reopen().expect("reopen empty file");
        let encrypted = stream_upload_encrypted_file(
            &client,
            e2ee_source,
            0,
            None,
            ProgressReporter::default(),
            None,
        )
        .await
        .expect("empty e2ee upload");
        assert_eq!(encrypted.url.as_str(), "mxc://example.org/empty");
    }

    #[tokio::test]
    async fn media_config_non_auth_failures_allow_upload_and_still_map_http_413() {
        for (label, status, body) in [
            (
                "http_500",
                500,
                json!({ "errcode": "M_UNKNOWN", "error": "Temporary outage" }),
            ),
            (
                "http_404",
                404,
                json!({ "errcode": "M_UNRECOGNIZED", "error": "Not implemented" }),
            ),
            ("missing_upload_size", 200, json!({})),
        ] {
            let server = MockServer::start().await;
            let client = mock_authenticated_client(&server).await;

            Mock::given(method("GET"))
                .and(path("/_matrix/client/v1/media/config"))
                .respond_with(ResponseTemplate::new(status).set_body_json(body))
                .mount(&server)
                .await;

            ensure_within_homeserver_upload_limit(&client, 100 * 1024 * 1024)
                .await
                .unwrap_or_else(|err| {
                    panic!("{label}: upload limit check should defer to upload endpoint, got {err}")
                });

            let mut source = NamedTempFile::new().expect("temp source");
            source.write_all(b"payload").expect("write");
            source.flush().expect("flush");
            Mock::given(method("POST"))
                .and(path("/_matrix/media/v3/upload"))
                .respond_with(ResponseTemplate::new(413).set_body_json(json!({
                    "errcode": "M_TOO_LARGE",
                    "error": "Upload exceeds server limit"
                })))
                .expect(1)
                .mount(&server)
                .await;

            let mime_type: mime::Mime = "application/octet-stream".parse().expect("mime");
            let server_err = stream_upload_file(
                &client,
                source.as_file(),
                7,
                &mime_type,
                ProgressReporter::default(),
                None,
            )
            .await
            .expect_err("413 must still fail cleanly");
            assert!(
                matches!(
                    server_err,
                    CoreError::MatrixApi { ref kind, ref code, .. }
                        if kind == "M_TOO_LARGE" && code.as_deref() == Some("413")
                ),
                "{label}: expected M_TOO_LARGE 413, got {server_err:?}"
            );
        }
    }

    #[tokio::test]
    async fn media_config_unknown_token_still_propagates_session_invalidated() {
        let server = MockServer::start().await;
        let client = mock_authenticated_client(&server).await;

        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/config"))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({
                "errcode": "M_UNKNOWN_TOKEN",
                "error": "Access token expired",
                "soft_logout": true
            })))
            .mount(&server)
            .await;

        let err = ensure_within_homeserver_upload_limit(&client, 1024)
            .await
            .expect_err("M_UNKNOWN_TOKEN must not be swallowed");
        assert!(matches!(
            err,
            CoreError::SessionInvalidated {
                soft_logout: true,
                ..
            }
        ));
    }
}
