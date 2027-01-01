use std::sync::Arc;

use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
    ruma::{
        OwnedMxcUri, UInt, api::client::media::get_content_thumbnail::v3::Method,
        events::room::MediaSource,
    },
};
use tokio_util::sync::CancellationToken;

use super::ClientSession;
use crate::error::{CoreError, Result};
use crate::media_download::{CompletedMediaDownload, MediaDownloadFailure, MediaDownloadRequest};
use crate::media_range::{MediaRangeError, MediaRangeRequest, MediaRangeResult};

/// Media request failures that callers project into their stable transport errors.
#[derive(Debug, thiserror::Error)]
pub enum MediaFetchError {
    #[error("Invalid thumbnail {field}")]
    InvalidThumbnailDimension { field: &'static str },
    #[error("Invalid thumbnail resize method")]
    InvalidThumbnailMethod,
    #[error("Invalid media source")]
    InvalidMediaSource,
    #[error(transparent)]
    Sdk(#[from] matrix_sdk::Error),
}

/// Generation-bound Matrix media operations.
///
/// This handle keeps one authenticated session generation and exposes only
/// SDK-free inputs and byte responses.
#[derive(Clone)]
pub struct MediaHandle {
    session: Arc<ClientSession>,
    retired: CancellationToken,
}

impl MediaHandle {
    pub(super) fn new(session: Arc<ClientSession>, retired: CancellationToken) -> Self {
        Self { session, retired }
    }

    /// Stream a plain or V2 E2EE Matrix media attachment to a verified file in
    /// the private staging directory, cancelling automatically if either the
    /// download token or this client generation's retirement token fires.
    pub async fn download_to_staged_file(
        &self,
        request: MediaDownloadRequest,
    ) -> std::result::Result<CompletedMediaDownload, MediaDownloadFailure> {
        crate::media_download::download_to_staged_file(
            &self.session.client,
            self.retired.clone(),
            request,
        )
        .await
    }

    /// Fetch a bounded HTTP byte range (or `HEAD` probe) for an unencrypted
    /// `mxc://` resource, cancelling automatically if this client generation's
    /// retirement token fires.
    pub async fn fetch_range(
        &self,
        request: MediaRangeRequest,
    ) -> std::result::Result<MediaRangeResult, MediaRangeError> {
        crate::media_range::fetch_media_range(&self.session.client, self.retired.clone(), request)
            .await
    }

    /// Load the homeserver's current media upload limit.
    pub async fn max_upload_size(&self) -> Result<u64> {
        Ok(u64::from(
            self.session.client.load_or_fetch_max_upload_size().await?,
        ))
    }

    /// Fetch a full unencrypted MXC media resource.
    pub async fn fetch(&self, url: &str) -> std::result::Result<Vec<u8>, MediaFetchError> {
        let mxc_uri = parse_mxc_uri(url)?;
        let request = MediaRequestParameters {
            source: MediaSource::Plain(mxc_uri),
            format: MediaFormat::File,
        };
        Ok(self
            .session
            .client
            .media()
            .get_media_content(&request, true)
            .await?)
    }

    /// Fetch a thumbnail using the Matrix SDK's media cache and authentication.
    pub async fn fetch_thumbnail(
        &self,
        url: &str,
        width: u32,
        height: u32,
        method: Option<&str>,
        animated: bool,
    ) -> std::result::Result<Vec<u8>, MediaFetchError> {
        let request = thumbnail_request_parameters(url, width, height, method, animated)?;
        Ok(self
            .session
            .client
            .media()
            .get_media_content(&request, true)
            .await?)
    }

    /// Fetch a serialized plain or encrypted Matrix media source.
    pub async fn fetch_source(
        &self,
        source_json: &str,
    ) -> std::result::Result<Vec<u8>, MediaFetchError> {
        let source: MediaSource =
            serde_json::from_str(source_json).map_err(|_| MediaFetchError::InvalidMediaSource)?;
        let uri = match &source {
            MediaSource::Plain(uri) => uri,
            MediaSource::Encrypted(file) => &file.url,
        };
        crate::media::validated_mxc(uri.as_str()).ok_or(MediaFetchError::InvalidMediaSource)?;
        let request = MediaRequestParameters {
            source,
            format: MediaFormat::File,
        };
        Ok(self
            .session
            .client
            .media()
            .get_media_content(&request, true)
            .await?)
    }

    async fn read_cached_emoticon(
        &self,
        request: &MediaRequestParameters,
    ) -> Result<Option<(Vec<u8>, String)>> {
        match self
            .session
            .client
            .media()
            .get_cached_media_content(request)
            .await
        {
            Ok(Some(bytes)) => {
                if crate::emoji_cache::valid_blob(&bytes)
                    && crate::media::valid_emoticon_dimensions(&bytes)
                {
                    let mime = crate::media::detect_image_mime(&bytes).to_owned();
                    Ok(Some((bytes, mime)))
                } else {
                    Err(CoreError::msg("Unsupported emoji image"))
                }
            }
            Ok(None) => Ok(None),
            Err(error) => {
                tracing::debug!(%error, "Failed to read SDK media cache for emoticon");
                Ok(None)
            }
        }
    }

    async fn cache_validated_emoticon(&self, request: &MediaRequestParameters, bytes: &[u8]) {
        if let Ok(store) = self.session.client.media_store().lock().await
            && let Err(error) = store
                .add_media_content(
                    request,
                    bytes.to_vec(),
                    matrix_sdk_base::media::store::IgnoreMediaRetentionPolicy::No,
                )
                .await
        {
            tracing::debug!(%error, "Failed to cache validated emoticon media");
        }
    }

    /// Fetch an unencrypted emoticon image through the bounded interactive emoticon pipeline
    /// (isolated semaphore, 8 MiB streaming cap, 15s timeout, raster MIME allowlist, and
    /// header/animation dimension bounds).
    ///
    /// Performs a cache-only lookup in the SDK media store first. Invalid cached bytes are
    /// rejected directly without re-fetching; freshly validated downloads are cached back
    /// into the SDK media store.
    pub async fn fetch_emoticon(&self, url: &str) -> Result<(Vec<u8>, String)> {
        let validated = crate::media::validated_mxc(url)
            .ok_or_else(|| CoreError::InvalidInput("Invalid emoji media URL".to_owned()))?;
        let request = MediaRequestParameters {
            source: MediaSource::Plain(OwnedMxcUri::from(validated)),
            format: MediaFormat::File,
        };

        if let Some(cached) = self.read_cached_emoticon(&request).await? {
            return Ok(cached);
        }

        let (bytes, mime) =
            crate::emoji_cache::fetch_interactive_emoticon_media(&self.session.client, validated)
                .await?;
        self.cache_validated_emoticon(&request, &bytes).await;
        Ok((bytes, mime))
    }

    /// Fetch an unencrypted emoticon thumbnail through the bounded interactive emoticon
    /// pipeline (isolated semaphore, 8 MiB streaming cap, 15s timeout, raster MIME allowlist,
    /// and header/animation dimension bounds) with `width` and `height` capped at `256`.
    pub async fn fetch_emoticon_thumbnail(
        &self,
        url: &str,
        width: u32,
        height: u32,
        method: Option<&str>,
        animated: bool,
    ) -> Result<(Vec<u8>, String)> {
        let validated = crate::media::validated_mxc(url)
            .ok_or_else(|| CoreError::InvalidInput("Invalid emoji media URL".to_owned()))?;
        let parsed_method = thumbnail_method(method)
            .map_err(|_| CoreError::InvalidInput("Invalid thumbnail resize method".to_owned()))?;
        let width_uint = emoticon_thumbnail_uint(width, "width")?;
        let height_uint = emoticon_thumbnail_uint(height, "height")?;

        let mut settings =
            MediaThumbnailSettings::with_method(parsed_method, width_uint, height_uint);
        settings.animated = animated;
        let request = MediaRequestParameters {
            source: MediaSource::Plain(OwnedMxcUri::from(validated)),
            format: MediaFormat::Thumbnail(settings.clone()),
        };

        if let Some(cached) = self.read_cached_emoticon(&request).await? {
            return Ok(cached);
        }

        let (bytes, mime) = crate::emoji_cache::fetch_interactive_emoticon_thumbnail(
            &self.session.client,
            validated,
            &settings,
        )
        .await?;
        self.cache_validated_emoticon(&request, &bytes).await;
        Ok((bytes, mime))
    }
}

const MAX_EMOTICON_THUMBNAIL_DIMENSION: u32 = 256;

fn emoticon_thumbnail_uint(value: u32, field: &'static str) -> Result<UInt> {
    if value == 0 || value > MAX_EMOTICON_THUMBNAIL_DIMENSION {
        return Err(CoreError::InvalidInput(format!(
            "Invalid thumbnail {field}"
        )));
    }
    UInt::new(u64::from(value))
        .ok_or_else(|| CoreError::InvalidInput(format!("Invalid thumbnail {field}")))
}

fn parse_mxc_uri(url: &str) -> std::result::Result<OwnedMxcUri, MediaFetchError> {
    let normalized = if url.starts_with("mxc://") {
        url.to_owned()
    } else {
        format!("mxc://{}", url.trim_start_matches("mxc:"))
    };
    crate::media::validated_mxc(&normalized)
        .map(OwnedMxcUri::from)
        .ok_or(MediaFetchError::InvalidMediaSource)
}

fn thumbnail_uint(value: u32, field: &'static str) -> std::result::Result<UInt, MediaFetchError> {
    if value == 0 || value > 8192 {
        return Err(MediaFetchError::InvalidThumbnailDimension { field });
    }
    UInt::new(u64::from(value)).ok_or(MediaFetchError::InvalidThumbnailDimension { field })
}

fn thumbnail_method(value: Option<&str>) -> std::result::Result<Method, MediaFetchError> {
    match value.unwrap_or("scale").to_ascii_lowercase().as_str() {
        "scale" => Ok(Method::Scale),
        "crop" => Ok(Method::Crop),
        _ => Err(MediaFetchError::InvalidThumbnailMethod),
    }
}

fn thumbnail_request_parameters(
    mxc_uri: &str,
    width: u32,
    height: u32,
    method: Option<&str>,
    animated: bool,
) -> std::result::Result<MediaRequestParameters, MediaFetchError> {
    let mut settings = MediaThumbnailSettings::with_method(
        thumbnail_method(method)?,
        thumbnail_uint(width, "width")?,
        thumbnail_uint(height, "height")?,
    );
    settings.animated = animated;

    Ok(MediaRequestParameters {
        source: MediaSource::Plain(parse_mxc_uri(mxc_uri)?),
        format: MediaFormat::Thumbnail(settings),
    })
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        media::MediaFormat,
        ruma::{events::room::MediaSource, uint},
    };

    use super::*;

    #[test]
    fn thumbnail_policy_builds_scale_and_crop_requests() {
        let scale = thumbnail_request_parameters(
            "mxc://example.org/media",
            1600,
            1200,
            Some("scale"),
            false,
        )
        .expect("scale request");
        match scale.format {
            MediaFormat::Thumbnail(settings) => {
                assert_eq!(settings.method, Method::Scale);
                assert_eq!(settings.width, uint!(1600));
                assert_eq!(settings.height, uint!(1200));
                assert!(!settings.animated);
            }
            MediaFormat::File => panic!("thumbnail request should not use full media"),
        }

        let crop = thumbnail_request_parameters("example.org/media", 400, 300, Some("crop"), true)
            .expect("crop request");
        assert!(matches!(
            crop.source,
            MediaSource::Plain(uri) if uri.as_str() == "mxc://example.org/media"
        ));
        assert!(matches!(
            crop.format,
            MediaFormat::Thumbnail(settings)
                if settings.method == Method::Crop && settings.animated
        ));
    }

    #[test]
    fn thumbnail_policy_rejects_invalid_dimensions_and_methods() {
        assert!(matches!(
            thumbnail_request_parameters("mxc://example.org/media", 0, 300, None, false),
            Err(MediaFetchError::InvalidThumbnailDimension { field: "width" })
        ));
        assert!(matches!(
            thumbnail_request_parameters(
                "mxc://example.org/media",
                400,
                9000,
                Some("scale"),
                false,
            ),
            Err(MediaFetchError::InvalidThumbnailDimension { field: "height" })
        ));
        assert!(matches!(
            thumbnail_request_parameters(
                "mxc://example.org/media",
                400,
                300,
                Some("stretch"),
                false,
            ),
            Err(MediaFetchError::InvalidThumbnailMethod)
        ));
    }

    #[tokio::test]
    async fn media_handle_with_bounded_fetcher_makes_single_attempt_on_502() {
        use matrix_sdk::{
            config::RequestConfig, ruma::api::MatrixVersion, test_utils::mocks::MatrixMockServer,
        };
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        let server = MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .server_versions(vec![MatrixVersion::V1_11])
            .on_builder(|builder| {
                builder
                    .request_config(RequestConfig::new().retry_limit(3))
                    .media_fetcher(Arc::new(crate::auth::client_factory::BoundedMediaFetcher))
            })
            .build()
            .await;
        let handle = MediaHandle::new(
            Arc::new(ClientSession::new("test".into(), client, None)),
            CancellationToken::new(),
        );

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/thumbnail/remote.example/avatar502",
            ))
            .respond_with(ResponseTemplate::new(502).set_body_string("Bad Gateway"))
            .expect(1)
            .mount(&server)
            .await;

