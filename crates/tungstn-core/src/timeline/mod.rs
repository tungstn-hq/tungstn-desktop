//! Timeline management.
//!
//! Inspired by Element X iOS's timeline architecture: events are converted
//! into a flat, frontend-friendly representation and streamed reactively
//! via the event bus. Pagination is handled by the room handle.

pub(crate) mod decryption;

use matrix_sdk::deserialized_responses::{TimelineEvent, TimelineEventKind};
use matrix_sdk::ruma::events::room::MediaSource;
use matrix_sdk::ruma::events::room::message::MessageType;
use matrix_sdk::ruma::events::sticker::{StickerEventContent, StickerMediaSource};
use matrix_sdk::ruma::events::{
    AnySyncMessageLikeEvent, AnySyncStateEvent, AnySyncTimelineEvent, MessageLikeEventType,
};
pub use tungstn_ipc_types::{
    DecryptionFailureCause, EventContent, EventStatus, LocalSendAffectedDevices,
    LocalSendFailureAction, LocalSendFailureDescriptor, LocalSendFailureReason,
    LocalSendFailureResolutionResult, LocalSendFailureScope, LocalSendState, ReactionGroup,
    RtcActiveCallInfo, TimelineDiff, TimelineEventData, TimelineEventReadReceipts,
    TimelineEventReadReceiptsPage, TimelineItemData, TimelineReadReceiptDelta,
    TimelineReadReceiptEntry, TimelineReplyDetails, TimelineReplyEventData,
};

pub(crate) const MATRIX_RTC_CALL_MEMBER_EVENT_TYPES: &[&str] = &[
    "org.matrix.msc3401.call.member",
    "m.call.member",
    "org.matrix.msc4143.rtc.member",
    "m.rtc.member",
];
pub(crate) const ROOM_SOUNDBOARD_EVENT_TYPES: &[&str] =
    crate::soundboard::ROOM_SOUNDBOARD_READ_EVENT_TYPES;
const HIDDEN_MATRIX_RTC_MESSAGE_LIKE_EVENT_TYPES: &[&str] = &[
    "org.matrix.msc4075.call.notify",
    "m.call.notify",
    "org.matrix.msc4143.rtc.member",
    "m.rtc.member",
];
// ── Media source helpers ─────────────────────────────────

fn media_source_url(source: &MediaSource) -> Option<String> {
    match source {
        MediaSource::Plain(uri) => crate::media::validated_mxc(uri.as_str()).map(str::to_owned),
        MediaSource::Encrypted(_) => None,
    }
}

fn encrypted_media_source_json(source: &MediaSource) -> Option<String> {
    match source {
        MediaSource::Plain(_) => None,
        MediaSource::Encrypted(file) => {
            crate::media::validated_mxc(file.url.as_str())?;
            serde_json::to_string(source).ok()
        }
    }
}

pub(crate) fn sticker_source_url(source: &StickerMediaSource) -> String {
    match source {
        StickerMediaSource::Plain(uri) => crate::media::validated_mxc(uri.as_str())
            .unwrap_or_default()
            .to_owned(),
        StickerMediaSource::Encrypted(_) => String::new(),
        _ => String::new(),
    }
}

pub(crate) fn encrypted_sticker_source_json(source: &StickerMediaSource) -> Option<String> {
    match source {
        StickerMediaSource::Plain(_) => None,
        StickerMediaSource::Encrypted(file) => {
            encrypted_media_source_json(&MediaSource::Encrypted(file.clone()))
        }
        _ => None,
    }
}

pub(crate) fn convert_sticker_content(sticker: &StickerEventContent) -> EventContent {
    let info = &sticker.info;
    EventContent::Sticker {
        body: sticker.body.clone(),
        url: sticker_source_url(&sticker.source),
        source_json: encrypted_sticker_source_json(&sticker.source),
        mime_type: info.mimetype.clone(),
        width: info.width.and_then(|v| u32::try_from(u64::from(v)).ok()),
        height: info.height.and_then(|v| u32::try_from(u64::from(v)).ok()),
        size: info.size.map(u64::from),
        thumbnail_url: info.thumbnail_source.as_ref().and_then(media_source_url),
        thumbnail_source_json: info
            .thumbnail_source
            .as_ref()
            .and_then(encrypted_media_source_json),
        thumbnail_mime_type: info
            .thumbnail_info
            .as_ref()
            .and_then(|thumb| thumb.mimetype.clone()),
        is_animated: info.is_animated,
    }
}

