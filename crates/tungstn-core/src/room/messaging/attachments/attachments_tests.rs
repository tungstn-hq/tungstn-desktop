use matrix_sdk::ruma::OwnedUserId;
use matrix_sdk::ruma::events::room::message::{MessageType, Relation, RoomMessageEventContent};
use matrix_sdk::ruma::uint;
use serde_json::json;

use super::attachment_content_for_encryption;
use crate::room::RoomUploadedAttachment;

fn uploaded_attachment(mime_type: &str, size: u64) -> RoomUploadedAttachment {
    RoomUploadedAttachment {
        thread_file: None,
        filename: "attachment.bin".to_owned(),
        mime_type: mime_type.to_owned(),
        size,
        url: Some("mxc://example.org/media".to_owned()),
        source_json: None,
        metadata_removal: None,
    }
}

fn encrypted_file_json() -> serde_json::Value {
    json!({
        "url": "mxc://example.org/encrypted",
        "key": {
            "kty": "oct",
            "key_ops": ["decrypt", "encrypt"],
            "alg": "A256CTR",
            "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "ext": true,
        },
        "iv": "AAAAAAAAAAAAAAAAAAAAAA",
        "hashes": {
            "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        },
        "v": "v2",
    })
}

#[test]
fn builds_uploaded_image_attachment_content_with_size() {
    let content = attachment_content_for_encryption(
        false,
        uploaded_attachment("image/png", 1234),
        None,
        None,
        None,
        &[],
    )
    .expect("content builds");

    match content.msgtype {
        MessageType::Image(image) => {
            let info = image.info.expect("image info");
            assert_eq!(info.size, Some(uint!(1234)));
            assert_eq!(info.mimetype.as_deref(), Some("image/png"));
        }
        other => panic!("expected image attachment content, got {other:?}"),
    }
}

#[test]
fn removed_metadata_is_never_embedded_in_a_message() {
    for encrypted in [false, true] {
        let mut attachment = uploaded_attachment("image/jpeg", 512);
        if encrypted {
            attachment.url = None;
            attachment.source_json = Some(encrypted_file_json().to_string());
        }
        attachment.metadata_removal = Some(tungstn_ipc_types::room::ImageMetadataRemoval {
            removed_count: 1,
            details: "Exif.Image.Artist: PRIVATE-AUTHOR".into(),
            truncated: false,
            retained_count: 1,
            retained_details: "ICC_PROFILE: PRIVATE-PROFILE".into(),
            retained_truncated: false,
        });
        let content =
            attachment_content_for_encryption(encrypted, attachment, None, None, None, &[])
                .expect("build message");
        let json = serde_json::to_string(&content).expect("serialize message");
        assert!(!json.contains("PRIVATE"));
        assert!(!json.contains("metadata_removal"));
    }
}

#[test]
fn builds_uploaded_file_attachment_content_with_size() {
    let content = attachment_content_for_encryption(
        false,
        uploaded_attachment("application/pdf", 4096),
        None,
        None,
        None,
        &[],
    )
    .expect("content builds");

    match content.msgtype {
        MessageType::File(file) => {
            let info = file.info.expect("file info");
            assert_eq!(info.size, Some(uint!(4096)));
            assert_eq!(info.mimetype.as_deref(), Some("application/pdf"));
        }
        other => panic!("expected file attachment content, got {other:?}"),
    }
}

#[test]
fn builds_uploaded_audio_attachment_content_with_size() {
    let content = attachment_content_for_encryption(
        false,
        uploaded_attachment("audio/x-tracker", 8192),
        None,
        None,
        None,
        &[],
    )
    .expect("content builds");

    match content.msgtype {
        MessageType::Audio(audio) => {
            let info = audio.info.expect("audio info");
            assert_eq!(info.size, Some(uint!(8192)));
            assert_eq!(info.mimetype.as_deref(), Some("audio/x-tracker"));
        }
        other => panic!("expected audio attachment content, got {other:?}"),
    }
}

#[test]
fn builds_captioned_uploaded_video_attachment_content() {
    let mut attachment = uploaded_attachment("video/mp4", 16_384);
    attachment.filename = "launch.mp4".to_owned();

    let content = attachment_content_for_encryption(
        false,
        attachment,
        None,
        Some("  launch clip  "),
        Some("  <em>launch clip</em><script>unsafe()</script>  "),
        &[],
    )
    .expect("video content builds");

    assert_eq!(
        serde_json::to_value(content).expect("video content serializes"),
        json!({
            "body": "launch clip",
            "filename": "launch.mp4",
            "format": "org.matrix.custom.html",
            "formatted_body": "<em>launch clip</em>",
            "info": {
                "mimetype": "video/mp4",
                "size": 16_384,
            },
            "msgtype": "m.video",
            "url": "mxc://example.org/media",
        }),
    );
}

#[test]
fn builds_uploaded_attachment_with_encrypted_file_source() {
    let encrypted_file = encrypted_file_json();
    let attachment = RoomUploadedAttachment {
        thread_file: None,
        filename: "secret.pdf".to_owned(),
        mime_type: "application/pdf".to_owned(),
        size: 2048,
        url: None,
        metadata_removal: None,
        source_json: Some(
            serde_json::to_string(&encrypted_file).expect("encrypted file serializes"),
        ),
    };

    let content = attachment_content_for_encryption(true, attachment, None, None, None, &[])
        .expect("encrypted attachment content builds");

    assert_eq!(
        serde_json::to_value(content).expect("encrypted content serializes"),
        json!({
            "body": "secret.pdf",
            "file": encrypted_file,
            "info": {
                "mimetype": "application/pdf",
                "size": 2048,
            },
            "msgtype": "m.file",
        }),
    );
}

#[test]
fn conflicting_plain_and_encrypted_sources_are_rejected() {
    let encrypted_file = encrypted_file_json();
    let attachment = RoomUploadedAttachment {
        thread_file: None,
        filename: "secret.pdf".to_owned(),
        mime_type: "application/pdf".to_owned(),
        size: 2048,
        url: Some("mxc://example.org/plain-conflict".to_owned()),
        metadata_removal: None,
        source_json: Some(
            serde_json::to_string(&encrypted_file).expect("encrypted file serializes"),
        ),
    };

    assert!(attachment_content_for_encryption(true, attachment, None, None, None, &[]).is_err());
}

#[test]
fn builds_captioned_uploaded_attachment_content_with_reply_and_mentions() {
    let mentioned_user_id = "@bob:example.org".to_owned();
    let content = attachment_content_for_encryption(
        false,
        uploaded_attachment("image/png", 1234),
        Some("$reply:example.org"),
        Some("caption body"),
        Some("<strong>caption body</strong><script>alert(1)</script>"),
        std::slice::from_ref(&mentioned_user_id),
    )
    .expect("content builds");
    let RoomMessageEventContent {
        msgtype,
        relates_to,
        mentions,
        ..
    } = content;

    match msgtype {
        MessageType::Image(image) => {
            assert_eq!(image.body, "caption body");
            assert_eq!(image.filename.as_deref(), Some("attachment.bin"));
            assert_eq!(image.caption(), Some("caption body"));
            assert_eq!(
                image
                    .formatted_caption()
                    .map(|formatted| formatted.body.as_str()),
                Some("<strong>caption body</strong>"),
            );
        }
        other => panic!("expected image attachment content, got {other:?}"),
    }

    match relates_to {
        Some(Relation::Reply(reply)) => {
            assert_eq!(reply.in_reply_to.event_id.as_str(), "$reply:example.org");
        }
        other => panic!("expected reply relation, got {other:?}"),
    }

    let mentions = mentions.expect("mentions");
    let mentioned_user_id: OwnedUserId = mentioned_user_id.parse().expect("user id parses");
    assert!(mentions.user_ids.contains(&mentioned_user_id));
}

#[test]
fn uploaded_attachment_requires_a_valid_matrix_media_url() {
    let mut attachment = uploaded_attachment("application/pdf", 100);
    attachment.url = Some("https://example.org/media".into());
    assert!(
        attachment_content_for_encryption(false, attachment.clone(), None, None, None, &[])
            .is_err()
    );
    let mut file = encrypted_file_json();
    file["url"] = "https://example.org/media".into();
    attachment.source_json = Some(file.to_string());
    attachment.url = None;
    assert!(attachment_content_for_encryption(true, attachment, None, None, None, &[]).is_err());
}
