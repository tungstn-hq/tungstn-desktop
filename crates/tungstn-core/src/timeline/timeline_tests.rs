use matrix_sdk::ruma::{
    events::{
        AnySyncMessageLikeEvent,
        room::{
            ImageInfo, MediaSource,
            message::{
                AudioInfo, AudioMessageEventContent, EmoteMessageEventContent, FileInfo,
                FileMessageEventContent, FormattedBody, ImageMessageEventContent, MessageType,
                NoticeMessageEventContent, TextMessageEventContent, VideoInfo,
                VideoMessageEventContent,
            },
        },
    },
    owned_mxc_uri, uint,
};

use crate::timeline::{
    EventContent, convert_message_like_event, convert_message_type_pub, should_hide_state_event,
};

#[test]
fn converts_text_message_with_formatted_body() {
    let mut content = TextMessageEventContent::plain("hello");
    content.formatted = Some(FormattedBody::html("<b>hello</b>"));

    let result = convert_message_type_pub(&MessageType::Text(content));
    match result {
        EventContent::Text {
            body,
            formatted_body,
            format,
        } => {
            assert_eq!(body, "hello");
            assert_eq!(formatted_body.as_deref(), Some("<b>hello</b>"));
            assert_eq!(format.as_deref(), Some("org.matrix.custom.html"));
        }
        other => panic!("expected text content, got {other:?}"),
    }
}

#[test]
fn converts_media_message_metadata() {
    let mut image =
        ImageMessageEventContent::plain("photo".into(), owned_mxc_uri!("mxc://example/image"));
    let mut info = ImageInfo::new();
    info.width = Some(uint!(320));
    info.height = Some(uint!(240));
    info.size = Some(uint!(1024));
    info.mimetype = Some("image/gif".to_string());
    info.is_animated = Some(true);
    image.info = Some(Box::new(info));

    let result = convert_message_type_pub(&MessageType::Image(image));
    match result {
        EventContent::Image {
            body,
            filename,
            caption,
            formatted_caption,
            url,
            source_json,
            mime_type,
            width,
            height,
            thumbnail_url,
            thumbnail_mime_type,
            blurhash,
            size,
            is_animated,
        } => {
            assert_eq!(body, "photo");
            assert_eq!(filename.as_deref(), Some("photo"));
            assert_eq!(caption, None);
            assert_eq!(formatted_caption, None);
            assert_eq!(url, "mxc://example/image");
            assert_eq!(source_json, None);
            assert_eq!(mime_type.as_deref(), Some("image/gif"));
            assert_eq!(width, Some(320));
            assert_eq!(height, Some(240));
            assert_eq!(thumbnail_url, None);
            assert_eq!(thumbnail_mime_type, None);
            assert_eq!(blurhash, None);
            assert_eq!(size, Some(1024));
            assert_eq!(is_animated, Some(true));
        }
        other => panic!("expected image content, got {other:?}"),
    }

    let mut captioned_image = ImageMessageEventContent::plain(
        "caption text".into(),
        owned_mxc_uri!("mxc://example/captioned-image"),
    );
    captioned_image.filename = Some("photo.png".to_owned());
    captioned_image.formatted = Some(FormattedBody::html("<strong>caption text</strong>"));
    match convert_message_type_pub(&MessageType::Image(captioned_image)) {
        EventContent::Image {
            body,
            filename,
            caption,
            formatted_caption,
            ..
        } => {
            assert_eq!(body, "caption text");
            assert_eq!(filename.as_deref(), Some("photo.png"));
            assert_eq!(caption.as_deref(), Some("caption text"));
            assert_eq!(
                formatted_caption.as_deref(),
                Some("<strong>caption text</strong>"),
            );
        }
        other => panic!("expected captioned image content, got {other:?}"),
    }
}