// ── Event conversion ────────────────────────────────────

/// Detached events carry only the MXID. Use the membership in the room that supplied the event.
pub(crate) async fn fill_room_sender(
    room: &matrix_sdk::Room,
    sender_id: &str,
    name: &mut String,
    avatar_url: &mut Option<String>,
) {
    if let Ok(sender) = <&matrix_sdk::ruma::UserId>::try_from(sender_id)
        && let Ok(Some(member)) = room.get_member_no_sync(sender).await
    {
        *name = member
            .display_name()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(sender_id)
            .to_owned();
        *avatar_url = member
            .avatar_url()
            .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned));
    }
}

/// Minimal fields projected out of a raw Matrix event JSON string without
/// retaining or shipping the full `serde_json::Value` tree over IPC.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct RawEventProjection {
    pub(crate) remote_transaction_id: Option<String>,
    pub(crate) is_replacement: bool,
    pub(crate) rtc_raw_type: Option<String>,
    pub(crate) rtc_sender_ts: Option<u64>,
}

/// Parse only the projected wire fields from a raw Matrix event JSON payload.
///
/// Tolerates malformed or unexpected field types without allocating a full
/// `serde_json::Value` tree.
pub(crate) fn extract_raw_event_projection(
    raw_json: &str,
    is_local_echo: bool,
    include_rtc_fields: bool,
) -> RawEventProjection {
    use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

    struct LossyString(Option<String>);
    impl<'de> Deserialize<'de> for LossyString {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = Option<String>;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("any JSON value")
                }
                fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                    Ok(Some(v.to_owned()))
                }
                fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                    Ok(Some(v))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_none<E>(self) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(None)
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                    Ok(None)
                }
            }
            deserializer.deserialize_any(V).map(Self)
        }
    }

    struct LossyU64(Option<u64>);
    impl<'de> Deserialize<'de> for LossyU64 {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = Option<u64>;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("any JSON value")
                }
                fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                    Ok(Some(v))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                    Ok(u64::try_from(v).ok())
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_none<E>(self) -> Result<Self::Value, E> {
                    Ok(None)
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(None)
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                    Ok(None)
                }
            }
            deserializer.deserialize_any(V).map(Self)
        }
    }

    #[derive(Default)]
    struct LossyUnsigned {
        transaction_id: Option<String>,
    }
    impl<'de> Deserialize<'de> for LossyUnsigned {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = LossyUnsigned;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("any JSON value")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut out = LossyUnsigned::default();
                    while let Some(key) = map.next_key::<String>()? {
                        if key == "transaction_id" {
                            out.transaction_id = map.next_value::<LossyString>()?.0;
                        } else {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                    Ok(out)
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(LossyUnsigned::default())
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(LossyUnsigned::default())
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(LossyUnsigned::default())
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(LossyUnsigned::default())
                }
                fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                    Ok(LossyUnsigned::default())
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(LossyUnsigned::default())
                }
                fn visit_none<E>(self) -> Result<Self::Value, E> {
                    Ok(LossyUnsigned::default())
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(LossyUnsigned::default())
                }
            }
            deserializer.deserialize_any(V)
        }
    }

    #[derive(Default)]
    struct LossyRelatesTo {
        is_replacement: bool,
    }
    impl<'de> Deserialize<'de> for LossyRelatesTo {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = LossyRelatesTo;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("any JSON value")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut out = LossyRelatesTo::default();
                    while let Some(key) = map.next_key::<String>()? {
                        if key == "rel_type" {
                            out.is_replacement =
                                map.next_value::<LossyString>()?.0.as_deref() == Some("m.replace");
                        } else {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                    Ok(out)
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(LossyRelatesTo::default())
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(LossyRelatesTo::default())
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(LossyRelatesTo::default())
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(LossyRelatesTo::default())
                }
                fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                    Ok(LossyRelatesTo::default())
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(LossyRelatesTo::default())
                }
                fn visit_none<E>(self) -> Result<Self::Value, E> {
                    Ok(LossyRelatesTo::default())
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(LossyRelatesTo::default())
                }
            }
            deserializer.deserialize_any(V)
        }
    }

    #[derive(Default)]
    struct LossyContent {
        is_replacement: bool,
        sender_ts: Option<u64>,
    }
    impl<'de> Deserialize<'de> for LossyContent {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = LossyContent;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("any JSON value")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut out = LossyContent::default();
                    while let Some(key) = map.next_key::<String>()? {
                        match key.as_str() {
                            "m.relates_to" => {
                                out.is_replacement =
                                    map.next_value::<LossyRelatesTo>()?.is_replacement;
                            }
                            "sender_ts" => {
                                out.sender_ts = map.next_value::<LossyU64>()?.0;
                            }
                            _ => {
                                let _ = map.next_value::<IgnoredAny>()?;
                            }
                        }
                    }
                    Ok(out)
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(LossyContent::default())
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(LossyContent::default())
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(LossyContent::default())
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(LossyContent::default())
                }
                fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                    Ok(LossyContent::default())
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(LossyContent::default())
                }
                fn visit_none<E>(self) -> Result<Self::Value, E> {
                    Ok(LossyContent::default())
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(LossyContent::default())
                }
            }
            deserializer.deserialize_any(V)
        }
    }

    #[derive(Default)]
    struct RawRoot {
        event_type: Option<String>,
        unsigned: LossyUnsigned,
        content: LossyContent,
    }
    impl<'de> Deserialize<'de> for RawRoot {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = RawRoot;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("a Matrix event JSON object")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut out = RawRoot::default();
                    while let Some(key) = map.next_key::<String>()? {
                        match key.as_str() {
                            "type" => out.event_type = map.next_value::<LossyString>()?.0,
                            "unsigned" => out.unsigned = map.next_value::<LossyUnsigned>()?,
                            "content" => out.content = map.next_value::<LossyContent>()?,
                            _ => {
                                let _ = map.next_value::<IgnoredAny>()?;
                            }
                        }
                    }
                    Ok(out)
                }
            }
            deserializer.deserialize_map(V)
        }
    }

    let Ok(parsed) = serde_json::from_str::<RawRoot>(raw_json) else {
        return RawEventProjection::default();
    };
    RawEventProjection {
        remote_transaction_id: if is_local_echo {
            None
        } else {
            parsed.unsigned.transaction_id.filter(|id| !id.is_empty())
        },
        is_replacement: parsed.content.is_replacement,
        rtc_raw_type: if include_rtc_fields {
            parsed.event_type
        } else {
            None
        },
        rtc_sender_ts: if include_rtc_fields {
            parsed.content.sender_ts
        } else {
            None
        },
    }
}

