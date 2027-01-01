//! Typed wire contracts and static router for media commands.

use std::sync::Arc;

use tungstn_ipc_types::{
    AuthenticatedGifSearchResponse, GifSearchAuthMode, GifSearchAuthStatus, GifSearchEndpointKind,
    ResumableMediaDownloadInfo, SoundboardAudioResponse, SoundboardPrefetchItem,
    SoundboardPrefetchResult, UrlPreview,
};

use super::{FetchMediaRangeResponse, MediaResponse};
use crate::error::Result;
use crate::state::AppState;

// The concrete DTO identifiers stay `A` so Serde preserves both the legacy anonymous-struct
// wording and its positional `with N elements` suffix. Meaningful aliases keep routing readable.
mod fetch_media_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) url: String,
    }
}
use fetch_media_request::A as FetchMediaRequest;

mod fetch_media_thumbnail_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) url: String,
        pub(super) width: u32,
        pub(super) height: u32,
        pub(super) method: Option<String>,
        pub(super) animated: Option<bool>,
    }
}
use fetch_media_thumbnail_request::A as FetchMediaThumbnailRequest;

mod fetch_media_source_request {
    #[derive(serde::Deserialize)]
    pub(super) struct A {
        #[serde(rename = "clientId")]
        pub(super) client_id: String,
        #[serde(rename = "sourceJson")]
        pub(super) source_json: String,
    }
}
use fetch_media_source_request::A as FetchMediaSourceRequest;

mod fetch_url_preview_request {
    #[derive(serde::Deserialize)]
    pub(super) struct A {
        pub(super) url: String,
    }
}
use fetch_url_preview_request::A as FetchUrlPreviewRequest;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedEmojiRequest {
    client_id: String,
    room_id: String,
    sha256: String,
}

async fn read_cached_emoji(
    state: &Arc<AppState>,
    request: CachedEmojiRequest,
) -> Result<Option<MediaResponse>> {
    state
        .app
        .clients()
        .cached_room_emoji(&request.client_id, &request.room_id, &request.sha256)
        .map(|bytes| bytes.map(super::media_response))
        .map_err(super::super::error_projection::sanitize_err(
            "Could not read cached emoji",
        ))
}

async fn handle_fetch_media(
    state: &Arc<AppState>,
    request: FetchMediaRequest,
) -> Result<MediaResponse> {
    super::fetch_media(state, request.client_id, request.url).await
}

async fn handle_fetch_media_thumbnail(
    state: &Arc<AppState>,
    request: FetchMediaThumbnailRequest,
) -> Result<MediaResponse> {
    super::fetch_media_thumbnail(
        state,
        request.client_id,
        request.url,
        request.width,
        request.height,
        request.method,
        request.animated,
    )
    .await
}

async fn handle_fetch_media_source(
    state: &Arc<AppState>,
    request: FetchMediaSourceRequest,
) -> Result<MediaResponse> {
    super::fetch_media_source(state, request.client_id, request.source_json).await
}

async fn handle_fetch_emoticon_media(
    state: &Arc<AppState>,
    request: FetchMediaRequest,
) -> Result<MediaResponse> {
    super::fetch_emoticon_media(state, request.client_id, request.url).await
}

