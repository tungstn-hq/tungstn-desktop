mod support;

use serde_json::json;
use support::*;
use tungstn_core::error::CoreError;
use wiremock::Request;

#[tokio::test]
async fn avatars_remove_metadata_and_derive_mime_from_content() {
    let original = include_bytes!("../../../tungstn-image-upload/tests/fixtures/private.png");
    for api in AvatarApi::ALL {
        let fixture = AvatarFixture::joined_space().await;
        fixture.mock_media_config_ok(MAX_UPLOAD_SIZE).await;
        fixture.mock_upload_ok().await;
        fixture.mock_avatar_state_ok().await;
        api.set_avatar(&fixture, Some((original.to_vec(), "not-a-mime".into())))
            .await
            .expect("detected PNG");
        let requests = fixture.avatar_requests().await;
        let upload = requests
            .iter()
            .find(|r| r.method.as_str() == "POST")
            .expect("avatar upload");
        assert_eq!(
            upload.headers.get("content-type").expect("MIME"),
            "image/png"
        );
        assert!(!upload.body.windows(7).any(|v| v == b"PRIVATE"));
        assert_ne!(upload.body, original);
        let expected =
            tungstn_core::image_upload::prepare_required_image(original.to_vec(), "image/png")
                .await
                .expect("prepare");
        assert_eq!(upload.body, expected.bytes);
    }
}

#[tokio::test]
async fn all_avatar_apis_preserve_upload_sequence_and_payload() {
    for api in AvatarApi::ALL {
        let fixture = AvatarFixture::joined_space().await;
        fixture.mock_media_config_ok(MAX_UPLOAD_SIZE).await;
        fixture.mock_upload_ok().await;
        fixture.mock_avatar_state_ok().await;

        api.set_avatar(
            &fixture,
            Some((AVATAR_BYTES.to_vec(), AVATAR_MIME_TYPE.to_owned())),
        )
        .await
        .unwrap_or_else(|error| panic!("{api:?} avatar upload should succeed: {error}"));

        let requests = fixture.avatar_requests().await;
        let [config, upload, state] = requests.as_slice() else {
            panic!(
                "{api:?} should perform config, upload, and state requests in order; got {}",
                requests.len()
            );
        };
        assert_request(config, "GET", MEDIA_CONFIG_PATH, api, "media config");
        assert_request(upload, "POST", MEDIA_UPLOAD_PATH, api, "media upload");
        assert_eq!(
            upload
                .headers
                .get("content-type")
                .and_then(|value| value.to_str().ok()),
            Some(AVATAR_MIME_TYPE),
            "{api:?} media upload MIME type"
        );
        assert_eq!(
            upload.body, AVATAR_BYTES,
            "{api:?} media upload must preserve exact bytes"
        );
        assert_request(state, "PUT", AVATAR_STATE_PATH, api, "avatar state");
        assert_eq!(
            state
                .body_json::<serde_json::Value>()
                .expect("avatar state request body should be JSON"),
            json!({
                "info": {
                    "mimetype": AVATAR_MIME_TYPE,
                },
                "url": AVATAR_MXC_URI,
            }),
            "{api:?} avatar state must preserve the uploaded MXC URI and MIME metadata"
        );
    }
}

#[tokio::test]
async fn all_avatar_apis_remove_avatar_with_exact_null_url_state_only() {
    for api in AvatarApi::ALL {
        let fixture = AvatarFixture::joined_space().await;
        fixture.mock_avatar_state_ok().await;

        api.set_avatar(&fixture, None)
            .await
            .unwrap_or_else(|error| panic!("{api:?} avatar removal should succeed: {error}"));

        let requests = fixture.avatar_requests().await;
        let [state] = requests.as_slice() else {
            panic!(
                "{api:?} removal should perform exactly one state request; got {}",
                requests.len()
            );
        };
        assert_request(state, "PUT", AVATAR_STATE_PATH, api, "avatar removal");
        assert_eq!(
            state
                .body_json::<serde_json::Value>()
                .expect("avatar removal request body should be JSON"),
            json!({ "url": null }),
            "{api:?} avatar removal must preserve the pinned Ruma null-URL content"
        );
    }
}