/// Convert a raw SDK `TimelineEvent` into our frontend-friendly `TimelineEventData`.
///
/// Returns `None` for events that should not appear in the timeline:
/// - Reactions (`m.reaction`) — aggregated separately onto message reactions
/// - Edit events (`m.replace` relations) — original message is already present
pub fn convert_timeline_event(event: &TimelineEvent) -> Option<TimelineEventData> {
    // Check if the event is still encrypted (UTD) before trying to deserialize.
    if event.kind.is_utd()
        && let TimelineEventKind::UnableToDecrypt { utd_info, .. } = &event.kind
    {
        let raw = event.raw();
        let (event_id, sender_id, timestamp) = match raw.deserialize() {
            Ok(ev) => (
                ev.event_id().to_string(),
                ev.sender().to_string(),
                ev.origin_server_ts().0.into(),
            ),
            Err(_) => return None,
        };

        let projected = extract_raw_event_projection(raw.json().get(), false, false);
        return Some(TimelineEventData {
            timeline_item_id: event_id.clone(),
            event_or_transaction_id: event_id.clone(),
            remote_event_id: Some(event_id),
            transaction_id: None,
            is_remote: true,
            local_send_state: None,
            sender_id: sender_id.clone(),
            sender_name: sender_id,
            sender_avatar_url: None,
            timestamp,
            content: decryption::encrypted_content(decryption::cause_from_raw(&utd_info.reason)),
            status: EventStatus::Synced,
            is_edited: false,
            reactions: Vec::new(),
            reply_to_event_id: None,
            thread_root_event_id: None,
            thread_reply_count: None,
            latest_thread_reply: None,
            reply_details: None,
            is_redacted: false,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
            remote_transaction_id: projected.remote_transaction_id,
            is_replacement: projected.is_replacement,
            rtc_raw_type: None,
        });
    }

    let raw = event.raw();
    let deserialized = match raw.deserialize() {
        Ok(ev) => ev,
        Err(e) => {
            tracing::warn!("Failed to deserialize timeline event: {e}");
            return None;
        }
    };

    let event_id = deserialized.event_id().to_string();
    let sender_id = deserialized.sender().to_string();
    let timestamp = deserialized.origin_server_ts().0.into();

    let (content, is_redacted, reply_to_event_id) = match &deserialized {
        AnySyncTimelineEvent::MessageLike(msg_event) => convert_message_like_event(msg_event)?,
        AnySyncTimelineEvent::State(state_event) => {
            let event_type = state_event.event_type().to_string();
            if should_hide_state_event(event_type.as_str()) {
                return None;
            }
            let (content, is_redacted) = convert_state_event(state_event);
            (content, is_redacted, None)
        }
    };

    let include_rtc = matches!(content, EventContent::RtcNotification { .. });
    let projected = extract_raw_event_projection(raw.json().get(), false, include_rtc);
    let (mentioned_user_ids, room_mention) = mentions_from_message_like(&deserialized);

    Some(TimelineEventData {
        timeline_item_id: event_id.clone(),
        event_or_transaction_id: event_id.clone(),
        remote_event_id: Some(event_id),
        transaction_id: None,
        is_remote: true,
        local_send_state: None,
        sender_id: sender_id.clone(),
        sender_name: sender_id, // patched with display name by room.rs after member lookup
        sender_avatar_url: None, // patched by room.rs after member lookup
        timestamp,
        content,
        status: EventStatus::Synced,
        is_edited: false,
        reactions: Vec::new(),
        reply_to_event_id,
        thread_root_event_id: None,
        thread_reply_count: None,
        latest_thread_reply: None,
        reply_details: None,
        is_redacted,
        mentioned_user_ids,
        room_mention,
        remote_transaction_id: projected.remote_transaction_id,
        is_replacement: projected.is_replacement,
        rtc_raw_type: projected.rtc_raw_type,
    })
}

