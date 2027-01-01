//! Message metadata and special message-like content conversion contracts.

use std::collections::HashMap;

use matrix_sdk::ruma::{
    OwnedMxcUri, event_id,
    events::{
        AnySyncTimelineEvent, Mentions,
        room::{
            ImageInfo, MediaSource, ThumbnailInfo,
            message::{MessageType, RedactedRoomMessageEventContent},
        },
        sticker::{StickerEventContent, StickerMediaSource},
    },
    owned_user_id,
    serde::Raw,
    uint,
    user_id,
};
use matrix_sdk_test::event_factory::EventFactory;
use serde_json::{Value, json};

use crate::timeline::{
    EventContent, EventStatus, TimelineEventData, TimelineReplyDetails, TimelineReplyEventData,
};

use super::{
    super::ConvertedTimelineEvent,
    support::{ITEM_ID_SCOPE, SdkTimelineFixture},
};

const SENDER_ID: &str = "@alice:example.org";
const BASE_TIMESTAMP: u64 = 1_730_000_000_000;

struct ExpectedRemoteEvent {
    event_id: String,
    timestamp: u64,
    content: EventContent,
    reply_to_event_id: Option<String>,
    is_edited: bool,
    is_redacted: bool,
    mentioned_user_ids: Vec<String>,
    room_mention: bool,
    raw_json: Value,
}

fn raw_json(event: &Raw<AnySyncTimelineEvent>) -> Value {
    serde_json::from_str(event.json().get()).expect("raw event contains JSON")
}

fn assert_remote_event(
    item: &matrix_sdk_ui::timeline::TimelineItem,
    converted: ConvertedTimelineEvent,
    expected: ExpectedRemoteEvent,
) {
    let reply_details = expected
        .reply_to_event_id
        .as_ref()
        .map(|_| TimelineReplyDetails::Unavailable);

    assert!(!converted.is_local_echo);
    assert_eq!(converted.local_transaction_id, None);
    assert_eq!(converted.local_sent_event_id, None);
    assert_eq!(
        converted.data,
        TimelineEventData {
            timeline_item_id: format!("{ITEM_ID_SCOPE}{}", item.unique_id().0),
            event_or_transaction_id: expected.event_id.clone(),
            remote_event_id: Some(expected.event_id),
            transaction_id: None,
            is_remote: true,
            local_send_state: None,
            sender_name: SENDER_ID.to_owned(),
            sender_id: SENDER_ID.to_owned(),
            sender_avatar_url: None,
            timestamp: expected.timestamp,
            content: expected.content,
            status: EventStatus::Synced,
            is_edited: expected.is_edited,
            reactions: Vec::new(),
            reply_to_event_id: expected.reply_to_event_id,
            thread_root_event_id: None,
            thread_reply_count: None,
            latest_thread_reply: None,
            reply_details,
            is_redacted: expected.is_redacted,
            mentioned_user_ids: expected.mentioned_user_ids,
            room_mention: expected.room_mention,
            raw_json: Some(expected.raw_json),
        }
    );
}

#[tokio::test]
async fn verification_requests_remain_sdk_protocol_traffic_outside_the_timeline_projection() {
    let fixture = SdkTimelineFixture::new().await;
    let event_id = event_id!("$verification-request:example.org");
    let event_json = json!({
        "content": {
            "body": "Verification request",
            "from_device": "ALICE",
            "methods": ["m.sas.v1"],
            "msgtype": "m.key.verification.request",
            "to": "@me:example.org"
        },
        "event_id": event_id,
        "origin_server_ts": BASE_TIMESTAMP,
        "sender": SENDER_ID,
        "type": "m.room.message"
    });
    let event = Raw::<AnySyncTimelineEvent>::from_json_string(event_json.to_string())
        .expect("verification request is a raw timeline event");
    let item = fixture.sync_event(event, event_id).await;

    assert!(fixture.convert_item(&item, &HashMap::new()).is_none());
}