#[test]
fn converts_encrypted_image_source_metadata() {
    let source: MediaSource = serde_json::from_value(serde_json::json!({
        "file": {
            "url": "mxc://example/encrypted-image",
            "key": {
                "kty": "oct",
                "key_ops": ["encrypt", "decrypt"],
                "alg": "A256CTR",
                "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                "ext": true
            },
            "iv": "AAAAAAAAAAAAAAAAAAAAAA",
            "hashes": {
                "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
            },
            "v": "v2"
        }
    }))
    .expect("encrypted media source");

    let file = match source {
        MediaSource::Encrypted(file) => *file,
        MediaSource::Plain(_) => panic!("expected encrypted media source"),
    };
    let image = ImageMessageEventContent::encrypted("secret".into(), file);

    let result = convert_message_type_pub(&MessageType::Image(image));
    match result {
        EventContent::Image {
            body,
            url,
            source_json,
            ..
        } => {
            assert_eq!(body, "secret");
            assert_eq!(url, "");
            let source_json = source_json.expect("encrypted source json");
            let decoded: MediaSource =
                serde_json::from_str(&source_json).expect("serialized media source");
            assert!(matches!(decoded, MediaSource::Encrypted(_)));
        }
        other => panic!("expected image content, got {other:?}"),
    }
}

#[test]
fn converts_encrypted_file_source_metadata() {
    let source: MediaSource = serde_json::from_value(serde_json::json!({
        "file": {
            "url": "mxc://example/encrypted-file",
            "key": {
                "kty": "oct",
                "key_ops": ["encrypt", "decrypt"],
                "alg": "A256CTR",
                "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                "ext": true
            },
            "iv": "AAAAAAAAAAAAAAAAAAAAAA",
            "hashes": {
                "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
            },
            "v": "v2"
        }
    }))
    .expect("encrypted media source");

    let file = match source {
        MediaSource::Encrypted(file) => *file,
        MediaSource::Plain(_) => panic!("expected encrypted media source"),
    };
    let file = FileMessageEventContent::encrypted("archive.tar.gz".into(), file);

    let result = convert_message_type_pub(&MessageType::File(file));
    match result {
        EventContent::File {
            body,
            url,
            source_json,
            ..
        } => {
            assert_eq!(body, "archive.tar.gz");
            assert_eq!(url, "");
            let source_json = source_json.expect("encrypted source json");
            let decoded: MediaSource =
                serde_json::from_str(&source_json).expect("serialized media source");
            assert!(matches!(decoded, MediaSource::Encrypted(_)));
        }
        other => panic!("expected file content, got {other:?}"),
    }
}

#[test]
fn converts_encrypted_audio_source_metadata() {
    let source: MediaSource = serde_json::from_value(serde_json::json!({
        "file": {
            "url": "mxc://example/encrypted-audio",
            "key": {
                "kty": "oct",
                "key_ops": ["encrypt", "decrypt"],
                "alg": "A256CTR",
                "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                "ext": true
            },
            "iv": "AAAAAAAAAAAAAAAAAAAAAA",
            "hashes": {
                "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
            },
            "v": "v2"
        }
    }))
    .expect("encrypted media source");

    let file = match source {
        MediaSource::Encrypted(file) => *file,
        MediaSource::Plain(_) => panic!("expected encrypted media source"),
    };
    let audio = AudioMessageEventContent::encrypted("module".into(), file);

    let result = convert_message_type_pub(&MessageType::Audio(audio));
    match result {
        EventContent::Audio {
            body,
            url,
            source_json,
            ..
        } => {
            assert_eq!(body, "module");
            assert_eq!(url, "");
            let source_json = source_json.expect("encrypted source json");
            let decoded: MediaSource =
                serde_json::from_str(&source_json).expect("serialized media source");
            assert!(matches!(decoded, MediaSource::Encrypted(_)));
        }
        other => panic!("expected audio content, got {other:?}"),
    }
}