/// Returns `None` for events that should be filtered from the timeline
/// (verification protocol traffic, reactions, and edit replacements). Otherwise
/// returns `(content, is_redacted, reply_to_event_id)`.
fn convert_message_like_event(
    event: &AnySyncMessageLikeEvent,
) -> Option<(EventContent, bool, Option<String>)> {
    use AnySyncMessageLikeEvent::*;

    match event {
        RoomMessage(msg) => match msg.as_original() {
            Some(original) => {
                use matrix_sdk::ruma::events::room::message::Relation;

                // Skip edit events — they replace an existing message that is
                // already in the timeline; the original event carries the edit flag.
                if let Some(Relation::Replacement(_)) = &original.content.relates_to {
                    return None;
                }

                if should_hide_room_message(&original.content.msgtype) {
                    return None;
                }

                // Extract reply-to event ID from an in-reply-to relation.
                let reply_to_event_id = original.content.relates_to.as_ref().and_then(|rel| {
                    if let Relation::Reply(reply) = rel {
                        Some(reply.in_reply_to.event_id.to_string())
                    } else {
                        None
                    }
                });

                let content = convert_message_type(&original.content.msgtype);
                Some((content, false, reply_to_event_id))
            }
            None => Some((EventContent::Redacted, true, None)),
        },

        RoomEncrypted(_) => Some((
            decryption::encrypted_content(DecryptionFailureCause::Unknown),
            false,
            None,
        )),

        Sticker(sticker) => match sticker.as_original() {
            Some(original) => {
                use matrix_sdk::ruma::events::room::message::Relation;

                if let Some(Relation::Replacement(_)) = &original.content.relates_to {
                    return None;
                }

                let reply_to_event_id = original.content.relates_to.as_ref().and_then(|rel| {
                    if let Relation::Reply(reply) = rel {
                        Some(reply.in_reply_to.event_id.to_string())
                    } else {
                        None
                    }
                });

                Some((
                    convert_sticker_content(&original.content),
                    false,
                    reply_to_event_id,
                ))
            }
            None => Some((EventContent::Redacted, true, None)),
        },

        // Reaction events are aggregated onto messages; skip inline display.
        Reaction(_) => None,

        RtcNotification(notification) => match notification.as_original() {
            Some(original) => Some((
                EventContent::RtcNotification {
                    call_intent: original
                        .content
                        .call_intent
                        .as_ref()
                        .map(|intent| intent.as_str().to_owned()),
                    declined_by_user_ids: Vec::new(),
                    active_call: None,
                    sender_ts: Some(original.content.sender_ts.0.into()),
                },
                false,
                None,
            )),
            None => Some((EventContent::Redacted, true, None)),
        },

        RtcDecline(decline) => match decline.as_original() {
            Some(original) => Some((
                EventContent::RtcDecline {
                    notification_event_id: original.content.relates_to.event_id.to_string(),
                },
                false,
                None,
            )),
            None => Some((EventContent::Redacted, true, None)),
        },

        _ => {
            let event_type = event.event_type();
            if should_hide_message_like_event(&event_type) {
                None
            } else {
                Some((
                    EventContent::Unknown {
                        event_type: event_type.to_string(),
                    },
                    false,
                    None,
                ))
            }
        }
    }
}

