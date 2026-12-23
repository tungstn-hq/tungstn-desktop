use std::sync::Arc;

use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
    ruma::{
        OwnedMxcUri, UInt, api::client::media::get_content_thumbnail::v3::Method,
        events::room::MediaSource,
    },
};

use super::ClientSession;
use crate::error::Result;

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
}

impl MediaHandle {
    pub(super) fn new(session: Arc<ClientSession>) -> Self {
        Self { session }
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
        let handle = MediaHandle::new(Arc::new(ClientSession::new("test".into(), client, None)));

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
}