#[test]
fn converts_video_file_audio_notice_and_emote_messages() {
    let mut video =
        VideoMessageEventContent::plain("clip".into(), owned_mxc_uri!("mxc://example/video"));
    let mut video_info = VideoInfo::new();
    video_info.duration = Some(std::time::Duration::from_secs(9));
    video_info.mimetype = Some("video/mp4".to_string());
    video_info.size = Some(uint!(2048));
    video.info = Some(Box::new(video_info));
    match convert_message_type_pub(&MessageType::Video(video)) {
        EventContent::Video {
            body,
            filename,
            caption,
            formatted_caption,
            url,
            source_json,
            mime_type,
            thumbnail_mime_type,
            duration_ms,
            size,
            ..
        } => {
            assert_eq!(body, "clip");
            assert_eq!(filename.as_deref(), Some("clip"));
            assert_eq!(caption, None);
            assert_eq!(formatted_caption, None);
            assert_eq!(url, "mxc://example/video");
            assert_eq!(source_json, None);
            assert_eq!(mime_type.as_deref(), Some("video/mp4"));
            assert_eq!(thumbnail_mime_type, None);
            assert_eq!(duration_ms, Some(9000));
            assert_eq!(size, Some(2048));
        }
        other => panic!("expected video content, got {other:?}"),
    }

    let mut file =
        FileMessageEventContent::plain("doc".into(), owned_mxc_uri!("mxc://example/file"));
    let mut file_info = FileInfo::new();
    file_info.mimetype = Some("application/pdf".to_string());
    file_info.size = Some(uint!(4096));
    file.info = Some(Box::new(file_info));
    match convert_message_type_pub(&MessageType::File(file)) {
        EventContent::File {
            body,
            filename,
            caption,
            formatted_caption,
            url,
            source_json,
            mime_type,
            size,
        } => {
            assert_eq!(body, "doc");
            assert_eq!(filename.as_deref(), Some("doc"));
            assert_eq!(caption, None);
            assert_eq!(formatted_caption, None);
            assert_eq!(url, "mxc://example/file");
            assert_eq!(source_json, None);
            assert_eq!(mime_type.as_deref(), Some("application/pdf"));
            assert_eq!(size, Some(4096));
        }
        other => panic!("expected file content, got {other:?}"),
    }

    let mut audio =
        AudioMessageEventContent::plain("voice".into(), owned_mxc_uri!("mxc://example/audio"));
    let mut audio_info = AudioInfo::new();
    audio_info.duration = Some(std::time::Duration::from_millis(1500));
    audio_info.mimetype = Some("audio/mpeg".to_string());
    audio_info.size = Some(uint!(512));
    audio.info = Some(Box::new(audio_info));
    match convert_message_type_pub(&MessageType::Audio(audio)) {
        EventContent::Audio {
            body,
            filename,
            caption,
            formatted_caption,
            url,
            source_json,
            mime_type,
            duration_ms,
            size,
        } => {
            assert_eq!(body, "voice");
            assert_eq!(filename.as_deref(), Some("voice"));
            assert_eq!(caption, None);
            assert_eq!(formatted_caption, None);
            assert_eq!(url, "mxc://example/audio");
            assert_eq!(source_json, None);
            assert_eq!(mime_type.as_deref(), Some("audio/mpeg"));
            assert_eq!(duration_ms, Some(1500));
            assert_eq!(size, Some(512));
        }
        other => panic!("expected audio content, got {other:?}"),
    }

    let mut notice = NoticeMessageEventContent::plain("notice");
    notice.formatted = Some(FormattedBody::html("<i>notice</i>"));
    match convert_message_type_pub(&MessageType::Notice(notice)) {
        EventContent::Notice {
            body,
            formatted_body,
        } => {
            assert_eq!(body, "notice");
            assert_eq!(formatted_body.as_deref(), Some("<i>notice</i>"));
        }
        other => panic!("expected notice content, got {other:?}"),
    }

    let mut emote = EmoteMessageEventContent::plain("waves");
    emote.formatted = Some(FormattedBody::html("<em>waves</em>"));
    match convert_message_type_pub(&MessageType::Emote(emote)) {
        EventContent::Emote {
            body,
            formatted_body,
        } => {
            assert_eq!(body, "waves");
            assert_eq!(formatted_body.as_deref(), Some("<em>waves</em>"));
        }
        other => panic!("expected emote content, got {other:?}"),
    }
}

