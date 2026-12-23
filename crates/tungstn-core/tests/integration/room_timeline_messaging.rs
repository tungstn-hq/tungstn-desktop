mod support;

use serde_json::json;
use sha2::{Digest, Sha256};
use support::{
    EDIT_TARGET, MessagingApi, MessagingFixture, ObservedRequest, REACTION_TARGET,
    REDACTION_TARGET, REPLY_TARGET, SENT_EVENT_ID, UPLOAD_PLAINTEXT, UPLOADED_MXC,
    uploaded_without_source,
};
use tungstn_core::error::CoreError;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

#[tokio::test]
async fn plaintext_and_encrypted_images_upload_only_prepared_bytes() {
    use std::io::Read;
    for (original, mime) in [
        (
            include_bytes!("../../../tungstn-image-upload/tests/fixtures/private.jpeg").as_slice(),
            "image/jpeg",
        ),
        (
            include_bytes!("../../../tungstn-image-upload/tests/fixtures/arot-restarts.jpeg")
                .as_slice(),
            "image/jpeg",
        ),
        (
            include_bytes!("../../../tungstn-image-upload/tests/fixtures/tiff-multipage.tiff")
                .as_slice(),
            "image/tiff",
        ),
        (
            include_bytes!("../../../tungstn-image-upload/tests/fixtures/bmp-v5-profile.bmp")
                .as_slice(),
            "image/bmp",
        ),
    ] {
        let expected =
            tungstn_core::image_upload::prepare_image_upload(original.to_vec(), "image/gif")
                .await
                .expect("prepare fixture");
        assert_ne!(expected.bytes, original);
        for encrypted in [false, true] {
            let fixture = if encrypted {
                MessagingFixture::encrypted().await
            } else {
                MessagingFixture::joined().await
            };
            fixture
                .server
                .mock_authenticated_media_config()
                .ok_default()
                .expect(1)
                .mount()
                .await;
            fixture
                .server
                .mock_upload()
                .expect_mime_type(if encrypted {
                    "application/octet-stream"
                } else {
                    mime
                })
                .ok(matrix_sdk::ruma::mxc_uri!("mxc://example.org/uploaded"))
                .expect(1)
                .mount()
                .await;
            let uploaded = fixture
                .handle
                .timeline()
                .upload_attachment(tungstn_core::room::RoomAttachmentUpload {
                    filename: "misleading.gif".into(),
                    mime_type: "image/gif".into(),
                    data: original.to_vec(),
                })
                .await
                .expect("image upload");
            assert_eq!(uploaded.filename, "misleading.gif");
            assert_eq!(uploaded.mime_type, mime);
            assert_eq!(uploaded.size, expected.bytes.len() as u64);
            let report = uploaded
                .metadata_removal
                .as_ref()
                .expect("local removal report");
            assert_eq!(
                report.removed_count,
                expected
                    .metadata_removal
                    .as_ref()
                    .expect("expected report")
                    .removed_count
            );
            assert!(report.removed_count > 0);
            assert_eq!(
                report.details,
                expected
                    .metadata_removal
                    .as_ref()
                    .expect("expected removal report")
                    .details
            );
            assert!(!format!("{uploaded:?}").contains("PRIVATE"));
            let requests = fixture.requests_after_setup().await;
            let upload = requests
                .iter()
                .find(|r| r.method == "POST")
                .expect("media upload");
            let bytes: Vec<u8> =
                serde_json::from_value(upload.body["bytes"].clone()).expect("captured bytes");
            let plaintext = if let Some(source) = uploaded.source_json {
                let info = serde_json::from_str(&source).expect("SDK encryption info");
                let mut cursor = std::io::Cursor::new(bytes);
                let mut reader =
                    matrix_sdk_base::crypto::AttachmentDecryptor::new(&mut cursor, info)
                        .expect("SDK decryptor");
                let mut plaintext = Vec::new();
                reader
                    .read_to_end(&mut plaintext)
                    .expect("decrypt and verify SDK hash");
                plaintext
            } else {
                bytes
            };
            assert_eq!(plaintext, expected.bytes);
            assert!(!plaintext.windows(7).any(|v| v == b"PRIVATE"));
        }
    }
}