#[tokio::test]
async fn all_avatar_apis_reject_damaged_images_before_requests() {
    for api in AvatarApi::ALL {
        let fixture = AvatarFixture::joined_space().await;

        let error = api
            .set_avatar(
                &fixture,
                Some((b"\x89PNGbroken".to_vec(), "image/png".to_owned())),
            )
            .await
            .expect_err("damaged avatar should fail");
        assert!(matches!(error, CoreError::ImagePreparation(_)));

        assert!(
            fixture.avatar_requests().await.is_empty(),
            "{api:?} damaged image must fail before media config, upload, or state requests"
        );
    }
}

#[tokio::test]
async fn all_avatar_apis_stop_after_media_config_failure() {
    const ERROR_MESSAGE: &str = "Media configuration is unavailable";

    for api in AvatarApi::ALL {
        let fixture = AvatarFixture::joined_space().await;
        fixture
            .mock_media_config_error("M_FORBIDDEN", ERROR_MESSAGE)
            .await;

        let error = api
            .set_avatar(
                &fixture,
                Some((AVATAR_BYTES.to_vec(), AVATAR_MIME_TYPE.to_owned())),
            )
            .await
            .expect_err("media-config failure should abort the avatar upload");
        assert_matrix_api_error(error, "M_FORBIDDEN", "403", ERROR_MESSAGE, api);

        let requests = fixture.avatar_requests().await;
        let [config] = requests.as_slice() else {
            panic!(
                "{api:?} config failure should stop after one config request; got {}",
                requests.len()
            );
        };
        assert_request(config, "GET", MEDIA_CONFIG_PATH, api, "media config");
    }
}

#[tokio::test]
async fn all_avatar_apis_stop_before_upload_when_media_exceeds_server_limit() {
    const MAX_BYTES: u64 = 3;
    const CURRENT_BYTES: u64 = AVATAR_BYTES.len() as u64;

    for api in AvatarApi::ALL {
        let fixture = AvatarFixture::joined_space().await;
        fixture.mock_media_config_ok(MAX_BYTES).await;

        let error = api
            .set_avatar(
                &fixture,
                Some((AVATAR_BYTES.to_vec(), AVATAR_MIME_TYPE.to_owned())),
            )
            .await
            .expect_err("over-limit avatar should fail before upload");
        let CoreError::MediaTooLarge { max, current, msg } = error else {
            panic!("{api:?} over-limit avatar should retain MediaTooLarge metadata");
        };
        assert_eq!(max, MAX_BYTES, "{api:?} maximum upload size");
        assert_eq!(current, CURRENT_BYTES, "{api:?} attempted upload size");
        assert_eq!(
            msg,
            format!(
                "The provided media is too large to upload. Maximum upload file size is \
                 {MAX_BYTES} bytes, tried to upload {CURRENT_BYTES} bytes"
            ),
            "{api:?} over-limit error message"
        );

        let requests = fixture.avatar_requests().await;
        let [config] = requests.as_slice() else {
            panic!(
                "{api:?} over-limit avatar should stop after config; got {} requests",
                requests.len()
            );
        };
        assert_request(config, "GET", MEDIA_CONFIG_PATH, api, "media config");
    }
}