#[test]
fn converts_encrypted_video_source_metadata() {
    let source: MediaSource = serde_json::from_value(serde_json::json!({
        "file": {
            "url": "mxc://example/encrypted-video",
            "key": {
                "kty": "oct",
                "key_ops": ["encrypt", "decrypt"],
                "alg": "A256CTR",
                "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                "ext": true
            },
            "iv": "AAAAAAAAAAAAAAAAAAAAAA",
            "hashes": {
                "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
            },
            "v": "v2"
        }
    }))
    .expect("encrypted media source");

    let file = match source {
        MediaSource::Encrypted(file) => *file,
        MediaSource::Plain(_) => panic!("expected encrypted media source"),
    };
    let video = VideoMessageEventContent::encrypted("secret.webm".into(), file);

    let result = convert_message_type_pub(&MessageType::Video(video));
    match result {
        EventContent::Video {
            body,
            url,
            source_json,
            ..
        } => {
            assert_eq!(body, "secret.webm");
            assert_eq!(url, "");
            let source_json = source_json.expect("encrypted source json");
            let decoded: MediaSource =
                serde_json::from_str(&source_json).expect("serialized media source");
            assert!(matches!(decoded, MediaSource::Encrypted(_)));
        }
        other => panic!("expected video content, got {other:?}"),
    }
}

#[test]
fn converts_location_messages_to_location_content() {
    let location = matrix_sdk::ruma::events::room::message::LocationMessageEventContent::new(
        "Somewhere".to_string(),
        "geo:52.1,4.3".to_string(),
    );

    let result = convert_message_type_pub(&MessageType::Location(location));
    match result {
        EventContent::Location { body, geo_uri } => {
            assert_eq!(body, "Somewhere");
            assert_eq!(geo_uri, "geo:52.1,4.3");
        }
        other => panic!("expected location content, got {other:?}"),
    }
}

#[test]
fn converts_rtc_notification_to_call_timeline_content() {
    let event: AnySyncMessageLikeEvent = serde_json::from_value(serde_json::json!({
        "content": {
            "sender_ts": 1_700_000_000_000u64,
            "lifetime": 30_000,
            "notification_type": "ring",
            "m.call.intent": "video",
            "m.mentions": {
                "user_ids": ["@bob:example.com"]
            },
            "m.relates_to": {
                "rel_type": "m.reference",
                "event_id": "$member:example.com"
            }
        },
        "event_id": "$notification:example.com",
        "origin_server_ts": 1_700_000_000_000u64,
        "sender": "@alice:example.com",
        "type": "m.rtc.notification"
    }))
    .expect("rtc notification event");

    let (content, is_redacted, _) =
        convert_message_like_event(&event).expect("converted notification");
    assert!(!is_redacted);
    match content {
        EventContent::RtcNotification {
            call_intent,
            declined_by_user_ids,
            active_call,
            sender_ts,
        } => {
            assert_eq!(call_intent.as_deref(), Some("video"));
            assert!(declined_by_user_ids.is_empty());
            assert_eq!(active_call, None);
            assert_eq!(sender_ts, Some(1_700_000_000_000));
        }
        other => panic!("expected rtc notification content, got {other:?}"),
    }
}