#[tokio::test]
async fn unqualified_and_damaged_images_fail_before_any_media_request() {
    let fixture = MessagingFixture::encrypted().await;
    for data in [
        b"\0\0\0\x18ftypavif\0\0\0\0mif1avif".as_slice(),
        b"\0\0\0\x18ftypheic\0\0\0\0mif1heic",
        b"BMunsupported",
        b"II+\0unsupported",
        b"\xff\xd8broken",
    ] {
        let error = fixture
            .handle
            .timeline()
            .upload_attachment(tungstn_core::room::RoomAttachmentUpload {
                filename: "image.bin".into(),
                mime_type: "application/octet-stream".into(),
                data: data.to_vec(),
            })
            .await
            .expect_err("image must be blocked");
        assert!(matches!(error, CoreError::ImagePreparation(_)));
    }
    assert!(fixture.requests_after_setup().await.is_empty());
}

#[tokio::test]
async fn explicit_skip_policy_uploads_unqualified_image_bytes_unchanged() {
    let fixture = MessagingFixture::joined().await;
    let avif = b"\0\0\0\x18ftypavif\0\0\0\0mif1avif".to_vec();
    fixture
        .server
        .mock_authenticated_media_config()
        .ok_default()
        .expect(1)
        .mount()
        .await;
    fixture
        .server
        .mock_upload()
        .expect_mime_type("image/avif")
        .ok(matrix_sdk::ruma::mxc_uri!("mxc://example.org/uploaded"))
        .expect(1)
        .mount()
        .await;

    let uploaded = fixture
        .handle
        .timeline()
        .upload_attachment_with_policy(
            tungstn_core::room::RoomAttachmentUpload {
                filename: "photo.avif".into(),
                mime_type: "image/avif".into(),
                data: avif.clone(),
            },
            tungstn_core::image_upload::ImageMetadataPolicy::SkipStripping,
        )
        .await
        .expect("explicit bypass uploads original bytes");

    assert_eq!(uploaded.mime_type, "image/avif");
    assert_eq!(uploaded.size, avif.len() as u64);
    assert!(uploaded.metadata_removal.is_none());
    let requests = fixture.requests_after_setup().await;
    let upload = requests
        .iter()
        .find(|r| r.method == "POST")
        .expect("media upload");
    let bytes: Vec<u8> =
        serde_json::from_value(upload.body["bytes"].clone()).expect("captured bytes");
    assert_eq!(bytes, avif);
}

#[tokio::test]
async fn focused_timeline_preserves_requests_and_success_results() {
    let fixture = MessagingFixture::joined().await;
    fixture.mock_successes().await;

    assert_eq!(
        MessagingApi::send_text(&fixture.handle, Some(REPLY_TARGET))
            .await
            .expect("text send succeeds"),
        SENT_EVENT_ID,
        "text result"
    );
    assert_eq!(
        MessagingApi::send_edit(&fixture.handle, EDIT_TARGET)
            .await
            .expect("edit succeeds"),
        SENT_EVENT_ID,
        "edit result"
    );
    let uploaded = MessagingApi::upload(&fixture.handle, "application/pdf")
        .await
        .expect("upload succeeds");
    assert_eq!(
        serde_json::to_value(&uploaded).expect("upload result serializes"),
        json!({
            "filename": "document.pdf",
            "mime_type": "application/pdf",
            "size": 4,
            "source_json": null,
            "url": UPLOADED_MXC,
        }),
        "upload result"
    );
    assert_eq!(
        MessagingApi::send_uploaded(&fixture.handle, uploaded, Some(REPLY_TARGET))
            .await
            .expect("uploaded attachment send succeeds"),
        SENT_EVENT_ID,
        "uploaded attachment result"
    );
    assert_eq!(
        MessagingApi::send_formatted_text(&fixture.handle)
            .await
            .expect("formatted text send succeeds"),
        SENT_EVENT_ID,
        "formatted text result"
    );
    assert_eq!(
        MessagingApi::send_reaction(&fixture.handle, REACTION_TARGET)
            .await
            .expect("reaction succeeds"),
        SENT_EVENT_ID,
        "reaction result"
    );
    MessagingApi::redact(&fixture.handle, REDACTION_TARGET)
        .await
        .expect("redaction succeeds");

    let requests = fixture.requests_after_setup().await;
    assert_eq!(requests, expected_success_requests(), "Timeline traffic");
}