async fn handle_fetch_emoticon_thumbnail(
    state: &Arc<AppState>,
    request: FetchMediaThumbnailRequest,
) -> Result<MediaResponse> {
    super::fetch_emoticon_thumbnail(
        state,
        request.client_id,
        request.url,
        request.width,
        request.height,
        request.method,
        request.animated,
    )
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FetchGifSearchRequest {
    #[serde(default)]
    client_id: Option<String>,
    expected_base_url: String,
    endpoint: GifSearchEndpointKind,
}

async fn handle_fetch_gif_search(
    state: &Arc<AppState>,
    request: FetchGifSearchRequest,
) -> Result<AuthenticatedGifSearchResponse> {
    super::fetch_gif_search(
        state,
        request.client_id,
        request.expected_base_url,
        request.endpoint,
    )
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct GifSearchAuthStatusRequest {
    client_id: String,
}

fn handle_get_gif_search_auth_status(
    state: &Arc<AppState>,
    request: GifSearchAuthStatusRequest,
) -> Result<GifSearchAuthStatus> {
    super::get_gif_search_auth_status(state, request.client_id)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetGifSearchApiKeyRequest {
    client_id: String,
    expected_base_url: String,
    api_key: zeroize::Zeroizing<String>,
}

fn handle_set_gif_search_api_key(
    state: &Arc<AppState>,
    request: SetGifSearchApiKeyRequest,
) -> Result<GifSearchAuthStatus> {
    super::set_gif_search_api_key(
        state,
        request.client_id,
        request.expected_base_url,
        request.api_key,
    )
}

fn handle_clear_gif_search_api_key(
    state: &Arc<AppState>,
    request: GifSearchAuthStatusRequest,
) -> Result<GifSearchAuthStatus> {
    super::clear_gif_search_api_key(state, request.client_id)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetGifSearchAuthModeRequest {
    client_id: String,
    mode: GifSearchAuthMode,
}

fn handle_set_gif_search_auth_mode(
    state: &Arc<AppState>,
    request: SetGifSearchAuthModeRequest,
) -> Result<GifSearchAuthStatus> {
    super::set_gif_search_auth_mode(state, request.client_id, request.mode)
}

async fn handle_fetch_url_preview(
    state: &Arc<AppState>,
    request: FetchUrlPreviewRequest,
) -> Result<Option<UrlPreview>> {
    super::fetch_url_preview(state, request.url).await
}

fn project_remote_animated_image_error(
    error: tungstn_core::url_preview::RemoteAnimatedImageError,
) -> crate::error::CommandError {
    use tungstn_core::url_preview::RemoteAnimatedImageError;
    use tungstn_ipc_types::CommandErrorCode;

    tracing::debug!(
        reason = error.code(),
        "remote animated image fetch rejected"
    );

    let (code, http_status_code) = match error {
        RemoteAnimatedImageError::UnsupportedScheme => {
            (CommandErrorCode::RemoteAnimatedImageUnsupportedScheme, None)
        }
        RemoteAnimatedImageError::InvalidUrl => {
            (CommandErrorCode::RemoteAnimatedImageInvalidUrl, None)
        }
        RemoteAnimatedImageError::BlockedHost => {
            (CommandErrorCode::RemoteAnimatedImageBlockedHost, None)
        }
        RemoteAnimatedImageError::UnsupportedExtension => (
            CommandErrorCode::RemoteAnimatedImageUnsupportedExtension,
            None,
        ),
        RemoteAnimatedImageError::RedirectBlocked => {
            (CommandErrorCode::RemoteAnimatedImageRedirectBlocked, None)
        }
        RemoteAnimatedImageError::HttpStatus(status) => (
            CommandErrorCode::RemoteAnimatedImageHttpStatus,
            Some(status),
        ),
        RemoteAnimatedImageError::TooLarge => (CommandErrorCode::RemoteAnimatedImageTooLarge, None),
        RemoteAnimatedImageError::UnsupportedMime => {
            (CommandErrorCode::RemoteAnimatedImageUnsupportedMime, None)
        }
        RemoteAnimatedImageError::InvalidImageHeader => (
            CommandErrorCode::RemoteAnimatedImageInvalidImageHeader,
            None,
        ),
        RemoteAnimatedImageError::FrameTooLarge => {
            (CommandErrorCode::RemoteAnimatedImageFrameTooLarge, None)
        }
        RemoteAnimatedImageError::TooManyFrames => {
            (CommandErrorCode::RemoteAnimatedImageTooManyFrames, None)
        }
        RemoteAnimatedImageError::TotalPixelLimit => {
            (CommandErrorCode::RemoteAnimatedImageTotalPixelLimit, None)
        }
        RemoteAnimatedImageError::Timeout => (CommandErrorCode::RemoteAnimatedImageTimeout, None),
        RemoteAnimatedImageError::Network => {
            (CommandErrorCode::RemoteAnimatedImageNetworkError, None)
        }
    };

    crate::error::CommandError {
        kind: crate::error::ErrorKind::Network,
        code: Some(code),
        matrix_error_code: None,
        http_status_code,
        message: "Preview image unavailable".to_owned(),
        retry_after_ms: None,
    }
}

async fn handle_fetch_remote_animated_image(
    _state: &Arc<AppState>,
    request: FetchUrlPreviewRequest,
) -> Result<MediaResponse> {
    tungstn_core::url_preview::fetch_remote_animated_image(&request.url)
        .await
        .map(super::media_response)
        .map_err(project_remote_animated_image_error)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrefetchSoundboardPackRequest {
    client_id: String,
    items: Vec<SoundboardPrefetchItem>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadCachedSoundboardAudioRequest {
    client_id: String,
    mxc: String,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    room_id: Option<String>,
}

fn handle_prefetch_soundboard_pack(
    state: &Arc<AppState>,
    request: PrefetchSoundboardPackRequest,
) -> Result<SoundboardPrefetchResult> {
    super::prefetch_soundboard_pack(state, request.client_id, request.items)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StartMediaDownloadRequest {
    pub download_id: String,
    pub client_id: String,
    pub source_json: zeroize::Zeroizing<String>,
    #[serde(default)]
    pub max_bytes: Option<u64>,
    #[serde(default)]
    pub resume_key: Option<String>,
    #[serde(default)]
    pub discard_partial: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StartMediaDownloadResponse {
    pub download_id: String,
}

fn handle_start_media_download(
    state: &Arc<AppState>,
    request: StartMediaDownloadRequest,
) -> Result<StartMediaDownloadResponse> {
    let download_id = super::start_media_download(
        state,
        request.download_id,
        request.client_id,
        request.source_json,
        request.max_bytes,
        request.resume_key,
        request.discard_partial,
    )?;
    Ok(StartMediaDownloadResponse { download_id })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FetchMediaRangeRequest {
    pub client_id: String,
    pub url: String,
    pub start: u64,
    #[serde(default)]
    pub max_bytes: Option<u64>,
    #[serde(default)]
    pub if_range: Option<String>,
    #[serde(default)]
    pub head_only: bool,
}

async fn handle_fetch_media_range(
    state: &Arc<AppState>,
    request: FetchMediaRangeRequest,
) -> Result<FetchMediaRangeResponse> {
    super::fetch_media_range(
        state,
        request.client_id,
        request.url,
        request.start,
        request.max_bytes,
        request.if_range,
        request.head_only,
    )
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ListResumableMediaDownloadsRequest {
    pub client_id: String,
}

async fn handle_list_resumable_media_downloads(
    state: &Arc<AppState>,
    request: ListResumableMediaDownloadsRequest,
) -> Result<Vec<ResumableMediaDownloadInfo>> {
    super::list_resumable_media_downloads(state, request.client_id).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DiscardResumableMediaDownloadRequest {
    pub client_id: String,
    pub resume_key: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DiscardResumableMediaDownloadResponse {
    pub removed: bool,
}

async fn handle_discard_resumable_media_download(
    state: &Arc<AppState>,
    request: DiscardResumableMediaDownloadRequest,
) -> Result<DiscardResumableMediaDownloadResponse> {
    let removed =
        super::discard_resumable_media_download(state, request.client_id, request.resume_key)
            .await?;
    Ok(DiscardResumableMediaDownloadResponse { removed })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PurgeAccountDownloadPartialsRequest {
    pub client_id: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PurgeAccountDownloadPartialsResponse {
    pub removed_count: u64,
}

async fn handle_purge_account_download_partials(
    state: &Arc<AppState>,
    request: PurgeAccountDownloadPartialsRequest,
) -> Result<PurgeAccountDownloadPartialsResponse> {
    let removed_count = super::purge_account_download_partials(state, request.client_id).await?;
    Ok(PurgeAccountDownloadPartialsResponse { removed_count })
}

async fn handle_read_cached_soundboard_audio(
    state: &Arc<AppState>,
    request: ReadCachedSoundboardAudioRequest,
) -> Result<SoundboardAudioResponse> {
    super::read_cached_soundboard_audio(
        state,
        request.client_id,
        request.mxc,
        request.sha256,
        request.room_id,
    )
    .await
}

crate::command_registry::declare_mixed_commands! {
    READ_CACHED_EMOJI {
        visibility: Private,
        id: "read_cached_emoji",
        request: CachedEmojiRequest,
        response: Option<MediaResponse>,
        handler: Async(read_cached_emoji)
    },
    FETCH_MEDIA {
        visibility: Public,
        id: "fetch_media",
        request: FetchMediaRequest,
        response: MediaResponse,
        handler: Async(handle_fetch_media)
    },
    FETCH_MEDIA_THUMBNAIL {
        visibility: Public,
        id: "fetch_media_thumbnail",
        request: FetchMediaThumbnailRequest,
        response: MediaResponse,
        handler: Async(handle_fetch_media_thumbnail)
    },
    FETCH_MEDIA_SOURCE {
        visibility: Public,
        id: "fetch_media_source",
        request: FetchMediaSourceRequest,
        response: MediaResponse,
        handler: Async(handle_fetch_media_source)
    },
    FETCH_EMOTICON_MEDIA {
        visibility: Private,
        id: "fetch_emoticon_media",
        request: FetchMediaRequest,
        response: MediaResponse,
        handler: Async(handle_fetch_emoticon_media)
    },
    FETCH_EMOTICON_THUMBNAIL {
        visibility: Private,
        id: "fetch_emoticon_thumbnail",
        request: FetchMediaThumbnailRequest,
        response: MediaResponse,
        handler: Async(handle_fetch_emoticon_thumbnail)
    },
    FETCH_REMOTE_ANIMATED_IMAGE {
        visibility: Private,
        id: "fetch_remote_animated_image",
        request: FetchUrlPreviewRequest,
        response: MediaResponse,
        handler: Async(handle_fetch_remote_animated_image)
    },
    FETCH_URL_PREVIEW {
        visibility: Public,
        id: "fetch_url_preview",
        request: FetchUrlPreviewRequest,
        response: Option<UrlPreview>,
        handler: Async(handle_fetch_url_preview)
    },
    FETCH_GIF_SEARCH {
        visibility: Public,
        id: "fetch_gif_search",
        request: FetchGifSearchRequest,
        response: AuthenticatedGifSearchResponse,
        handler: Async(handle_fetch_gif_search)
    },
    GET_GIF_SEARCH_AUTH_STATUS {
        visibility: Public,
        id: "get_gif_search_auth_status",
        request: GifSearchAuthStatusRequest,
        response: GifSearchAuthStatus,
        handler: Sync(handle_get_gif_search_auth_status)
    },
    SET_GIF_SEARCH_API_KEY {
        visibility: Public,
        id: "set_gif_search_api_key",
        request: SetGifSearchApiKeyRequest,
        response: GifSearchAuthStatus,
        handler: Sync(handle_set_gif_search_api_key)
    },
    CLEAR_GIF_SEARCH_API_KEY {
        visibility: Public,
        id: "clear_gif_search_api_key",
        request: GifSearchAuthStatusRequest,
        response: GifSearchAuthStatus,
        handler: Sync(handle_clear_gif_search_api_key)
    },
    SET_GIF_SEARCH_AUTH_MODE {
        visibility: Public,
        id: "set_gif_search_auth_mode",
        request: SetGifSearchAuthModeRequest,
        response: GifSearchAuthStatus,
        handler: Sync(handle_set_gif_search_auth_mode)
    },
    PREFETCH_SOUNDBOARD_PACK {
        visibility: Public,
        id: "prefetch_soundboard_pack",
        request: PrefetchSoundboardPackRequest,
        response: SoundboardPrefetchResult,
        handler: Sync(handle_prefetch_soundboard_pack)
    },
    READ_CACHED_SOUNDBOARD_AUDIO {
        visibility: Private,
        id: "read_cached_soundboard_audio",
        request: ReadCachedSoundboardAudioRequest,
        response: SoundboardAudioResponse,
        handler: Async(handle_read_cached_soundboard_audio)
    },
    START_MEDIA_DOWNLOAD {
        visibility: Private,
        id: "start_media_download",
        request: StartMediaDownloadRequest,
        response: StartMediaDownloadResponse,
        handler: Sync(handle_start_media_download)
    },
    FETCH_MEDIA_RANGE {
        visibility: Private,
        id: "fetch_media_range",
        request: FetchMediaRangeRequest,
        response: FetchMediaRangeResponse,
        handler: Async(handle_fetch_media_range)
    },
    LIST_RESUMABLE_MEDIA_DOWNLOADS {
        visibility: Private,
        id: "list_resumable_media_downloads",
        request: ListResumableMediaDownloadsRequest,
        response: Vec<ResumableMediaDownloadInfo>,
        handler: Async(handle_list_resumable_media_downloads)
    },
    DISCARD_RESUMABLE_MEDIA_DOWNLOAD {
        visibility: Private,
        id: "discard_resumable_media_download",
        request: DiscardResumableMediaDownloadRequest,
        response: DiscardResumableMediaDownloadResponse,
        handler: Async(handle_discard_resumable_media_download)
    },
    PURGE_ACCOUNT_DOWNLOAD_PARTIALS {
        visibility: Private,
        id: "purge_account_download_partials",
        request: PurgeAccountDownloadPartialsRequest,
        response: PurgeAccountDownloadPartialsResponse,
        handler: Async(handle_purge_account_download_partials)
    },
}

#[cfg(test)]
mod account_tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn media_reads_require_an_explicit_client() {
        for scope in [None, Some(Value::Null)] {
            let mut args = json!({"url": "mxc://example.org/file", "width": 64, "height": 64, "sourceJson": "{}"});
            if let Some(value) = scope {
                args["clientId"] = value;
            }
            assert!(serde_json::from_value::<FetchMediaRequest>(args.clone()).is_err());
            assert!(serde_json::from_value::<FetchMediaThumbnailRequest>(args.clone()).is_err());
            assert!(serde_json::from_value::<FetchMediaSourceRequest>(args).is_err());
        }
    }

    #[test]
    fn read_cached_soundboard_audio_request_parses_optional_room_id() {
        let with_room: ReadCachedSoundboardAudioRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "mxc": "mxc://example.org/sec",
            "sha256": "base64:abc",
            "roomId": "!secret:example.org"
        }))
        .expect("deserialize with roomId");
        assert_eq!(with_room.room_id.as_deref(), Some("!secret:example.org"));

        let without_room: ReadCachedSoundboardAudioRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "mxc": "mxc://example.org/plain"
        }))
        .expect("deserialize without roomId");
        assert_eq!(without_room.room_id, None);
        assert_eq!(without_room.sha256, None);
    }

    #[test]
    fn remote_animated_image_error_projection_maps_all_codes_and_http_status() {
        use tungstn_core::url_preview::RemoteAnimatedImageError;
        use tungstn_ipc_types::{CommandErrorCode, ErrorKind};

        let cases = [
            (
                RemoteAnimatedImageError::UnsupportedScheme,
                CommandErrorCode::RemoteAnimatedImageUnsupportedScheme,
                None,
            ),
            (
                RemoteAnimatedImageError::InvalidUrl,
                CommandErrorCode::RemoteAnimatedImageInvalidUrl,
                None,
            ),
            (
                RemoteAnimatedImageError::BlockedHost,
                CommandErrorCode::RemoteAnimatedImageBlockedHost,
                None,
            ),
            (
                RemoteAnimatedImageError::UnsupportedExtension,
                CommandErrorCode::RemoteAnimatedImageUnsupportedExtension,
                None,
            ),
            (
                RemoteAnimatedImageError::RedirectBlocked,
                CommandErrorCode::RemoteAnimatedImageRedirectBlocked,
                None,
            ),
            (
                RemoteAnimatedImageError::HttpStatus(404),
                CommandErrorCode::RemoteAnimatedImageHttpStatus,
                Some(404),
            ),
            (
                RemoteAnimatedImageError::HttpStatus(503),
                CommandErrorCode::RemoteAnimatedImageHttpStatus,
                Some(503),
            ),
            (
                RemoteAnimatedImageError::TooLarge,
                CommandErrorCode::RemoteAnimatedImageTooLarge,
                None,
            ),
            (
                RemoteAnimatedImageError::UnsupportedMime,
                CommandErrorCode::RemoteAnimatedImageUnsupportedMime,
                None,
            ),
            (
                RemoteAnimatedImageError::InvalidImageHeader,
                CommandErrorCode::RemoteAnimatedImageInvalidImageHeader,
                None,
            ),
            (
                RemoteAnimatedImageError::FrameTooLarge,
                CommandErrorCode::RemoteAnimatedImageFrameTooLarge,
                None,
            ),
            (
                RemoteAnimatedImageError::TooManyFrames,
                CommandErrorCode::RemoteAnimatedImageTooManyFrames,
                None,
            ),
            (
                RemoteAnimatedImageError::TotalPixelLimit,
                CommandErrorCode::RemoteAnimatedImageTotalPixelLimit,
                None,
            ),
            (
                RemoteAnimatedImageError::Timeout,
                CommandErrorCode::RemoteAnimatedImageTimeout,
                None,
            ),
            (
                RemoteAnimatedImageError::Network,
                CommandErrorCode::RemoteAnimatedImageNetworkError,
                None,
            ),
        ];

        for (source, expected_code, expected_status) in cases {
            let projected = project_remote_animated_image_error(source);
            assert!(matches!(projected.kind, ErrorKind::Network));
            assert_eq!(projected.code, Some(expected_code));
            assert_eq!(projected.http_status_code, expected_status);
            assert_eq!(projected.matrix_error_code, None);
            assert_eq!(projected.message, "Preview image unavailable");
        }
    }

    #[test]
    fn handle_fetch_remote_animated_image_never_leaks_url_in_error_or_debug_logs() {
        use std::io::{self, Write};
        use std::sync::Mutex;
        use tracing_subscriber::fmt::MakeWriter;
        use tungstn_ipc_types::{CommandErrorCode, ErrorKind};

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

        let secret_url = "http://secret-host.example/private/path.gif?token=super-secret-xyz";
        let logs = CapturedLogs::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_target(false)
            .with_max_level(tracing::Level::DEBUG)
            .with_writer(logs.clone())
            .finish();

        let err = tracing::subscriber::with_default(subscriber, || {
            tracing::callsite::rebuild_interest_cache();
            let result = tungstn_core::url_preview::fetch_remote_animated_image(secret_url);
            futures_util::FutureExt::now_or_never(result)
                .expect("URL rejection resolves immediately")
                .map_err(project_remote_animated_image_error)
        })
        .expect_err("http URL must be rejected");

        assert!(matches!(err.kind, ErrorKind::Network));
        assert_eq!(
            err.code,
            Some(CommandErrorCode::RemoteAnimatedImageUnsupportedScheme)
        );
        assert_eq!(err.message, "Preview image unavailable");
        assert_eq!(err.http_status_code, None);

        let serialized = serde_json::to_string(&err).expect("serialize CommandError");
        let log_output = String::from_utf8(logs.0.lock().expect("read logs").clone())
            .expect("logs are valid UTF-8");
        for sensitive in ["secret-host.example", "private/path", "super-secret-xyz"] {
            assert!(!serialized.contains(sensitive), "error leaked {sensitive}");
            assert!(!log_output.contains(sensitive), "log leaked {sensitive}");
        }
        assert!(
            log_output.contains("reason=\"unsupported_scheme\"")
                || log_output.contains("reason=unsupported_scheme"),
            "expected static reason code in debug log, got: {log_output:?}"
        );
    }

    #[test]
    fn gif_search_auth_management_requests_require_explicit_camel_case_fields() {
        let status: GifSearchAuthStatusRequest = serde_json::from_value(json!({
            "clientId": "alice"
        }))
        .expect("deserialize status request");
        assert_eq!(status.client_id, "alice");
        assert!(serde_json::from_value::<GifSearchAuthStatusRequest>(json!({})).is_err());
        assert!(
            serde_json::from_value::<GifSearchAuthStatusRequest>(json!({ "clientId": null }))
                .is_err()
        );

        let set_key: SetGifSearchApiKeyRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "expectedBaseUrl": "https://api.klipy.com",
            "apiKey": "test-klipy-key"
        }))
        .expect("deserialize set api key request");
        assert_eq!(set_key.client_id, "alice");
        assert_eq!(set_key.expected_base_url, "https://api.klipy.com");
        assert_eq!(set_key.api_key.as_str(), "test-klipy-key");

        assert!(
            serde_json::from_value::<SetGifSearchApiKeyRequest>(json!({
                "clientId": "alice",
                "expectedBaseUrl": "https://api.klipy.com"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<SetGifSearchApiKeyRequest>(json!({
                "clientId": "alice",
                "apiKey": "test-klipy-key"
            }))
            .is_err()
        );

        let set_mode: SetGifSearchAuthModeRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "mode": "matrix_openid"
        }))
        .expect("deserialize set auth mode request");
        assert_eq!(set_mode.client_id, "alice");
        assert_eq!(set_mode.mode, GifSearchAuthMode::MatrixOpenId);

        assert!(
            serde_json::from_value::<SetGifSearchAuthModeRequest>(json!({
                "clientId": "alice",
                "mode": "unknown_mode"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<SetGifSearchAuthModeRequest>(json!({
                "mode": "none"
            }))
            .is_err()
        );
    }

    #[test]
    fn fetch_gif_search_request_allows_optional_client_id_and_rejects_unknown_endpoint() {
        let with_client: FetchGifSearchRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "expectedBaseUrl": "https://tenor.example/gif-search",
            "endpoint": { "kind": "categories" }
        }))
        .expect("deserialize public gif search with clientId");
        assert_eq!(with_client.client_id.as_deref(), Some("alice"));
        assert_eq!(with_client.endpoint, GifSearchEndpointKind::Categories);

        let without_client: FetchGifSearchRequest = serde_json::from_value(json!({
            "expectedBaseUrl": "https://tenor.example/gif-search",
            "endpoint": { "kind": "search", "query": "wave" }
        }))
        .expect("deserialize public gif search without clientId");
        assert_eq!(without_client.client_id, None);
        assert_eq!(
            without_client.endpoint,
            GifSearchEndpointKind::Search {
                query: "wave".to_owned(),
                limit: 24,
                pos: None,
            }
        );

        let unknown_kind = serde_json::from_value::<FetchGifSearchRequest>(json!({
            "expectedBaseUrl": "https://tenor.example/gif-search",
            "endpoint": { "kind": "arbitrary_path", "path": "/secret" }
        }));
        assert!(unknown_kind.is_err());
    }

    #[test]
    fn gif_search_error_projection_logs_only_static_reason_codes() {
        use std::io::{self, Write};
        use std::sync::Mutex;
        use tracing_subscriber::fmt::MakeWriter;
        use tungstn_core::gif_search::GifSearchError;
        use tungstn_ipc_types::ErrorKind;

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

        let logs = CapturedLogs::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_target(false)
            .with_max_level(tracing::Level::DEBUG)
            .with_writer(logs.clone())
            .finish();

        let projected = tracing::subscriber::with_default(subscriber, || {
            tracing::callsite::rebuild_interest_cache();
            super::super::project_gif_search_error(GifSearchError::UrlMismatch)
        });
        assert!(matches!(projected.kind, ErrorKind::InvalidArguments));
        assert!(projected.message.contains("mismatched"));

        let invalid_key = super::super::project_gif_search_error(GifSearchError::InvalidApiKey);
        assert!(matches!(invalid_key.kind, ErrorKind::InvalidArguments));
        let api_key_missing = super::super::project_gif_search_error(GifSearchError::ApiKeyMissing);
        assert!(matches!(api_key_missing.kind, ErrorKind::InvalidArguments));
        assert!(api_key_missing.message.contains("no saved key"));
        let unavailable =
            super::super::project_gif_search_error(GifSearchError::StorageProtectionUnavailable);
        assert!(matches!(unavailable.kind, ErrorKind::Storage));
        let store_failed =
            super::super::project_gif_search_error(GifSearchError::CredentialStoreFailed);
        assert!(matches!(store_failed.kind, ErrorKind::Storage));

        let log_output = String::from_utf8(logs.0.lock().expect("read logs").clone())
            .expect("logs are valid UTF-8");
        assert!(
            log_output.contains("reason=\"url_mismatch\"")
                || log_output.contains("reason=url_mismatch"),
            "expected static reason code, got: {log_output:?}"
        );
    }
}