#[test]
fn hides_legacy_call_notify_and_rtc_member_message_like_events() {
    for event_type in [
        "org.matrix.msc4075.call.notify",
        "m.call.notify",
        "org.matrix.msc4143.rtc.member",
        "m.rtc.member",
    ] {
        let event: AnySyncMessageLikeEvent = serde_json::from_value(serde_json::json!({
            "content": {
                "application": "m.call",
                "call_id": "",
                "m.mentions": {
                    "room": true,
                    "user_ids": []
                },
                "notify_type": "ring"
            },
            "event_id": "$notify:example.com",
            "origin_server_ts": 1_700_000_000_000u64,
            "sender": "@alice:example.com",
            "type": event_type
        }))
        .expect("matrixrtc message-like event");

        assert!(
            convert_message_like_event(&event).is_none(),
            "expected {event_type} to be hidden from timeline"
        );
    }
}

#[test]
fn hides_call_member_state_events_whether_active_or_empty() {
    for event_type in [
        "org.matrix.msc3401.call.member",
        "m.call.member",
        "org.matrix.msc4143.rtc.member",
        "m.rtc.member",
    ] {
        assert!(
            should_hide_state_event(event_type),
            "expected {event_type} state event to be hidden"
        );
    }
}

#[test]
fn hides_standalone_redaction_message_like_events() {
    let event: AnySyncMessageLikeEvent = serde_json::from_value(serde_json::json!({
        "content": {
            "redacts": "$target:example.com"
        },
        "event_id": "$redaction:example.com",
        "origin_server_ts": 1_700_000_000_000u64,
        "sender": "@alice:example.com",
        "type": "m.room.redaction"
    }))
    .expect("redaction event");

    assert!(convert_message_like_event(&event).is_none());
}

#[test]
fn converts_rtc_decline_to_call_timeline_content() {
    let event: AnySyncMessageLikeEvent = serde_json::from_value(serde_json::json!({
        "content": {
            "m.relates_to": {
                "rel_type": "m.reference",
                "event_id": "$notification:example.com"
            }
        },
        "event_id": "$decline:example.com",
        "origin_server_ts": 1_700_000_001_000u64,
        "sender": "@bob:example.com",
        "type": "m.rtc.decline"
    }))
    .expect("rtc decline event");

    let (content, is_redacted, _) = convert_message_like_event(&event).expect("converted decline");
    assert!(!is_redacted);
    match content {
        EventContent::RtcDecline {
            notification_event_id,
        } => assert_eq!(notification_event_id, "$notification:example.com"),
        other => panic!("expected rtc decline content, got {other:?}"),
    }
}
#[test]
fn non_matrix_urls_are_excluded_from_timeline_media() {
    for source in [
        "https://external.example/image",
        "tungstn-media-playback://media",
        "mxc://server/id?query",
    ] {
        let uri = matrix_sdk::ruma::OwnedMxcUri::from(source);
        assert!(super::media_source_url(&MediaSource::Plain(uri.clone())).is_none());
        assert!(
            super::sticker_source_url(
                &matrix_sdk::ruma::events::sticker::StickerMediaSource::Plain(uri)
            )
            .is_empty()
        );
    }
}