#[tokio::test]
async fn focused_timeline_sends_emote_messages_with_sanitized_html_mentions_and_reply() {
    let fixture = MessagingFixture::joined().await;
    fixture
        .server
        .mock_room_send()
        .ok(matrix_sdk::ruma::event_id!("$sent:example.org"))
        .expect(1)
        .mount()
        .await;

    assert_eq!(
        MessagingApi::send_emote(&fixture.handle, Some(REPLY_TARGET))
            .await
            .expect("emote send succeeds"),
        SENT_EVENT_ID,
    );

    assert_eq!(
        fixture.requests_after_setup().await,
        vec![
            encryption_state_request(),
            request(
                "PUT",
                "/_matrix/client/v3/rooms/!messaging:example.org/send/m.room.message/{transaction_id}",
                Some("application/json"),
                json!({
                    "body": "waves <unsafe>",
                    "format": "org.matrix.custom.html",
                    "formatted_body": "<em>waves</em>",
                    "m.mentions": { "user_ids": ["@bob:example.org"] },
                    "m.relates_to": {
                        "m.in_reply_to": { "event_id": "$reply-target:example.org" },
                    },
                    "msgtype": "m.emote",
                }),
            ),
        ],
    );
}

#[tokio::test]
async fn encrypted_attachment_upload_preserves_sdk_file_contract() {
    let fixture = MessagingFixture::encrypted().await;
    fixture.mock_encrypted_upload().await;

    let uploaded = MessagingApi::upload(&fixture.handle, "application/pdf")
        .await
        .expect("encrypted upload succeeds");
    assert_eq!(uploaded.filename, "document.pdf");
    assert_eq!(uploaded.mime_type, "application/pdf");
    assert_eq!(uploaded.size, UPLOAD_PLAINTEXT.len() as u64);
    assert!(uploaded.url.is_none());

    let source_json = uploaded
        .source_json
        .as_deref()
        .expect("encrypted upload returns source JSON");
    let encrypted_file: matrix_sdk::ruma::events::room::EncryptedFile =
        serde_json::from_str(source_json).expect("source JSON is a valid encrypted file");
    let encrypted_hash = encrypted_file
        .hashes
        .get(&matrix_sdk::ruma::events::room::EncryptedFileHashAlgorithm::Sha256)
        .expect("encrypted file includes a SHA-256 hash")
        .as_bytes()
        .to_owned();
    let encrypted_file = serde_json::to_value(&encrypted_file).expect("encrypted file serializes");
    assert_eq!(encrypted_file["url"], UPLOADED_MXC);
    assert_eq!(encrypted_file["v"], "v2");
    assert_eq!(encrypted_file["key"]["kty"], "oct");
    assert_eq!(encrypted_file["key"]["alg"], "A256CTR");
    assert_eq!(encrypted_file["key"]["ext"], true);
    for pointer in ["/key/k", "/iv", "/hashes/sha256"] {
        assert!(
            encrypted_file
                .pointer(pointer)
                .and_then(serde_json::Value::as_str)
                .is_some_and(|value| !value.is_empty()),
            "encrypted file field {pointer} should be populated"
        );
    }

    let requests = fixture.requests_after_setup().await;
    assert_eq!(requests.len(), 2, "encrypted upload traffic: {requests:#?}");
    assert_eq!(
        requests[0],
        ObservedRequest {
            method: "GET".to_owned(),
            path: "/_matrix/client/v1/media/config".to_owned(),
            content_type: None,
            body: serde_json::Value::Null,
        },
    );
    let upload_request = &requests[1];
    assert_eq!(upload_request.method, "POST");
    assert_eq!(upload_request.path, "/_matrix/media/v3/upload");
    assert_eq!(
        upload_request.content_type.as_deref(),
        Some("application/octet-stream")
    );
    let ciphertext = upload_request.body["bytes"]
        .as_array()
        .expect("encrypted upload body is captured")
        .iter()
        .map(|byte| {
            u8::try_from(byte.as_u64().expect("ciphertext byte is an integer"))
                .expect("ciphertext byte fits in u8")
        })
        .collect::<Vec<_>>();
    assert_eq!(ciphertext.len(), UPLOAD_PLAINTEXT.len());
    let ciphertext_hash: [u8; 32] = Sha256::digest(&ciphertext).into();
    assert_eq!(ciphertext_hash.as_slice(), encrypted_hash.as_slice());
}