/// Extract `(mentioned_user_ids, room_mention)` from an optional `Mentions` value.
fn extract_mentions(mentions: Option<&matrix_sdk::ruma::events::Mentions>) -> (Vec<String>, bool) {
    match mentions {
        Some(m) => (m.user_ids.iter().map(|u| u.to_string()).collect(), m.room),
        None => (Vec::new(), false),
    }
}

/// Extract mentions from a raw `AnySyncTimelineEvent` (used in `convert_timeline_event`).
fn mentions_from_message_like(event: &AnySyncTimelineEvent) -> (Vec<String>, bool) {
    use AnySyncMessageLikeEvent::{RoomMessage, RtcNotification};
    use AnySyncTimelineEvent::MessageLike;

    if let MessageLike(RoomMessage(msg)) = event
        && let Some(original) = msg.as_original()
    {
        return extract_mentions(original.content.mentions.as_ref());
    }
    if let MessageLike(RtcNotification(notification)) = event
        && let Some(original) = notification.as_original()
    {
        return extract_mentions(original.content.mentions.as_ref());
    }
    (Vec::new(), false)
}

/// Public alias so `room.rs` can apply edit content without duplicating logic.
pub fn convert_message_type_pub(msgtype: &MessageType) -> EventContent {
    convert_message_type(msgtype)
}