        handle
            .fetch_thumbnail(
                "mxc://remote.example/avatar502",
                96,
                96,
                Some("crop"),
                false,
            )
            .await
            .expect_err("thumbnail 502 should fail without SDK retries");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/remote.example/original502",
            ))
            .respond_with(ResponseTemplate::new(502).set_body_string("Bad Gateway"))
            .expect(1)
            .mount(&server)
            .await;

        handle
            .fetch("mxc://remote.example/original502")
            .await
            .expect_err("file 502 should fail without SDK retries");
    }

    fn png_fixture(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::with_capacity(45);
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&13_u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        out.extend_from_slice(&0_u32.to_be_bytes());
        out.extend_from_slice(b"IEND");
        out.extend_from_slice(&[0xae, 0x42, 0x60, 0x82]);
        out
    }

    #[tokio::test]
    async fn fetch_emoticon_caches_validated_raster_and_rejects_unvalidated_cache_and_bombs() {
        use matrix_sdk::{ruma::api::MatrixVersion, test_utils::mocks::MatrixMockServer};
        use matrix_sdk_base::media::store::IgnoreMediaRetentionPolicy;
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        let server = MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .server_versions(vec![MatrixVersion::V1_11])
            .build()
            .await;
        let handle = MediaHandle::new(
            Arc::new(ClientSession::new("test".into(), client.clone(), None)),
            CancellationToken::new(),
        );

        // Reject invalid MXC URIs (including bare strings without mxc:// or >255 media_id).
        for invalid in [
            "example.org/no_scheme",
            "mxc://example.org/",
            "mxc://../config",
            &format!("mxc://example.org/{}", "a".repeat(256)),
        ] {
            let err = handle
                .fetch_emoticon(invalid)
                .await
                .expect_err("invalid MXC must be rejected");
            assert!(
                matches!(err, CoreError::InvalidInput(_)),
                "expected InvalidInput for {invalid}, got {err:?}"
            );
        }

        // Valid PNG is fetched once and served from the SDK media store on the second call.
        let png = png_fixture(64, 64);
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/cached_emoji",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(png.clone()))
            .expect(1)
            .mount(&server)
            .await;

        let first = handle
            .fetch_emoticon("mxc://example.org/cached_emoji")
            .await
            .expect("first fetch should succeed");
        assert_eq!(first, (png.clone(), "image/png".to_owned()));

        let second = handle
            .fetch_emoticon("mxc://example.org/cached_emoji")
            .await
            .expect("second fetch should hit SDK cache without network");
        assert_eq!(second, (png, "image/png".to_owned()));

        // Pre-populated invalid cache entries (e.g., SVG or decompression bomb from generic media)
        // must be rejected directly without triggering a network re-fetch.
        let bad_uri = "mxc://example.org/cached_svg";
        let bad_request = MediaRequestParameters {
            source: MediaSource::Plain(OwnedMxcUri::from(bad_uri)),
            format: MediaFormat::File,
        };
        client
            .media_store()
            .lock()
            .await
            .expect("media store lock")
            .add_media_content(
                &bad_request,
                b"<svg xmlns='http://www.w3.org/2000/svg'/>".to_vec(),
                IgnoreMediaRetentionPolicy::No,
            )
            .await
            .expect("seed invalid cache entry");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/cached_svg",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(png_fixture(64, 64)))
            .expect(0)
            .mount(&server)
            .await;

        handle
            .fetch_emoticon(bad_uri)
            .await
            .expect_err("cached SVG must be rejected without network re-fetch");

        // Decompression-bomb PNG is rejected and never cached.
        let bomb_uri = "mxc://example.org/bomb_png";
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/bomb_png",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(png_fixture(10_000, 10_000)))
            .expect(1)
            .mount(&server)
            .await;

        handle
            .fetch_emoticon(bomb_uri)
            .await
            .expect_err("decompression bomb must be rejected");

        let bomb_cached = client
            .media()
            .get_cached_media_content(&MediaRequestParameters {
                source: MediaSource::Plain(OwnedMxcUri::from(bomb_uri)),
                format: MediaFormat::File,
            })
            .await
            .expect("cache lookup");
        assert!(bomb_cached.is_none(), "rejected bomb must not be cached");
    }

    #[tokio::test]
    async fn fetch_emoticon_thumbnail_validates_params_caches_and_rejects_invalid_cache_and_bombs()
    {
        use matrix_sdk::{ruma::api::MatrixVersion, test_utils::mocks::MatrixMockServer};
        use matrix_sdk_base::media::store::IgnoreMediaRetentionPolicy;
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        let server = MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .server_versions(vec![MatrixVersion::V1_11])
            .build()
            .await;
        let handle = MediaHandle::new(
            Arc::new(ClientSession::new("test".into(), client.clone(), None)),
            CancellationToken::new(),
        );

        // Reject invalid MXC, dimensions outside 1..=256, and unsupported resize methods.
        for (url, w, h, resize_method) in [
            ("example.org/no_scheme", 64, 64, None),
            ("mxc://../config", 64, 64, None),
            ("mxc://example.org/ok", 0, 64, None),
            ("mxc://example.org/ok", 257, 64, None),
            ("mxc://example.org/ok", 64, 0, None),
            ("mxc://example.org/ok", 64, 257, None),
            ("mxc://example.org/ok", 64, 64, Some("stretch")),
        ] {
            let err = handle
                .fetch_emoticon_thumbnail(url, w, h, resize_method, false)
                .await
                .expect_err("invalid thumbnail parameter must fail");
            assert!(
                matches!(err, CoreError::InvalidInput(_)),
                "expected InvalidInput for ({url}, {w}, {h}, {resize_method:?}), got {err:?}"
            );
        }

        // Valid thumbnail is fetched once and served from SDK cache on the second call.
        let thumb_png = png_fixture(64, 64);
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/thumbnail/example.org/cached_thumb",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(thumb_png.clone()))
            .expect(1)
            .mount(&server)
            .await;

        let first = handle
            .fetch_emoticon_thumbnail(
                "mxc://example.org/cached_thumb",
                64,
                64,
                Some("scale"),
                true,
            )
            .await
            .expect("first thumbnail fetch should succeed");
        assert_eq!(first, (thumb_png.clone(), "image/png".to_owned()));

        let second = handle
            .fetch_emoticon_thumbnail(
                "mxc://example.org/cached_thumb",
                64,
                64,
                Some("scale"),
                true,
            )
            .await
            .expect("second thumbnail fetch should hit SDK cache without network");
        assert_eq!(second, (thumb_png, "image/png".to_owned()));

        // Pre-populated invalid cached thumbnail fails directly without network re-fetch.
        let bad_uri = "mxc://example.org/cached_bad_thumb";
        let mut settings = MediaThumbnailSettings::with_method(Method::Crop, uint!(96), uint!(96));
        settings.animated = false;
        let bad_request = MediaRequestParameters {
            source: MediaSource::Plain(OwnedMxcUri::from(bad_uri)),
            format: MediaFormat::Thumbnail(settings),
        };
        client
            .media_store()
            .lock()
            .await
            .expect("media store lock")
            .add_media_content(
                &bad_request,
                png_fixture(10_000, 10_000),
                IgnoreMediaRetentionPolicy::No,
            )
            .await
            .expect("seed invalid cached thumbnail");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/thumbnail/example.org/cached_bad_thumb",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(png_fixture(96, 96)))
            .expect(0)
            .mount(&server)
            .await;

        handle
            .fetch_emoticon_thumbnail(bad_uri, 96, 96, Some("crop"), false)
            .await
            .expect_err("cached bomb thumbnail must be rejected without network re-fetch");

        // Decompression-bomb thumbnail from server is rejected and never cached.
        let bomb_uri = "mxc://example.org/bomb_thumb";
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/thumbnail/example.org/bomb_thumb",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(png_fixture(10_000, 10_000)))
            .expect(1)
            .mount(&server)
            .await;

        handle
            .fetch_emoticon_thumbnail(bomb_uri, 64, 64, None, false)
            .await
            .expect_err("bomb thumbnail must be rejected");
    }
}