#[tokio::test]
async fn focused_timeline_preserves_preflight_errors_without_requests() {
    let fixture = MessagingFixture::joined().await;
    let errors = vec![
        MessagingApi::send_text(&fixture.handle, Some("not-an-event-id"))
            .await
            .expect_err("invalid reply ID fails")
            .to_string(),
        MessagingApi::send_edit(&fixture.handle, "not-an-event-id")
            .await
            .expect_err("invalid edit target fails")
            .to_string(),
        MessagingApi::upload(&fixture.handle, "not a mime")
            .await
            .expect_err("invalid MIME fails")
            .to_string(),
        MessagingApi::send_uploaded(&fixture.handle, uploaded_without_source(), None)
            .await
            .expect_err("missing media source fails")
            .to_string(),
        MessagingApi::send_reaction(&fixture.handle, "not-an-event-id")
            .await
            .expect_err("invalid reaction target fails")
            .to_string(),
        MessagingApi::redact(&fixture.handle, "not-an-event-id")
            .await
            .expect_err("invalid redaction target fails")
            .to_string(),
    ];
    assert_eq!(
        errors,
        vec![
            "leading sigil is incorrect or missing",
            "leading sigil is incorrect or missing",
            "mime parse error: an invalid token was encountered, 20 at position 3",
            "Invalid media source for room encryption",
            "leading sigil is incorrect or missing",
            "leading sigil is incorrect or missing",
        ],
        "Timeline preflight errors"
    );
    assert!(
        fixture.requests_after_setup().await.is_empty(),
        "Timeline preflight errors must not issue Matrix mutations"
    );
}