fn convert_message_type(msgtype: &MessageType) -> EventContent {
    match msgtype {
        MessageType::Text(text) => EventContent::Text {
            body: text.body.clone(),
            formatted_body: text.formatted.as_ref().map(|f| f.body.clone()),
            format: text.formatted.as_ref().map(|f| f.format.to_string()),
        },
        MessageType::Image(image) => EventContent::Image {
            body: image.body.clone(),
            filename: Some(image.filename().to_owned()),
            caption: image.caption().map(str::to_owned),
            formatted_caption: image.formatted_caption().map(|f| f.body.clone()),
            url: media_source_url(&image.source).unwrap_or_default(),
            source_json: encrypted_media_source_json(&image.source),
            mime_type: image.info.as_ref().and_then(|i| i.mimetype.clone()),
            width: image
                .info
                .as_ref()
                .and_then(|i| i.width.map(|v| u64::from(v) as u32)),
            height: image
                .info
                .as_ref()
                .and_then(|i| i.height.map(|v| u64::from(v) as u32)),
            thumbnail_url: image
                .info
                .as_ref()
                .and_then(|i| i.thumbnail_source.as_ref())
                .and_then(media_source_url),
            thumbnail_mime_type: image
                .info
                .as_ref()
                .and_then(|i| i.thumbnail_info.as_ref())
                .and_then(|i| i.mimetype.clone()),
            blurhash: image.info.as_ref().and_then(|i| i.blurhash.clone()),
            size: image.info.as_ref().and_then(|i| i.size.map(|v| v.into())),
            is_animated: image.info.as_ref().and_then(|i| i.is_animated),
        },
        MessageType::Video(video) => EventContent::Video {
            body: video.body.clone(),
            filename: Some(video.filename().to_owned()),
            caption: video.caption().map(str::to_owned),
            formatted_caption: video.formatted_caption().map(|f| f.body.clone()),
            url: media_source_url(&video.source).unwrap_or_default(),
            source_json: encrypted_media_source_json(&video.source),
            mime_type: video.info.as_ref().and_then(|i| i.mimetype.clone()),
            width: video
                .info
                .as_ref()
                .and_then(|i| i.width.map(|v| u64::from(v) as u32)),
            height: video
                .info
                .as_ref()
                .and_then(|i| i.height.map(|v| u64::from(v) as u32)),
            thumbnail_url: video
                .info
                .as_ref()
                .and_then(|i| i.thumbnail_source.as_ref())
                .and_then(media_source_url),
            thumbnail_mime_type: video
                .info
                .as_ref()
                .and_then(|i| i.thumbnail_info.as_ref())
                .and_then(|i| i.mimetype.clone()),
            duration_ms: video
                .info
                .as_ref()
                .and_then(|i| i.duration.map(|d| d.as_millis() as u64)),
            size: video.info.as_ref().and_then(|i| i.size.map(|v| v.into())),
        },
        MessageType::File(file) => EventContent::File {
            body: file.body.clone(),
            filename: Some(file.filename().to_owned()),
            caption: file.caption().map(str::to_owned),
            formatted_caption: file.formatted_caption().map(|f| f.body.clone()),
            url: media_source_url(&file.source).unwrap_or_default(),
            source_json: encrypted_media_source_json(&file.source),
            mime_type: file.info.as_ref().and_then(|i| i.mimetype.clone()),
            size: file.info.as_ref().and_then(|i| i.size.map(|v| v.into())),
        },
        MessageType::Audio(audio) => EventContent::Audio {
            body: audio.body.clone(),
            filename: Some(audio.filename().to_owned()),
            caption: audio.caption().map(str::to_owned),
            formatted_caption: audio.formatted_caption().map(|f| f.body.clone()),
            url: media_source_url(&audio.source).unwrap_or_default(),
            source_json: encrypted_media_source_json(&audio.source),
            mime_type: audio.info.as_ref().and_then(|i| i.mimetype.clone()),
            duration_ms: audio
                .info
                .as_ref()
                .and_then(|i| i.duration.map(|d| d.as_millis() as u64)),
            size: audio.info.as_ref().and_then(|i| i.size.map(|v| v.into())),
        },
        MessageType::Notice(notice) => EventContent::Notice {
            body: notice.body.clone(),
            formatted_body: notice.formatted.as_ref().map(|f| f.body.clone()),
        },
        MessageType::Emote(emote) => EventContent::Emote {
            body: emote.body.clone(),
            formatted_body: emote.formatted.as_ref().map(|f| f.body.clone()),
        },
        MessageType::Location(location) => EventContent::Location {
            body: location.body.clone(),
            geo_uri: location.geo_uri.clone(),
        },
        _ => EventContent::Unknown {
            event_type: format!("m.room.message ({})", msgtype.msgtype()),
        },
    }
}

