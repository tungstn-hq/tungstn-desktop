use std::fmt::Debug;

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tungstn_core::timeline::{
    EventContent, EventStatus, LocalSendState, TimelineEventData, TimelineItemData,
};

fn assert_round_trip<T>(value: T, expected: Value)
where
    T: Debug + PartialEq + Serialize + DeserializeOwned,
{
    let serialized = serde_json::to_value(&value).expect("wire value should serialize");
    assert_eq!(serialized, expected);

    let deserialized: T = serde_json::from_value(serialized)
        .expect("wire value should deserialize after serialization");
    assert_eq!(deserialized, value);
}

#[test]
fn text_and_media_event_content_variants_preserve_their_tags_and_fields() {
    let cases = [
        (
            EventContent::Text {
                body: "hello".to_owned(),
                formatted_body: Some("<strong>hello</strong>".to_owned()),
                format: Some("org.matrix.custom.html".to_owned()),
            },
            json!({
                "type": "Text",
                "body": "hello",
                "formatted_body": "<strong>hello</strong>",
                "format": "org.matrix.custom.html"
            }),
        ),
        (
            EventContent::Image {
                body: "image".to_owned(),
                filename: Some("image.png".to_owned()),
                caption: Some("caption".to_owned()),
                formatted_caption: Some("<em>caption</em>".to_owned()),
                url: "mxc://example.org/image".to_owned(),
                source_json: Some(r#"{"url":"mxc://example.org/image"}"#.to_owned()),
                mime_type: Some("image/png".to_owned()),
                width: Some(640),
                height: Some(480),
                thumbnail_url: Some("mxc://example.org/thumb".to_owned()),
                thumbnail_mime_type: Some("image/jpeg".to_owned()),
                blurhash: Some("LEHV6nWB2yk8pyo0adR*.7kCMdnj".to_owned()),
                size: Some(1024),
                is_animated: Some(false),
            },
            json!({
                "type": "Image",
                "body": "image",
                "filename": "image.png",
                "caption": "caption",
                "formatted_caption": "<em>caption</em>",
                "url": "mxc://example.org/image",
                "source_json": "{\"url\":\"mxc://example.org/image\"}",
                "mime_type": "image/png",
                "width": 640,
                "height": 480,
                "thumbnail_url": "mxc://example.org/thumb",
                "thumbnail_mime_type": "image/jpeg",
                "blurhash": "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
                "size": 1024,
                "is_animated": false
            }),
        ),
        (
            EventContent::Video {
                body: "video".to_owned(),
                filename: Some("video.mp4".to_owned()),
                caption: Some("caption".to_owned()),
                formatted_caption: Some("<em>caption</em>".to_owned()),
                url: "mxc://example.org/video".to_owned(),
                source_json: Some(r#"{"url":"mxc://example.org/video"}"#.to_owned()),
                mime_type: Some("video/mp4".to_owned()),
                width: Some(1920),
                height: Some(1080),
                thumbnail_url: Some("mxc://example.org/video-thumb".to_owned()),
                thumbnail_mime_type: Some("image/jpeg".to_owned()),
                duration_ms: Some(12_345),
                size: Some(4096),
            },
            json!({
                "type": "Video",
                "body": "video",
                "filename": "video.mp4",
                "caption": "caption",
                "formatted_caption": "<em>caption</em>",
                "url": "mxc://example.org/video",
                "source_json": "{\"url\":\"mxc://example.org/video\"}",
                "mime_type": "video/mp4",
                "width": 1920,
                "height": 1080,
                "thumbnail_url": "mxc://example.org/video-thumb",
                "thumbnail_mime_type": "image/jpeg",
                "duration_ms": 12_345,
                "size": 4096
            }),
        ),
        (
            EventContent::File {
                body: "file".to_owned(),
                filename: None,
                caption: None,
                formatted_caption: None,
                url: "mxc://example.org/file".to_owned(),
                source_json: None,
                mime_type: None,
                size: None,
            },
            json!({
                "type": "File",
                "body": "file",
                "filename": null,
                "caption": null,
                "formatted_caption": null,
                "url": "mxc://example.org/file",
                "source_json": null,
                "mime_type": null,
                "size": null
            }),
        ),
        (
            EventContent::Audio {
                body: "audio".to_owned(),
                filename: Some("audio.ogg".to_owned()),
                caption: Some("caption".to_owned()),
                formatted_caption: Some("<em>caption</em>".to_owned()),
                url: "mxc://example.org/audio".to_owned(),
                source_json: Some(r#"{"url":"mxc://example.org/audio"}"#.to_owned()),
                mime_type: Some("audio/ogg".to_owned()),
                duration_ms: Some(9876),
                size: Some(2048),
            },
            json!({
                "type": "Audio",
                "body": "audio",
                "filename": "audio.ogg",
                "caption": "caption",
                "formatted_caption": "<em>caption</em>",
                "url": "mxc://example.org/audio",
                "source_json": "{\"url\":\"mxc://example.org/audio\"}",
                "mime_type": "audio/ogg",
                "duration_ms": 9876,
                "size": 2048
            }),
        ),
        (
            EventContent::Sticker {
                body: "sticker".to_owned(),
                url: "mxc://example.org/sticker".to_owned(),
                source_json: None,
                mime_type: None,
                width: None,
                height: None,
                size: None,
                thumbnail_url: None,
                thumbnail_source_json: None,
                thumbnail_mime_type: None,
                is_animated: None,
            },
            json!({
                "type": "Sticker",
                "body": "sticker",
                "url": "mxc://example.org/sticker"
            }),
        ),
        (
            EventContent::Sticker {
                body: "animated sticker".to_owned(),
                url: "mxc://example.org/animated-sticker".to_owned(),
                source_json: None,
                mime_type: Some("image/webp".to_owned()),
                width: Some(512),
                height: Some(512),
                size: Some(32_768),
                thumbnail_url: Some("mxc://example.org/sticker-thumb".to_owned()),
                thumbnail_source_json: None,
                thumbnail_mime_type: Some("image/png".to_owned()),
                is_animated: Some(true),
            },
            json!({
                "type": "Sticker",
                "body": "animated sticker",
                "url": "mxc://example.org/animated-sticker",
                "mime_type": "image/webp",
                "width": 512,
                "height": 512,
                "size": 32_768,
                "thumbnail_url": "mxc://example.org/sticker-thumb",
                "thumbnail_mime_type": "image/png",
                "is_animated": true
            }),
        ),
        (
            EventContent::Sticker {
                body: "encrypted sticker".to_owned(),
                url: String::new(),
                source_json: Some(r#"{"file":{"url":"mxc://example.org/enc-sticker"}}"#.to_owned()),
                mime_type: Some("image/webp".to_owned()),
                width: Some(256),
                height: Some(256),
                size: Some(16_384),
                thumbnail_url: None,
                thumbnail_source_json: Some(
                    r#"{"file":{"url":"mxc://example.org/enc-sticker-thumb"}}"#.to_owned(),
                ),
                thumbnail_mime_type: Some("image/png".to_owned()),
                is_animated: Some(false),
            },
            json!({
                "type": "Sticker",
                "body": "encrypted sticker",
                "url": "",
                "source_json": r#"{"file":{"url":"mxc://example.org/enc-sticker"}}"#,
                "mime_type": "image/webp",
                "width": 256,
                "height": 256,
                "size": 16_384,
                "thumbnail_source_json": r#"{"file":{"url":"mxc://example.org/enc-sticker-thumb"}}"#,
                "thumbnail_mime_type": "image/png",
                "is_animated": false
            }),
        ),
    ];

    for (content, expected) in cases {
        assert_round_trip(content, expected);
    }
}

#[test]
fn state_and_call_event_content_variants_preserve_their_tags_and_fields() {
    let cases = [
        (
            EventContent::Location {
                body: "location".to_owned(),
                geo_uri: "geo:52.37,4.89".to_owned(),
            },
            json!({
                "type": "Location",
                "body": "location",
                "geo_uri": "geo:52.37,4.89"
            }),
        ),
        (
            EventContent::Notice {
                body: "notice".to_owned(),
                formatted_body: Some("<strong>notice</strong>".to_owned()),
            },
            json!({
                "type": "Notice",
                "body": "notice",
                "formatted_body": "<strong>notice</strong>"
            }),
        ),
        (
            EventContent::Emote {
                body: "waves".to_owned(),
                formatted_body: None,
            },
            json!({
                "type": "Emote",
                "body": "waves",
                "formatted_body": null
            }),
        ),
        (
            EventContent::State {
                state_type: "m.room.name".to_owned(),
                description: "Room name changed".to_owned(),
            },
            json!({
                "type": "State",
                "state_type": "m.room.name",
                "description": "Room name changed"
            }),
        ),
        (
            EventContent::RtcNotification {
                call_intent: Some("audio".to_owned()),
                declined_by_user_ids: vec!["@bob:example.org".to_owned()],
                active_call: None,
                sender_ts: Some(1_700_000_000_123),
            },
            json!({
                "type": "RtcNotification",
                "call_intent": "audio",
                "declined_by_user_ids": ["@bob:example.org"],
                "active_call": null,
                "sender_ts": 1_700_000_000_123u64
            }),
        ),
        (
            EventContent::RtcDecline {
                notification_event_id: "$notification:example.org".to_owned(),
            },
            json!({
                "type": "RtcDecline",
                "notification_event_id": "$notification:example.org"
            }),
        ),
        (EventContent::Redacted, json!({ "type": "Redacted" })),
        (
            EventContent::Encrypted {
                cause: Default::default(),
                reason: "missing room key".to_owned(),
            },
            json!({
                "type": "Encrypted",
                "reason": "missing room key",
                "cause": "unknown"
            }),
        ),
        (
            EventContent::Unknown {
                event_type: "org.example.custom".to_owned(),
            },
            json!({
                "type": "Unknown",
                "event_type": "org.example.custom"
            }),
        ),
    ];

    for (content, expected) in cases {
        assert_round_trip(content, expected);
    }
}

#[test]
fn encrypted_causes_tolerate_older_and_future_payloads() {
    for payload in [
        json!({ "type": "Encrypted", "reason": "older core label" }),
        json!({ "type": "Encrypted", "reason": "future core label", "cause": "future_reason" }),
    ] {
        let content: EventContent = serde_json::from_value(payload).expect("compatible content");
        assert!(matches!(
            content,
            EventContent::Encrypted {
                cause: tungstn_core::timeline::DecryptionFailureCause::Unknown,
                ..
            }
        ));
    }
    assert_round_trip(
        EventContent::Encrypted {
            reason: "Sender device is not signed by its owner".to_owned(),
            cause: tungstn_core::timeline::DecryptionFailureCause::SenderDeviceUnsigned,
        },
        json!({ "type": "Encrypted", "reason": "Sender device is not signed by its owner", "cause": "sender_device_unsigned" }),
    );
}

#[test]
fn every_status_and_local_send_state_variant_preserves_external_tagging() {
    for (status, expected) in [
        (EventStatus::Sending, json!("Sending")),
        (EventStatus::Sent, json!("Sent")),
        (EventStatus::Synced, json!("Synced")),
        (
            EventStatus::Error {
                message: "failed".to_owned(),
            },
            json!({ "Error": { "message": "failed" } }),
        ),
    ] {
        assert_round_trip(status, expected);
    }

    for (state, expected) in [
        (LocalSendState::Sending, json!("Sending")),
        (
            LocalSendState::Sent {
                event_id: "$event:example.org".to_owned(),
            },
            json!({ "Sent": { "event_id": "$event:example.org" } }),
        ),
        (
            LocalSendState::Error {
                message: "failed".to_owned(),
                is_recoverable: false,
                failure: None,
            },
            json!({ "Error": {
                "message": "failed",
                "is_recoverable": false,
                "failure": null
            } }),
        ),
    ] {
        assert_round_trip(state, expected);
    }
}

#[test]
fn timeline_event_and_every_item_variant_preserve_deserialization_contracts() {
    let event = json!({
        "timeline_item_id": "timeline-item",
        "event_or_transaction_id": "$event:example.org",
        "remote_event_id": "$event:example.org",
        "transaction_id": null,
        "is_remote": true,
        "local_send_state": null,
        "sender_id": "@alice:example.org",
        "sender_name": "Alice",
        "sender_avatar_url": null,
        "timestamp": 1_700_000_000_000_u64,
        "content": { "type": "Redacted" },
        "status": "Synced",
        "is_edited": false,
        "reactions": [{
            "key": "👍",
            "count": 1,
            "senders": ["@alice:example.org"],
            "includes_self": true,
            "failed": false,
        }],
        "reply_to_event_id": null,
        "reply_details": null,
        "is_redacted": true,
        "mentioned_user_ids": [],
        "room_mention": false,
        "raw_json": null
    });
    let event_data: TimelineEventData =
        serde_json::from_value(event.clone()).expect("timeline event should deserialize");
    assert_eq!(
        serde_json::to_value(event_data).expect("timeline event should serialize"),
        event
    );

    for item in [
        json!({ "type": "Event", "event": event }),
        json!({
            "type": "DateDivider",
            "timeline_item_id": "date-divider",
            "timestamp": 1_752_537_600_000_u64
        }),
        json!({
            "type": "ReadMarker",
            "timeline_item_id": "read-marker"
        }),
        json!({
            "type": "TimelineStart",
            "timeline_item_id": "timeline-start"
        }),
    ] {
        let item_data: TimelineItemData =
            serde_json::from_value(item.clone()).expect("timeline item should deserialize");
        assert_eq!(
            serde_json::to_value(item_data).expect("timeline item should serialize"),
            item
        );
    }

    let event_item: TimelineItemData = serde_json::from_value(json!({
        "type": "Event",
        "event": event
    }))
    .expect("event item should deserialize");
    assert_eq!(
        event_item
            .as_event()
            .map(|item| item.timeline_item_id.as_str()),
        Some("timeline-item")
    );

    let virtual_item: TimelineItemData = serde_json::from_value(json!({
        "type": "TimelineStart",
        "timeline_item_id": "timeline-start"
    }))
    .expect("virtual item should deserialize");
    assert!(virtual_item.as_event().is_none());
}
