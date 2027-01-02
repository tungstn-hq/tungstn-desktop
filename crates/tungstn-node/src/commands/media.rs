//! Media fetch command — serves `mxc://` content over IPC.
//!
//! Electron registers the `mxc://` protocol scheme and proxies requests
//! through this command.  The SDK handles auth negotiation, E2EE
//! decryption, and local caching transparently.

pub(crate) mod routing;

use base64::{Engine as _, engine::general_purpose};
use serde::Serialize;
use tungstn_core::client::{MediaFetchError, MediaHandle};
use tungstn_core::gif_search::GifSearchError;
use tungstn_core::media_range::{MediaRangeError, MediaRangeRequest};
use tungstn_ipc_types::{
    AuthenticatedGifSearchResponse, GifSearchAuthMode, GifSearchAuthStatus, GifSearchEndpointKind,
    ResumableMediaDownloadInfo, SoundboardAudioResponse, SoundboardPrefetchItem,
    SoundboardPrefetchResult, UrlPreview,
};
use zeroize::Zeroizing;

use super::error_projection::{map_soundboard_error, sanitize_err};
use crate::error::{CommandError, ErrorKind, Result};
use crate::state::{AppState, StartDownloadParams};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaResponse {
    /// Base64-encoded media bytes.
    pub data: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FetchMediaRangeResponse {
    pub status: u16,
    pub data: String,
    pub mime_type: String,
    pub start: u64,
    pub end: Option<u64>,
    pub total_size: Option<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub range_unsupported: bool,
}

fn resolve_media_handle(state: &AppState, client_id: &str) -> Result<MediaHandle> {
    state
        .app
        .clients()
        .resolve_authenticated_client(Some(client_id))
        .map(|client| client.media())
        .map_err(|_| {
            CommandError::new(ErrorKind::ClientNotFound, "No authenticated client session")
        })
}

fn media_response(bytes: Vec<u8>) -> MediaResponse {
    MediaResponse {
        data: general_purpose::STANDARD.encode(bytes),
        mime_type: "application/octet-stream".to_owned(),
    }
}

fn project_media_fetch_error(error: MediaFetchError, public_message: &'static str) -> CommandError {
    match error {
        MediaFetchError::InvalidThumbnailDimension { field } => {
            CommandError::invalid_arguments(format!("Invalid thumbnail {field}"))
        }
        MediaFetchError::InvalidThumbnailMethod => {
            CommandError::invalid_arguments("Invalid thumbnail resize method")
        }
        MediaFetchError::InvalidMediaSource => {
            CommandError::invalid_arguments("Invalid media source")
        }
        MediaFetchError::Sdk(error) => {
            if cfg!(debug_assertions) {
                tracing::warn!("{public_message}: {error:#}");
            } else {
                tracing::warn!("{public_message}");
            }
            CommandError::new(ErrorKind::Network, public_message)
        }
    }
}

fn is_canonical_lowercase_uuid(value: &str) -> bool {
    uuid::Uuid::try_parse(value).is_ok_and(|parsed| parsed.hyphenated().to_string() == value)
}

fn start_media_download(
    state: &AppState,
    download_id: String,
    client_id: String,
    source_json: Zeroizing<String>,
    max_bytes: Option<u64>,
    resume_key: Option<String>,
    discard_partial: bool,
) -> Result<String> {
    if !is_canonical_lowercase_uuid(&download_id) {
        return Err(CommandError::invalid_arguments("Invalid download ID"));
    }
    let parsed_id = uuid::Uuid::try_parse(&download_id)
        .map_err(|_| CommandError::invalid_arguments("Invalid download ID"))?;
    if let Some(ref key) = resume_key
        && !tungstn_core::media_download::is_canonical_resume_key(key)
    {
        return Err(CommandError::invalid_arguments("Invalid resume key"));
    }
    let Some(staging_dir) = state.download_staging_dir.clone() else {
        return Err(CommandError::new(
            ErrorKind::Storage,
            "Media download staging directory is unavailable",
        ));
    };
    if source_json.len() > tungstn_core::media_download::MAX_SOURCE_JSON_BYTES {
        return Err(CommandError::invalid_arguments("Invalid media source"));
    }
    let media = resolve_media_handle(state, &client_id)?;
    state.start_media_download(StartDownloadParams {
        download_id: parsed_id,
        client_id,
        media,
        source_json,
        staging_dir,
        max_bytes,
        resume_key,
        discard_partial,
    })
}

fn project_media_range_error(error: MediaRangeError) -> CommandError {
    match error {
        MediaRangeError::InvalidSource => CommandError::invalid_arguments("Invalid media source"),
        MediaRangeError::InvalidIfRange => {
            CommandError::invalid_arguments("Invalid If-Range header")
        }
        MediaRangeError::NotFound => CommandError {
            kind: ErrorKind::MatrixApi,
            code: None,
            matrix_error_code: Some("M_NOT_FOUND".to_owned()),
            http_status_code: Some(404),
            message: "Media not found on server.".to_owned(),
            retry_after_ms: None,
        },
        MediaRangeError::Forbidden => CommandError {
            kind: ErrorKind::MatrixApi,
            code: None,
            matrix_error_code: Some("M_FORBIDDEN".to_owned()),
            http_status_code: Some(403),
            message: "Access to this media was denied.".to_owned(),
            retry_after_ms: None,
        },
        MediaRangeError::SessionInvalidated => CommandError::new(
            ErrorKind::SessionInvalidated,
            "Session expired. Please sign in again.",
        ),
        MediaRangeError::RateLimited { retry_after_ms } => CommandError {
            kind: ErrorKind::MatrixApi,
            code: None,
            matrix_error_code: Some("M_LIMIT_EXCEEDED".to_owned()),
            http_status_code: Some(429),
            message: "Server rate-limited the media request.".to_owned(),
            retry_after_ms,
        },
        MediaRangeError::UpstreamServer { status } => CommandError {
            kind: ErrorKind::Network,
            code: None,
            matrix_error_code: None,
            http_status_code: Some(status),
            message: "Homeserver error while fetching media range.".to_owned(),
            retry_after_ms: None,
        },
        MediaRangeError::Timeout => {
            CommandError::new(ErrorKind::Timeout, "Media range request timed out.")
        }
        MediaRangeError::Cancelled => {
            CommandError::new(ErrorKind::Other, "Media range request cancelled.")
        }
        MediaRangeError::Network => CommandError::new(
            ErrorKind::Network,
            "Network error while fetching media range.",
        ),
    }
}

async fn fetch_media_range(
    state: &AppState,
    client_id: String,
    url: String,
    start: u64,
    max_bytes: Option<u64>,
    if_range: Option<String>,
    head_only: bool,
) -> Result<FetchMediaRangeResponse> {
    let media = resolve_media_handle(state, &client_id)?;
    let result = media
        .fetch_range(MediaRangeRequest {
            url,
            start,
            max_bytes,
            if_range,
            head_only,
        })
        .await
        .map_err(project_media_range_error)?;
    let data = if result.bytes.is_empty() {
        String::new()
    } else {
        general_purpose::STANDARD.encode(result.bytes)
    };
    Ok(FetchMediaRangeResponse {
        status: result.status,
        data,
        mime_type: result.mime_type,
        start: result.start,
        end: result.end,
        total_size: result.total_size,
        etag: result.etag,
        last_modified: result.last_modified,
        range_unsupported: result.range_unsupported,
    })
}

async fn list_resumable_media_downloads(
    state: &AppState,
    client_id: String,
) -> Result<Vec<ResumableMediaDownloadInfo>> {
    if client_id.trim().is_empty() {
        return Err(CommandError::invalid_arguments("Client ID is required"));
    }
    let Some(staging_dir) = state.download_staging_dir.clone() else {
        return Err(CommandError::new(
            ErrorKind::Storage,
            "Media download staging directory is unavailable",
        ));
    };
    tokio::task::spawn_blocking(move || {
        tungstn_core::media_download::list_resumable_downloads(&staging_dir, &client_id)
    })
    .await
    .map_err(|_| CommandError::new(ErrorKind::Other, "Failed to list resumable media downloads"))?
    .map_err(sanitize_err("Failed to list resumable media downloads"))
}

async fn discard_resumable_media_download(
    state: &AppState,
    client_id: String,
    resume_key: String,
) -> Result<bool> {
    if client_id.trim().is_empty() {
        return Err(CommandError::invalid_arguments("Client ID is required"));
    }
    if !tungstn_core::media_download::is_canonical_resume_key(&resume_key) {
        return Err(CommandError::invalid_arguments("Invalid resume key"));
    }
    let Some(staging_dir) = state.download_staging_dir.clone() else {
        return Err(CommandError::new(
            ErrorKind::Storage,
            "Media download staging directory is unavailable",
        ));
    };
    state.cancel_downloads_for_resume_key(&client_id, &resume_key);
    let _guard = tungstn_core::media_download::lock_resume_key(&resume_key).await;
    tokio::task::spawn_blocking(move || {
        tungstn_core::media_download::discard_resumable_download(
            &staging_dir,
            &client_id,
            &resume_key,
        )
    })
    .await
    .map_err(|_| {
        CommandError::new(
            ErrorKind::Other,
            "Failed to discard resumable media download",
        )
    })?
    .map_err(sanitize_err("Failed to discard resumable media download"))
}

pub(crate) async fn purge_client_download_partials(
    state: &AppState,
    client_id: &str,
) -> Result<u64> {
    if client_id.trim().is_empty() {
        return Err(CommandError::invalid_arguments("Client ID is required"));
    }
    let Some(staging_dir) = state.download_staging_dir.clone() else {
        return Err(CommandError::new(
            ErrorKind::Storage,
            "Media download staging directory is unavailable",
        ));
    };
    let active_keys = state.cancel_downloads_for_client(client_id);
    let scan_dir = staging_dir.clone();
    let scan_client_id = client_id.to_owned();
    let disk_keys = tokio::task::spawn_blocking(move || {
        tungstn_core::media_download::list_account_partial_resume_keys(&scan_dir, &scan_client_id)
    })
    .await
    .map_err(|_| {
        CommandError::new(
            ErrorKind::Other,
            "Failed to purge account download partials",
        )
    })?
    .map_err(sanitize_err("Failed to purge account download partials"))?;

    // Deduplicate and lock in strict sorted order to prevent lock-ordering deadlocks,
    // and hold every guard across the blocking purge.
    let mut keys = std::collections::BTreeSet::new();
    keys.extend(active_keys);
    keys.extend(disk_keys);

    let mut guards = Vec::with_capacity(keys.len());
    for key in &keys {
        guards.push(tungstn_core::media_download::lock_resume_key(key).await);
    }

    let purge_client_id = client_id.to_owned();
    let result = tokio::task::spawn_blocking(move || {
        tungstn_core::media_download::purge_account_download_partials(
            &staging_dir,
            &purge_client_id,
        )
    })
    .await
    .map_err(|_| {
        CommandError::new(
            ErrorKind::Other,
            "Failed to purge account download partials",
        )
    })?
    .map_err(sanitize_err("Failed to purge account download partials"));

    drop(guards);
    result
}

async fn purge_account_download_partials(state: &AppState, client_id: String) -> Result<u64> {
    purge_client_download_partials(state, &client_id).await
}

async fn fetch_media(state: &AppState, client_id: String, url: String) -> Result<MediaResponse> {
    let media = resolve_media_handle(state, &client_id)?;
    media
        .fetch(&url)
        .await
        .map(media_response)
        .map_err(|error| project_media_fetch_error(error, "Media fetch failed"))
}

async fn fetch_media_thumbnail(
    state: &AppState,
    client_id: String,
    url: String,
    width: u32,
    height: u32,
    method: Option<String>,
    animated: Option<bool>,
) -> Result<MediaResponse> {
    let media = resolve_media_handle(state, &client_id)?;
    media
        .fetch_thumbnail(
            &url,
            width,
            height,
            method.as_deref(),
            animated.unwrap_or(false),
        )
        .await
        .map(media_response)
        .map_err(|error| project_media_fetch_error(error, "Media thumbnail fetch failed"))
}

async fn fetch_media_source(
    state: &AppState,
    client_id: String,
    source_json: String,
) -> Result<MediaResponse> {
    let media = resolve_media_handle(state, &client_id)?;
    media
        .fetch_source(&source_json)
        .await
        .map(media_response)
        .map_err(|error| project_media_fetch_error(error, "Media fetch failed"))
}

fn project_emoticon_media_error(
    error: tungstn_core::error::CoreError,
    public_message: &'static str,
) -> CommandError {
    let mut command_error = crate::error::project_core_error(error);
    tracing::warn!(
        error_kind = ?command_error.kind,
        error_code = ?command_error.code,
        matrix_error_code = ?command_error.matrix_error_code,
        http_status_code = ?command_error.http_status_code,
        "{public_message}"
    );
    command_error.message = public_message.to_owned();
    command_error
}

async fn fetch_emoticon_media(
    state: &AppState,
    client_id: String,
    url: String,
) -> Result<MediaResponse> {
    let media = resolve_media_handle(state, &client_id)?;
    let (bytes, mime_type) = media
        .fetch_emoticon(&url)
        .await
        .map_err(|error| project_emoticon_media_error(error, "Emoticon media fetch failed"))?;
    Ok(MediaResponse {
        data: general_purpose::STANDARD.encode(bytes),
        mime_type,
    })
}

async fn fetch_emoticon_thumbnail(
    state: &AppState,
    client_id: String,
    url: String,
    width: u32,
    height: u32,
    method: Option<String>,
    animated: Option<bool>,
) -> Result<MediaResponse> {
    let media = resolve_media_handle(state, &client_id)?;
    let (bytes, mime_type) = media
        .fetch_emoticon_thumbnail(
            &url,
            width,
            height,
            method.as_deref(),
            animated.unwrap_or(false),
        )
        .await
        .map_err(|error| project_emoticon_media_error(error, "Emoticon thumbnail fetch failed"))?;
    Ok(MediaResponse {
        data: general_purpose::STANDARD.encode(bytes),
        mime_type,
    })
}

fn project_gif_search_error(error: GifSearchError) -> CommandError {
    tracing::debug!(reason = error.code(), "gif search rejected");
    let kind = match error {
        GifSearchError::ClientNotFound => ErrorKind::ClientNotFound,
        GifSearchError::Disabled
        | GifSearchError::InvalidBaseUrl
        | GifSearchError::UrlMismatch
        | GifSearchError::InvalidRequest
        | GifSearchError::InvalidApiKey
        | GifSearchError::ApiKeyMissing => ErrorKind::InvalidArguments,
        GifSearchError::StorageProtectionUnavailable | GifSearchError::CredentialStoreFailed => {
            ErrorKind::Storage
        }
        GifSearchError::Timeout => ErrorKind::Timeout,
        GifSearchError::Cancelled => ErrorKind::Other,
        GifSearchError::BlockedHost
        | GifSearchError::OpenIdRequestFailed
        | GifSearchError::AuthExchangeRejected { .. }
        | GifSearchError::InvalidExchangePayload
        | GifSearchError::InvalidExchangeToken
        | GifSearchError::UnsupportedExchangeTokenType
        | GifSearchError::RedirectBlocked
        | GifSearchError::TooLarge
        | GifSearchError::Network => ErrorKind::Network,
    };
    let http_status_code = match error {
        GifSearchError::AuthExchangeRejected { status } => Some(status),
        _ => None,
    };
    CommandError {
        kind,
        code: None,
        matrix_error_code: None,
        http_status_code,
        message: error.to_string(),
        retry_after_ms: None,
    }
}

async fn fetch_gif_search(
    state: &AppState,
    client_id: Option<String>,
    expected_base_url: String,
    endpoint: GifSearchEndpointKind,
) -> Result<AuthenticatedGifSearchResponse> {
    state
        .app
        .gif_search()
        .fetch(
            state.app.clients().as_ref(),
            state.app.preferences().as_ref(),
            client_id.as_deref(),
            &expected_base_url,
            &endpoint,
        )
        .await
        .map_err(project_gif_search_error)
}

fn get_gif_search_auth_status(state: &AppState, client_id: String) -> Result<GifSearchAuthStatus> {
    state
        .app
        .gif_search()
        .auth_status(
            state.app.clients().as_ref(),
            state.app.preferences().as_ref(),
            &client_id,
        )
        .map_err(project_gif_search_error)
}

fn set_gif_search_api_key(
    state: &AppState,
    client_id: String,
    expected_base_url: String,
    api_key: Zeroizing<String>,
) -> Result<GifSearchAuthStatus> {
    state
        .app
        .gif_search()
        .set_api_key(
            state.app.clients().as_ref(),
            state.app.preferences().as_ref(),
            &client_id,
            &expected_base_url,
            api_key,
        )
        .map_err(project_gif_search_error)
}

fn clear_gif_search_api_key(state: &AppState, client_id: String) -> Result<GifSearchAuthStatus> {
    state
        .app
        .gif_search()
        .clear_api_key(
            state.app.clients().as_ref(),
            state.app.preferences().as_ref(),
            &client_id,
        )
        .map_err(project_gif_search_error)
}

fn set_gif_search_auth_mode(
    state: &AppState,
    client_id: String,
    mode: GifSearchAuthMode,
) -> Result<GifSearchAuthStatus> {
    state
        .app
        .gif_search()
        .set_auth_mode(
            state.app.clients().as_ref(),
            state.app.preferences().as_ref(),
            &client_id,
            mode,
        )
        .map_err(project_gif_search_error)
}

async fn fetch_url_preview(_state: &AppState, url: String) -> Result<Option<UrlPreview>> {
    match tungstn_core::url_preview::fetch_url_preview(&url).await {
        Ok(preview) => Ok(preview),
        Err(error) => {
            tracing::warn!(
                category = tungstn_core::url_preview::preview_error_category(&error),
                "URL preview fetch failed"
            );
            Ok(None)
        }
    }
}

fn prefetch_soundboard_pack(
    state: &AppState,
    client_id: String,
    items: Vec<SoundboardPrefetchItem>,
) -> Result<SoundboardPrefetchResult> {
    state
        .app
        .clients()
        .prefetch_soundboard_pack(&client_id, items)
        .map_err(sanitize_err("Failed to queue soundboard prefetch"))
}

fn project_read_cached_soundboard_audio_error(
    error: tungstn_core::error::CoreError,
) -> CommandError {
    let mut projected = map_soundboard_error(
        error,
        "Failed to read cached soundboard audio",
        "Failed to load soundboard audio",
    );
    if matches!(projected.kind, ErrorKind::ClientNotFound) {
        projected.http_status_code = Some(404);
    }
    projected
}

async fn read_cached_soundboard_audio(
    state: &AppState,
    client_id: String,
    mxc: String,
    sha256: Option<String>,
    room_id: Option<String>,
) -> Result<SoundboardAudioResponse> {
    let audio = state
        .app
        .clients()
        .read_cached_soundboard_audio(&client_id, &mxc, sha256.as_deref(), room_id.as_deref())
        .await
        .map_err(project_read_cached_soundboard_audio_error)?;
    Ok(SoundboardAudioResponse {
        data: general_purpose::STANDARD.encode(audio.bytes),
        content_type: audio.content_type.to_owned(),
        sha256: audio.sha256,
    })
}

#[cfg(test)]
mod tests {
    use tungstn_core::error::{CoreError, SoundboardErrorCode};
    use tungstn_ipc_types::{CommandErrorCode, ErrorKind};

    use super::{project_emoticon_media_error, project_read_cached_soundboard_audio_error};

    #[test]
    fn emoticon_media_error_projection_logs_at_warn_redacts_details_and_preserves_kinds() {
        use std::{
            io::{self, Write},
            sync::{Arc, Mutex},
        };
        use tracing_subscriber::fmt::MakeWriter;

        #[derive(Clone, Default)]
        struct CapturedLogs(Arc<Mutex<Vec<u8>>>);
        struct CapturedWriter(Arc<Mutex<Vec<u8>>>);
        impl Write for CapturedWriter {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().expect("lock log buffer").write(buf)
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        impl<'w> MakeWriter<'w> for CapturedLogs {
            type Writer = CapturedWriter;
            fn make_writer(&'w self) -> Self::Writer {
                CapturedWriter(self.0.clone())
            }
        }

        const SECRET: &str = "mxc://secret-hs.internal/private?token=xyz";
        tungstn_core::init_logging();
        let logs = CapturedLogs::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_target(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(logs.clone())
            .finish();

        let (invalid, not_found, network) = tracing::subscriber::with_default(subscriber, || {
            tracing::callsite::rebuild_interest_cache();
            let invalid = project_emoticon_media_error(
                CoreError::InvalidInput(format!("bad input {SECRET}")),
                "Emoticon media fetch failed",
            );
            let not_found = project_emoticon_media_error(
                CoreError::MatrixApi {
                    kind: "M_NOT_FOUND".to_owned(),
                    code: Some("404".to_owned()),
                    msg: format!("missing {SECRET}"),
                },
                "Emoticon thumbnail fetch failed",
            );
            let network = project_emoticon_media_error(
                CoreError::Network(format!("timeout {SECRET}")),
                "Emoticon media fetch failed",
            );
            (invalid, not_found, network)
        });

        assert!(matches!(invalid.kind, ErrorKind::InvalidArguments));
        assert_eq!(invalid.message, "Emoticon media fetch failed");
        assert!(matches!(not_found.kind, ErrorKind::MatrixApi));
        assert_eq!(not_found.http_status_code, Some(404));
        assert_eq!(not_found.message, "Emoticon thumbnail fetch failed");
        assert!(matches!(network.kind, ErrorKind::Network));
        assert_eq!(network.message, "Emoticon media fetch failed");

        let log_output =
            String::from_utf8(logs.0.lock().expect("read logs").clone()).expect("logs are UTF-8");
        assert!(
            log_output.contains("WARN"),
            "expected WARN log: {log_output}"
        );
        assert!(
            !log_output.contains("ERROR"),
            "must not log at ERROR: {log_output}"
        );
        assert!(
            !log_output.contains(SECRET),
            "logs leaked secret: {log_output}"
        );
    }

    #[test]
    fn read_cached_soundboard_audio_error_projection_preserves_not_found_and_upstream_statuses() {
        let not_found = project_read_cached_soundboard_audio_error(CoreError::MatrixApi {
            kind: "M_NOT_FOUND".to_owned(),
            code: Some("404".to_owned()),
            msg: "Soundboard audio not found on homeserver (HTTP 404)".to_owned(),
        });
        assert!(matches!(not_found.kind, ErrorKind::MatrixApi));
        assert_eq!(not_found.code, None);
        assert_eq!(not_found.matrix_error_code.as_deref(), Some("M_NOT_FOUND"));
        assert_eq!(not_found.http_status_code, Some(404));
        assert_eq!(not_found.message, "Failed to load soundboard audio");

        let retired_client = project_read_cached_soundboard_audio_error(CoreError::ClientNotFound(
            "retired-client".to_owned(),
        ));
        assert!(matches!(retired_client.kind, ErrorKind::ClientNotFound));
        assert_eq!(retired_client.http_status_code, Some(404));

        for status in [500_u16, 503_u16] {
            let upstream = project_read_cached_soundboard_audio_error(CoreError::MatrixApi {
                kind: "M_UNKNOWN".to_owned(),
                code: Some(status.to_string()),
                msg: format!("Soundboard download failed with status {status}"),
            });
            assert!(matches!(upstream.kind, ErrorKind::MatrixApi));
            assert_eq!(upstream.http_status_code, Some(status));
        }

        let network = project_read_cached_soundboard_audio_error(CoreError::Network(
            "connection reset".to_owned(),
        ));
        assert!(matches!(network.kind, ErrorKind::Network));
        assert_eq!(network.http_status_code, None);

        let too_large = project_read_cached_soundboard_audio_error(CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            "Clip exceeds 1 MiB",
        ));
        assert_eq!(
            too_large.code,
            Some(CommandErrorCode::SoundboardPayloadTooLarge)
        );
        assert_eq!(too_large.http_status_code, None);
    }
}