fn convert_state_event(event: &AnySyncStateEvent) -> (EventContent, bool) {
    let description = match event {
        AnySyncStateEvent::RoomMember(ev) => match ev.as_original() {
            Some(original) => {
                let membership = &original.content.membership;
                format!("{} {}", original.state_key, membership)
            }
            None => "membership changed".to_string(),
        },
        AnySyncStateEvent::RoomName(ev) => match ev.as_original() {
            Some(original) => {
                format!("changed the room name to \"{}\"", original.content.name)
            }
            None => "changed the room name".to_string(),
        },
        AnySyncStateEvent::RoomTopic(ev) => match ev.as_original() {
            Some(original) => {
                format!("changed the topic to \"{}\"", original.content.topic)
            }
            None => "changed the topic".to_string(),
        },
        _ => format!("{} state event", event.event_type()),
    };

    (
        EventContent::State {
            state_type: event.event_type().to_string(),
            description,
        },
        false,
    )
}

pub(crate) fn should_hide_state_event(event_type: &str) -> bool {
    MATRIX_RTC_CALL_MEMBER_EVENT_TYPES.contains(&event_type)
        || ROOM_SOUNDBOARD_EVENT_TYPES.contains(&event_type)
}

pub(crate) fn should_hide_room_message(msgtype: &MessageType) -> bool {
    matches!(msgtype, MessageType::VerificationRequest(_))
}

pub(crate) fn should_hide_message_like_event(event_type: &MessageLikeEventType) -> bool {
    matches!(
        event_type,
        MessageLikeEventType::RoomRedaction
            | MessageLikeEventType::KeyVerificationReady
            | MessageLikeEventType::KeyVerificationStart
            | MessageLikeEventType::KeyVerificationAccept
            | MessageLikeEventType::KeyVerificationKey
            | MessageLikeEventType::KeyVerificationMac
            | MessageLikeEventType::KeyVerificationDone
            | MessageLikeEventType::KeyVerificationCancel
    ) || HIDDEN_MATRIX_RTC_MESSAGE_LIKE_EVENT_TYPES.contains(&event_type.to_string().as_str())
}

#[cfg(test)]
mod timeline_tests;
#[cfg(test)]
mod verification_timeline_tests {
    use matrix_sdk::ruma::{
        device_id,
        events::{
            AnySyncMessageLikeEvent, MessageLikeEventType,
            key::verification::VerificationMethod,
            room::message::{KeyVerificationRequestEventContent, MessageType},
        },
        user_id,
    };

    use crate::timeline::{
        convert_message_like_event, should_hide_message_like_event, should_hide_room_message,
    };

    #[test]
    fn hides_typed_ruma_verification_request_messages() {
        let request = KeyVerificationRequestEventContent::new(
            "Verification request".to_owned(),
            vec![VerificationMethod::SasV1],
            device_id!("ALICE").to_owned(),
            user_id!("@bob:example.org").to_owned(),
        );

        assert!(should_hide_room_message(&MessageType::VerificationRequest(
            request
        )));

        let event: AnySyncMessageLikeEvent = serde_json::from_value(serde_json::json!({
            "content": {
                "body": "Verification request",
                "from_device": "ALICE",
                "methods": ["m.sas.v1"],
                "msgtype": "m.key.verification.request",
                "to": "@bob:example.org"
            },
            "event_id": "$verification:example.org",
            "origin_server_ts": 1_700_000_000_000u64,
            "sender": "@alice:example.org",
            "type": "m.room.message"
        }))
        .expect("typed in-room verification request");
        assert!(convert_message_like_event(&event).is_none());
    }

    #[test]
    fn hides_all_ruma_verification_control_event_types() {
        for event_type in [
            "m.key.verification.ready",
            "m.key.verification.start",
            "m.key.verification.accept",
            "m.key.verification.key",
            "m.key.verification.mac",
            "m.key.verification.done",
            "m.key.verification.cancel",
        ] {
            let event_type = MessageLikeEventType::from(event_type);
            assert!(
                should_hide_message_like_event(&event_type),
                "{event_type} should remain SDK control traffic"
            );
        }
    }

    #[test]
    fn hides_room_soundboard_state_event_types() {
        for event_type in ["moe.crafty.room_soundboard", "m.room.soundboard"] {
            assert!(
                crate::timeline::should_hide_state_event(event_type),
                "{event_type} should be hidden from the chat timeline"
            );
        }
        assert!(!crate::timeline::should_hide_state_event("m.room.name"));
    }
}