#[test]
fn converts_plain_and_encrypted_sticker_events_with_metadata_and_mxc_validation() {
    let plain_event: AnySyncMessageLikeEvent = serde_json::from_value(serde_json::json!({
        "content": {
            "body": "happy cat",
            "url": "mxc://example.org/plain-sticker",
            "info": {
                "mimetype": "image/webp",
                "w": 512,
                "h": 480,
                "size": 32_768,
                "is_animated": true,
                "thumbnail_url": "mxc://example.org/plain-sticker-thumb",
                "thumbnail_info": {
                    "mimetype": "image/png",
                    "w": 256,
                    "h": 240,
                    "size": 8_192
                }
            },
            "m.relates_to": {
                "m.in_reply_to": {
                    "event_id": "$target:example.org"
                }
            }
        },
        "event_id": "$plain-sticker:example.org",
        "origin_server_ts": 1_700_000_000_000u64,
        "sender": "@alice:example.org",
        "type": "m.sticker"
    }))
    .expect("plain sticker event");

    let (plain_content, is_redacted, reply_to) =
        convert_message_like_event(&plain_event).expect("converted plain sticker");
    assert!(!is_redacted);
    assert_eq!(reply_to.as_deref(), Some("$target:example.org"));
    assert_eq!(
        plain_content,
        EventContent::Sticker {
            body: "happy cat".to_owned(),
            url: "mxc://example.org/plain-sticker".to_owned(),
            source_json: None,
            mime_type: Some("image/webp".to_owned()),
            width: Some(512),
            height: Some(480),
            size: Some(32_768),
            thumbnail_url: Some("mxc://example.org/plain-sticker-thumb".to_owned()),
            thumbnail_source_json: None,
            thumbnail_mime_type: Some("image/png".to_owned()),
            is_animated: Some(true),
        }
    );

    let encrypted_event: AnySyncMessageLikeEvent = serde_json::from_value(serde_json::json!({
        "content": {
            "body": "encrypted cat",
            "file": {
                "url": "mxc://example.org/encrypted-sticker",
                "key": {
                    "kty": "oct",
                    "key_ops": ["encrypt", "decrypt"],
                    "alg": "A256CTR",
                    "k": "TLlG_OpX807zzQuuwv4QZGJ21_u7weemFGYJFszMn9A",
                    "ext": true
                },
                "iv": "S22dq3NAX8wAAAAAAAAAAA",
                "hashes": {
                    "sha256": "aWOHudBnDkJ9IwaR1Nd8XKoI7DOrqDTwt6xDPfVGN6Q"
                },
                "v": "v2"
            },
            "info": {
                "mimetype": "image/webp",
                "w": 256,
                "h": 256,
                "size": 12_345,
                "is_animated": false,
                "thumbnail_file": {
                    "url": "mxc://example.org/encrypted-sticker-thumb",
                    "key": {
                        "kty": "oct",
                        "key_ops": ["encrypt", "decrypt"],
                        "alg": "A256CTR",
                        "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                        "ext": true
                    },
                    "iv": "AAAAAAAAAAAAAAAAAAAAAA",
                    "hashes": {
                        "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                    },
                    "v": "v2"
                },
                "thumbnail_info": {
                    "mimetype": "image/png"
                }
            }
        },
        "event_id": "$encrypted-sticker:example.org",
        "origin_server_ts": 1_700_000_000_001u64,
        "sender": "@alice:example.org",
        "type": "m.sticker"
    }))
    .expect("encrypted sticker event");

    let (encrypted_content, is_redacted, reply_to) =
        convert_message_like_event(&encrypted_event).expect("converted encrypted sticker");
    assert!(!is_redacted);
    assert_eq!(reply_to, None);
    match encrypted_content {
        EventContent::Sticker {
            body,
            url,
            source_json,
            mime_type,
            width,
            height,
            size,
            thumbnail_url,
            thumbnail_source_json,
            thumbnail_mime_type,
            is_animated,
        } => {
            assert_eq!(body, "encrypted cat");
            assert_eq!(url, "");
            assert_eq!(mime_type.as_deref(), Some("image/webp"));
            assert_eq!(width, Some(256));
            assert_eq!(height, Some(256));
            assert_eq!(size, Some(12_345));
            assert_eq!(thumbnail_url, None);
            assert_eq!(thumbnail_mime_type.as_deref(), Some("image/png"));
            assert_eq!(is_animated, Some(false));

            let decoded_source: MediaSource =
                serde_json::from_str(&source_json.expect("encrypted sticker source_json"))
                    .expect("source_json deserializes as MediaSource");
            match decoded_source {
                MediaSource::Encrypted(file) => {
                    assert_eq!(file.url.as_str(), "mxc://example.org/encrypted-sticker");
                }
                MediaSource::Plain(_) => panic!("expected encrypted sticker MediaSource"),
            }

            let decoded_thumb: MediaSource = serde_json::from_str(
                &thumbnail_source_json.expect("encrypted sticker thumbnail_source_json"),
            )
            .expect("thumbnail_source_json deserializes as MediaSource");
            match decoded_thumb {
                MediaSource::Encrypted(file) => {
                    assert_eq!(
                        file.url.as_str(),
                        "mxc://example.org/encrypted-sticker-thumb"
                    );
                }
                MediaSource::Plain(_) => panic!("expected encrypted thumbnail MediaSource"),
            }
        }
        other => panic!("expected sticker content, got {other:?}"),
    }

    // Invalid/non-MXC URLs in plain and encrypted sticker + thumbnail sources must be rejected.
    let invalid_plain_event: AnySyncMessageLikeEvent = serde_json::from_value(serde_json::json!({
        "content": {
            "body": "bad plain",
            "url": "https://evil.example/sticker.webp",
            "info": {
                "thumbnail_url": "mxc://example.org/thumb?query=1"
            }
        },
        "event_id": "$invalid-plain-sticker:example.org",
        "origin_server_ts": 1_700_000_000_002u64,
        "sender": "@alice:example.org",
        "type": "m.sticker"
    }))
    .expect("invalid plain sticker event");
    let (invalid_plain, _, _) =
        convert_message_like_event(&invalid_plain_event).expect("converted invalid plain sticker");
    assert_eq!(
        invalid_plain,
        EventContent::Sticker {
            body: "bad plain".to_owned(),
            url: String::new(),
            source_json: None,
            mime_type: None,
            width: None,
            height: None,
            size: None,
            thumbnail_url: None,
            thumbnail_source_json: None,
            thumbnail_mime_type: None,
            is_animated: None,
        }
    );

    let invalid_encrypted_event: AnySyncMessageLikeEvent =
        serde_json::from_value(serde_json::json!({
            "content": {
                "body": "bad encrypted",
                "file": {
                    "url": "https://evil.example/encrypted-sticker",
                    "key": {
                        "kty": "oct",
                        "key_ops": ["encrypt", "decrypt"],
                        "alg": "A256CTR",
                        "k": "TLlG_OpX807zzQuuwv4QZGJ21_u7weemFGYJFszMn9A",
                        "ext": true
                    },
                    "iv": "S22dq3NAX8wAAAAAAAAAAA",
                    "hashes": {
                        "sha256": "aWOHudBnDkJ9IwaR1Nd8XKoI7DOrqDTwt6xDPfVGN6Q"
                    },
                    "v": "v2"
                },
                "info": {
                    "thumbnail_file": {
                        "url": "tungstn-media-playback://evil-thumb",
                        "key": {
                            "kty": "oct",
                            "key_ops": ["encrypt", "decrypt"],
                            "alg": "A256CTR",
                            "k": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                            "ext": true
                        },
                        "iv": "AAAAAAAAAAAAAAAAAAAAAA",
                        "hashes": {
                            "sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                        },
                        "v": "v2"
                    }
                }
            },
            "event_id": "$invalid-encrypted-sticker:example.org",
            "origin_server_ts": 1_700_000_000_003u64,
            "sender": "@alice:example.org",
            "type": "m.sticker"
        }))
        .expect("invalid encrypted sticker event");
    let (invalid_encrypted, _, _) = convert_message_like_event(&invalid_encrypted_event)
        .expect("converted invalid encrypted sticker");
    assert_eq!(
        invalid_encrypted,
        EventContent::Sticker {
            body: "bad encrypted".to_owned(),
            url: String::new(),
            source_json: None,
            mime_type: None,
            width: None,
            height: None,
            size: None,
            thumbnail_url: None,
            thumbnail_source_json: None,
            thumbnail_mime_type: None,
            is_animated: None,
        }
    );
}
