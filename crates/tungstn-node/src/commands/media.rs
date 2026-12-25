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
use tungstn_ipc_types::{
    AuthenticatedGifSearchResponse, GifSearchAuthMode, GifSearchAuthStatus, GifSearchEndpointKind,
    SoundboardAudioResponse, SoundboardPrefetchItem, SoundboardPrefetchResult, UrlPreview,
};
use zeroize::Zeroizing;

use super::error_projection::{map_soundboard_error, sanitize_err};
use crate::error::{CommandError, ErrorKind, Result};
use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaResponse {
    /// Base64-encoded media bytes.
    pub data: String,
    pub mime_type: String,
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

    use super::project_read_cached_soundboard_audio_error;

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