#[tokio::test]
async fn all_avatar_apis_stop_before_state_when_upload_fails() {
    const ERROR_MESSAGE: &str = "Media uploads are disabled";

    for api in AvatarApi::ALL {
        let fixture = AvatarFixture::joined_space().await;
        fixture.mock_media_config_ok(MAX_UPLOAD_SIZE).await;
        fixture
            .mock_upload_error("M_FORBIDDEN", ERROR_MESSAGE)
            .await;

        let error = api
            .set_avatar(
                &fixture,
                Some((AVATAR_BYTES.to_vec(), AVATAR_MIME_TYPE.to_owned())),
            )
            .await
            .expect_err("upload failure should abort before avatar state");
        assert_matrix_api_error(error, "M_FORBIDDEN", "403", ERROR_MESSAGE, api);

        let requests = fixture.avatar_requests().await;
        let [config, upload] = requests.as_slice() else {
            panic!(
                "{api:?} upload failure should stop after config and upload; got {}",
                requests.len()
            );
        };
        assert_request(config, "GET", MEDIA_CONFIG_PATH, api, "media config");
        assert_request(upload, "POST", MEDIA_UPLOAD_PATH, api, "media upload");
        assert_eq!(
            upload
                .headers
                .get("content-type")
                .and_then(|value| value.to_str().ok()),
            Some(AVATAR_MIME_TYPE),
            "{api:?} failed upload MIME type"
        );
        assert_eq!(
            upload.body, AVATAR_BYTES,
            "{api:?} failed upload must preserve exact bytes"
        );
    }
}

#[tokio::test]
async fn all_avatar_apis_preserve_final_state_error_after_successful_upload() {
    const ERROR_MESSAGE: &str = "Room avatars are locked";

    for api in AvatarApi::ALL {
        let fixture = AvatarFixture::joined_space().await;
        fixture.mock_media_config_ok(MAX_UPLOAD_SIZE).await;
        fixture.mock_upload_ok().await;
        fixture
            .mock_avatar_state_error("M_FORBIDDEN", ERROR_MESSAGE)
            .await;

        let error = api
            .set_avatar(
                &fixture,
                Some((AVATAR_BYTES.to_vec(), AVATAR_MIME_TYPE.to_owned())),
            )
            .await
            .expect_err("avatar state failure should propagate");
        assert_matrix_api_error(error, "M_FORBIDDEN", "403", ERROR_MESSAGE, api);

        let requests = fixture.avatar_requests().await;
        let [config, upload, state] = requests.as_slice() else {
            panic!(
                "{api:?} state failure should retain the completed config and upload requests; \
                 got {}",
                requests.len()
            );
        };
        assert_request(config, "GET", MEDIA_CONFIG_PATH, api, "media config");
        assert_request(upload, "POST", MEDIA_UPLOAD_PATH, api, "media upload");
        assert_eq!(
            upload.body, AVATAR_BYTES,
            "{api:?} upload should complete before the state failure"
        );
        assert_request(state, "PUT", AVATAR_STATE_PATH, api, "avatar state");
        assert_eq!(
            state
                .body_json::<serde_json::Value>()
                .expect("failed avatar state request body should be JSON"),
            json!({
                "info": {
                    "mimetype": AVATAR_MIME_TYPE,
                },
                "url": AVATAR_MXC_URI,
            }),
            "{api:?} failed state request must retain uploaded avatar metadata"
        );
    }
}

fn assert_request(
    request: &Request,
    expected_method: &str,
    expected_path: &str,
    api: AvatarApi,
    stage: &str,
) {
    assert_eq!(request.method.as_str(), expected_method, "{api:?} {stage}");
    assert_eq!(request.url.path(), expected_path, "{api:?} {stage}");
    assert_eq!(request.url.query(), None, "{api:?} {stage}");
}

fn assert_matrix_api_error(
    error: CoreError,
    expected_kind: &str,
    expected_code: &str,
    expected_message: &str,
    api: AvatarApi,
) {
    let display = error.to_string();
    let CoreError::MatrixApi { kind, code, msg } = error else {
        panic!("{api:?} should retain Matrix API error metadata");
    };
    assert_eq!(
        display,
        format!("matrix API error ({expected_kind}): {expected_message}"),
        "{api:?} Matrix error display"
    );
    assert_eq!(kind, expected_kind, "{api:?} Matrix error kind");
    assert_eq!(code.as_deref(), Some(expected_code), "{api:?} HTTP status");
    assert_eq!(msg, expected_message, "{api:?} Matrix error message");
}