#[tokio::test]
async fn focused_timeline_preserves_matrix_error_metadata() {
    const ERROR_MESSAGE: &str = "Room messaging is disabled";

    let fixture = MessagingFixture::joined().await;
    Mock::given(method("PUT"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/send/.*$"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "errcode": "M_FORBIDDEN",
            "error": ERROR_MESSAGE,
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;

    let error = MessagingApi::send_text(&fixture.handle, None)
        .await
        .expect_err("Matrix rejection propagates");
    assert_matrix_error(error, ERROR_MESSAGE);
    assert_eq!(
        fixture.requests_after_setup().await,
        expected_rejected_text_requests(),
        "rejected text traffic"
    );
}

fn assert_matrix_error(error: CoreError, expected_message: &str) {
    let display = error.to_string();
    let CoreError::MatrixApi { kind, code, msg } = error else {
        panic!("Timeline should retain Matrix API metadata");
    };
    assert_eq!(
        display,
        format!("matrix API error (M_FORBIDDEN): {expected_message}")
    );
    assert_eq!(kind, "M_FORBIDDEN", "Matrix error kind");
    assert_eq!(code.as_deref(), Some("403"), "HTTP status");
    assert_eq!(msg, expected_message, "Matrix error message");
}

fn expected_success_requests() -> Vec<ObservedRequest> {
    vec![
        encryption_state_request(),
        request(
            "PUT",
            "/_matrix/client/v3/rooms/!messaging:example.org/send/m.room.message/{transaction_id}",
            Some("application/json"),
            json!({
                "body": "Hello <unsafe>",
                "format": "org.matrix.custom.html",
                "formatted_body": "<strong>Hello</strong>",
                "m.mentions": { "user_ids": ["@bob:example.org"] },
                "m.relates_to": {
                    "m.in_reply_to": { "event_id": "$reply-target:example.org" },
                },
                "msgtype": "m.text",
            }),
        ),
        request(
            "GET",
            "/_matrix/client/v3/rooms/!messaging:example.org/event/$edit-target:example.org",
            None,
            serde_json::Value::Null,
        ),
        request(
            "PUT",
            "/_matrix/client/v3/rooms/!messaging:example.org/send/m.room.message/{transaction_id}",
            Some("application/json"),
            json!({
                "body": "* edited body",
                "format": "org.matrix.custom.html",
                "formatted_body": "* <em>edited body</em>",
                "m.mentions": { "user_ids": ["@bob:example.org"] },
                "m.new_content": {
                    "body": "edited body",
                    "format": "org.matrix.custom.html",
                    "formatted_body": "<em>edited body</em>",
                    "m.mentions": { "user_ids": ["@bob:example.org"] },
                    "msgtype": "m.text",
                },
                "m.relates_to": {
                    "event_id": "$edit-target:example.org",
                    "rel_type": "m.replace",
                },
                "msgtype": "m.text",
            }),
        ),
        request(
            "GET",
            "/_matrix/client/v1/media/config",
            None,
            serde_json::Value::Null,
        ),
        request(
            "POST",
            "/_matrix/media/v3/upload",
            Some("application/pdf"),
            json!({ "bytes": [1, 2, 3, 4] }),
        ),
        request(
            "PUT",
            "/_matrix/client/v3/rooms/!messaging:example.org/send/m.room.message/{transaction_id}",
            Some("application/json"),
            json!({
                "body": "document caption",
                "filename": "document.pdf",
                "format": "org.matrix.custom.html",
                "formatted_body": "<em>document caption</em>",
                "info": { "mimetype": "application/pdf", "size": 4 },
                "m.mentions": { "user_ids": ["@bob:example.org"] },
                "m.relates_to": {
                    "m.in_reply_to": { "event_id": "$reply-target:example.org" },
                },
                "msgtype": "m.file",
                "url": "mxc://example.org/uploaded",
            }),
        ),
        request(
            "PUT",
            "/_matrix/client/v3/rooms/!messaging:example.org/send/m.room.message/{transaction_id}",
            Some("application/json"),
            json!({
                "body": "HTML body",
                "format": "org.matrix.custom.html",
                "formatted_body": "<b>HTML body</b>",
                "msgtype": "m.text",
            }),
        ),
        request(
            "PUT",
            "/_matrix/client/v3/rooms/!messaging:example.org/send/m.reaction/{transaction_id}",
            Some("application/json"),
            json!({
                "m.relates_to": {
                    "event_id": "$reaction-target:example.org",
                    "key": "👍",
                    "rel_type": "m.annotation",
                },
            }),
        ),
        request(
            "PUT",
            "/_matrix/client/v3/rooms/!messaging:example.org/redact/$redaction-target:example.org/{transaction_id}",
            Some("application/json"),
            json!({}),
        ),
    ]
}

fn expected_rejected_text_requests() -> Vec<ObservedRequest> {
    vec![
        encryption_state_request(),
        request(
            "PUT",
            "/_matrix/client/v3/rooms/!messaging:example.org/send/m.room.message/{transaction_id}",
            Some("application/json"),
            json!({
                "body": "Hello <unsafe>",
                "format": "org.matrix.custom.html",
                "formatted_body": "<strong>Hello</strong>",
                "m.mentions": { "user_ids": ["@bob:example.org"] },
                "msgtype": "m.text",
            }),
        ),
    ]
}

fn encryption_state_request() -> ObservedRequest {
    request(
        "GET",
        "/_matrix/client/v3/rooms/!messaging:example.org/state/m.room.encryption/",
        None,
        serde_json::Value::Null,
    )
}

fn request(
    method: &str,
    path: &str,
    content_type: Option<&str>,
    body: serde_json::Value,
) -> ObservedRequest {
    ObservedRequest {
        method: method.to_owned(),
        path: path.to_owned(),
        content_type: content_type.map(ToOwned::to_owned),
        body,
    }
}