#[tokio::test]
async fn reply_and_mentions_preserve_positive_bridge_metadata() {
    let fixture = SdkTimelineFixture::new().await;
    let sender = user_id!("@alice:example.org");
    let event_id = event_id!("$reply-with-mentions:example.org");
    let replied_to = event_id!("$replied-to:example.org");
    let mut mentions = Mentions::with_user_ids([
        owned_user_id!("@zoe:example.org"),
        owned_user_id!("@bob:example.org"),
    ]);
    mentions.room = true;
    let event = EventFactory::new()
        .text_msg("reply with mentions")
        .reply_to(replied_to)
        .mentions(mentions)
        .sender(sender)
        .event_id(event_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    let expected_raw_json = raw_json(&event);
    let item = fixture.sync_event(event, event_id).await;

    assert_remote_event(
        &item,
        fixture.convert_event(&item),
        ExpectedRemoteEvent {
            event_id: event_id.to_string(),
            timestamp: BASE_TIMESTAMP,
            content: EventContent::Text {
                body: "reply with mentions".to_owned(),
                formatted_body: None,
                format: None,
            },
            reply_to_event_id: Some(replied_to.to_string()),
            is_edited: false,
            is_redacted: false,
            mentioned_user_ids: vec!["@bob:example.org".to_owned(), "@zoe:example.org".to_owned()],
            room_mention: true,
            raw_json: expected_raw_json,
        },
    );
}

#[tokio::test]
async fn bundled_edit_sets_the_bridge_edit_flag_and_replacement_content() {
    let fixture = SdkTimelineFixture::new().await;
    let sender = user_id!("@alice:example.org");
    let event_id = event_id!("$edited-message:example.org");
    let edit_event_id = event_id!("$replacement:example.org");
    let replacement = EventFactory::new()
        .text_msg("* edited body")
        .edit(event_id, MessageType::text_plain("edited body").into())
        .sender(sender)
        .event_id(edit_event_id)
        .server_ts(BASE_TIMESTAMP + 1)
        .into_raw_sync();
    let event = EventFactory::new()
        .text_msg("original body")
        .with_bundled_edit(replacement)
        .sender(sender)
        .event_id(event_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    let expected_raw_json = raw_json(&event);
    let item = fixture.sync_event(event, event_id).await;

    assert_remote_event(
        &item,
        fixture.convert_event(&item),
        ExpectedRemoteEvent {
            event_id: event_id.to_string(),
            timestamp: BASE_TIMESTAMP,
            content: EventContent::Text {
                body: "edited body".to_owned(),
                formatted_body: None,
                format: None,
            },
            reply_to_event_id: None,
            is_edited: true,
            is_redacted: false,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
            raw_json: expected_raw_json,
        },
    );
}

#[tokio::test]
async fn plain_and_encrypted_stickers_preserve_the_intentional_url_contract() {
    let fixture = SdkTimelineFixture::new().await;
    let sender = user_id!("@alice:example.org");
    let plain_event_id = event_id!("$plain-sticker:example.org");
    let mut plain_info = ImageInfo::new();
    plain_info.mimetype = Some("image/webp".to_owned());
    plain_info.width = Some(uint!(512));
    plain_info.height = Some(uint!(384));
    plain_info.size = Some(uint!(24_576));
    plain_info.is_animated = Some(true);
    plain_info.thumbnail_source = Some(MediaSource::Plain(OwnedMxcUri::from(
        "mxc://example.org/plain-sticker-thumb",
    )));
    let mut plain_thumb_info = ThumbnailInfo::new();
    plain_thumb_info.mimetype = Some("image/png".to_owned());
    plain_info.thumbnail_info = Some(Box::new(plain_thumb_info));
    let plain_event = EventFactory::new()
        .sticker(
            "plain sticker",
            plain_info,
            OwnedMxcUri::from("mxc://example.org/plain-sticker"),
        )
        .sender(sender)
        .event_id(plain_event_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    let plain_raw_json = raw_json(&plain_event);
    let plain_item = fixture.sync_event(plain_event, plain_event_id).await;

    assert_remote_event(
        &plain_item,
        fixture.convert_event(&plain_item),
        ExpectedRemoteEvent {
            event_id: plain_event_id.to_string(),
            timestamp: BASE_TIMESTAMP,
            content: EventContent::Sticker {
                body: "plain sticker".to_owned(),
                url: "mxc://example.org/plain-sticker".to_owned(),
                source_json: None,
                mime_type: Some("image/webp".to_owned()),
                width: Some(512),
                height: Some(384),
                size: Some(24_576),
                thumbnail_url: Some("mxc://example.org/plain-sticker-thumb".to_owned()),
                thumbnail_source_json: None,
                thumbnail_mime_type: Some("image/png".to_owned()),
                is_animated: Some(true),
            },
            reply_to_event_id: None,
            is_edited: false,
            is_redacted: false,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
            raw_json: plain_raw_json,
        },
    );

    let encrypted_event_id = event_id!("$encrypted-sticker:example.org");
    let encrypted_content: StickerEventContent = serde_json::from_value(json!({
        "body": "encrypted sticker",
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
            "size": 16_384,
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
    }))
    .expect("encrypted sticker content deserializes");
    let expected_source_json = match &encrypted_content.source {
        StickerMediaSource::Encrypted(file) => {
            serde_json::to_string(&MediaSource::Encrypted(file.clone()))
                .expect("encrypted sticker source serializes")
        }
        other => panic!("expected encrypted sticker source, got {other:?}"),
    };
    let expected_thumb_source_json = serde_json::to_string(
        encrypted_content
            .info
            .thumbnail_source
            .as_ref()
            .expect("encrypted thumbnail source"),
    )
    .expect("encrypted sticker thumbnail serializes");
    let encrypted_event = EventFactory::new()
        .event(encrypted_content)
        .sender(sender)
        .event_id(encrypted_event_id)
        .server_ts(BASE_TIMESTAMP + 1)
        .into_raw_sync();
    let encrypted_raw_json = raw_json(&encrypted_event);
    let encrypted_item = fixture
        .sync_event(encrypted_event, encrypted_event_id)
        .await;

    let converted_encrypted = fixture.convert_event(&encrypted_item);
    match &converted_encrypted.data.content {
        EventContent::Sticker {
            source_json,
            thumbnail_source_json,
            ..
        } => {
            let decoded: MediaSource = serde_json::from_str(
                source_json
                    .as_deref()
                    .expect("encrypted sticker emits source_json"),
            )
            .expect("source_json round-trips as MediaSource");
            assert!(
                matches!(decoded, MediaSource::Encrypted(file) if file.url.as_str() == "mxc://example.org/encrypted-sticker")
            );
            let decoded_thumb: MediaSource = serde_json::from_str(
                thumbnail_source_json
                    .as_deref()
                    .expect("encrypted sticker emits thumbnail_source_json"),
            )
            .expect("thumbnail_source_json round-trips as MediaSource");
            assert!(
                matches!(decoded_thumb, MediaSource::Encrypted(file) if file.url.as_str() == "mxc://example.org/encrypted-sticker-thumb")
            );
        }
        other => panic!("expected sticker content, got {other:?}"),
    }

    assert_remote_event(
        &encrypted_item,
        converted_encrypted,
        ExpectedRemoteEvent {
            event_id: encrypted_event_id.to_string(),
            timestamp: BASE_TIMESTAMP + 1,
            content: EventContent::Sticker {
                body: "encrypted sticker".to_owned(),
                // The bridge cannot expose encrypted media as a directly usable URL.
                url: String::new(),
                source_json: Some(expected_source_json.clone()),
                mime_type: Some("image/webp".to_owned()),
                width: Some(256),
                height: Some(256),
                size: Some(16_384),
                thumbnail_url: None,
                thumbnail_source_json: Some(expected_thumb_source_json.clone()),
                thumbnail_mime_type: Some("image/png".to_owned()),
                is_animated: Some(false),
            },
            reply_to_event_id: None,
            is_edited: false,
            is_redacted: false,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
            raw_json: encrypted_raw_json,
        },
    );

    // Invalid/non-MXC URLs in plain and encrypted sticker + thumbnail sources must be rejected.
    let invalid_plain_event_id = event_id!("$invalid-plain-sticker:example.org");
    let mut invalid_plain_info = ImageInfo::new();
    invalid_plain_info.thumbnail_source = Some(MediaSource::Plain(OwnedMxcUri::from(
        "https://evil.example/thumb.png",
    )));
    let invalid_plain_event = EventFactory::new()
        .sticker(
            "invalid plain sticker",
            invalid_plain_info,
            OwnedMxcUri::from("https://evil.example/sticker.png"),
        )
        .sender(sender)
        .event_id(invalid_plain_event_id)
        .server_ts(BASE_TIMESTAMP + 2)
        .into_raw_sync();
    let invalid_plain_raw_json = raw_json(&invalid_plain_event);
    let invalid_plain_item = fixture
        .sync_event(invalid_plain_event, invalid_plain_event_id)
        .await;

    assert_remote_event(
        &invalid_plain_item,
        fixture.convert_event(&invalid_plain_item),
        ExpectedRemoteEvent {
            event_id: invalid_plain_event_id.to_string(),
            timestamp: BASE_TIMESTAMP + 2,
            content: EventContent::Sticker {
                body: "invalid plain sticker".to_owned(),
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
            },
            reply_to_event_id: None,
            is_edited: false,
            is_redacted: false,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
            raw_json: invalid_plain_raw_json,
        },
    );

    let invalid_encrypted_event_id = event_id!("$invalid-encrypted-sticker:example.org");
    let invalid_encrypted_content: StickerEventContent = serde_json::from_value(json!({
        "body": "invalid encrypted sticker",
        "file": {
            "url": "mxc://example.org/sticker?query=bad",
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
                "url": "https://evil.example/encrypted-thumb",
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
    }))
    .expect("invalid encrypted sticker content deserializes");
    let invalid_encrypted_event = EventFactory::new()
        .event(invalid_encrypted_content)
        .sender(sender)
        .event_id(invalid_encrypted_event_id)
        .server_ts(BASE_TIMESTAMP + 3)
        .into_raw_sync();
    let invalid_encrypted_raw_json = raw_json(&invalid_encrypted_event);
    let invalid_encrypted_item = fixture
        .sync_event(invalid_encrypted_event, invalid_encrypted_event_id)
        .await;

    assert_remote_event(
        &invalid_encrypted_item,
        fixture.convert_event(&invalid_encrypted_item),
        ExpectedRemoteEvent {
            event_id: invalid_encrypted_event_id.to_string(),
            timestamp: BASE_TIMESTAMP + 3,
            content: EventContent::Sticker {
                body: "invalid encrypted sticker".to_owned(),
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
            },
            reply_to_event_id: None,
            is_edited: false,
            is_redacted: false,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
            raw_json: invalid_encrypted_raw_json,
        },
    );

    // Replying to the encrypted sticker resolves the embedded reply target with full E2EE metadata.
    let reply_event_id = event_id!("$reply-to-encrypted-sticker:example.org");
    let reply_event = EventFactory::new()
        .text_msg("nice sticker")
        .reply_to(encrypted_event_id)
        .sender(sender)
        .event_id(reply_event_id)
        .server_ts(BASE_TIMESTAMP + 4)
        .into_raw_sync();
    fixture.sync_event(reply_event, reply_event_id).await;
    fixture
        .timeline
        .fetch_details_for_event(reply_event_id)
        .await
        .expect("SDK resolves reply details for in-timeline encrypted sticker");
    let reply_item = fixture
        .wait_for_event(
            |event| {
                event.event_id() == Some(reply_event_id)
                    && matches!(
                        event.content().as_msglike().and_then(|msg| msg.in_reply_to.as_ref()),
                        Some(reply) if matches!(reply.event, matrix_sdk_ui::timeline::TimelineDetails::Ready(_))
                    )
            },
            "ready reply details for encrypted sticker",
        )
        .await;
    let converted_reply = fixture.convert_event(&reply_item);
    assert_eq!(
        converted_reply.data.reply_details,
        Some(TimelineReplyDetails::Ready {
            event: Box::new(TimelineReplyEventData {
                sender_id: SENDER_ID.to_owned(),
                sender_name: SENDER_ID.to_owned(),
                sender_avatar_url: None,
                timestamp: BASE_TIMESTAMP + 1,
                content: EventContent::Sticker {
                    body: "encrypted sticker".to_owned(),
                    url: String::new(),
                    source_json: Some(expected_source_json),
                    mime_type: Some("image/webp".to_owned()),
                    width: Some(256),
                    height: Some(256),
                    size: Some(16_384),
                    thumbnail_url: None,
                    thumbnail_source_json: Some(expected_thumb_source_json),
                    thumbnail_mime_type: Some("image/png".to_owned()),
                    is_animated: Some(false),
                },
                is_edited: false,
                is_redacted: false,
            }),
        })
    );
}

#[tokio::test]
async fn redacted_message_maps_to_redacted_content_and_flag() {
    let fixture = SdkTimelineFixture::new().await;
    let sender = user_id!("@alice:example.org");
    let event_id = event_id!("$redacted-message:example.org");
    let event = EventFactory::new()
        .redacted(sender, RedactedRoomMessageEventContent::new())
        .sender(sender)
        .event_id(event_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    let expected_raw_json = raw_json(&event);
    let item = fixture.sync_event(event, event_id).await;

    assert_remote_event(
        &item,
        fixture.convert_event(&item),
        ExpectedRemoteEvent {
            event_id: event_id.to_string(),
            timestamp: BASE_TIMESTAMP,
            content: EventContent::Redacted,
            reply_to_event_id: None,
            is_edited: false,
            is_redacted: true,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
            raw_json: expected_raw_json,
        },
    );
}

#[tokio::test]
async fn legacy_call_notify_is_hidden_even_when_unfiltered() {
    let fixture = SdkTimelineFixture::including_filtered_events().await;
    let event_id = event_id!("$legacy-call-notify:example.org");
    let event_json = json!({
        "content": {
            "application": "m.call",
            "call_id": "",
            "m.mentions": {
                "room": true,
                "user_ids": []
            },
            "notify_type": "ring"
        },
        "event_id": event_id,
        "origin_server_ts": BASE_TIMESTAMP,
        "sender": SENDER_ID,
        "type": "org.matrix.msc4075.call.notify"
    });
    let event = Raw::<AnySyncTimelineEvent>::from_json_string(event_json.to_string())
        .expect("legacy call notification is a raw timeline event");
    let item = fixture.sync_event(event, event_id).await;
    let member_map = Default::default();

    assert!(fixture.convert_item(&item, &member_map).is_none());
}
