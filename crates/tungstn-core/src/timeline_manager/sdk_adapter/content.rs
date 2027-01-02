use std::collections::{HashMap, HashSet};

use matrix_sdk::ruma::{
    MilliSecondsSinceUnixEpoch, OwnedUserId,
    events::{AnyMessageLikeEventContent, AnySyncTimelineEvent},
    room_version_rules::RoomVersionRules,
};
use matrix_sdk_base::CallIntentConsensus;
use matrix_sdk_ui::timeline::{
    EmbeddedEvent, EncryptedMessage, EventTimelineItem, MsgLikeKind, ReactionsByKeyBySender,
    TimelineDetails, TimelineItemContent, default_event_filter,
};

use crate::timeline::decryption::{cause_from_sdk, encrypted_content};
use crate::timeline::{
    DecryptionFailureCause, EventContent, ReactionGroup, RtcActiveCallInfo, TimelineReplyDetails,
    TimelineReplyEventData, convert_message_type_pub, should_hide_message_like_event,
    should_hide_room_message, should_hide_state_event,
};

use super::state::{format_membership_change, format_other_state, format_profile_change};

pub(in crate::timeline_manager) type SenderProfileMap = HashMap<String, (String, Option<String>)>;

pub(super) const LOCAL_ECHO_STALE_TIMEOUT_MS: u64 = 5 * 60 * 1_000;
pub(super) const LOCAL_ECHO_STALE_ERROR_MESSAGE: &str = "Message send timed out";

pub(super) struct ConvertedContent {
    pub(super) content: EventContent,
    pub(super) is_redacted: bool,
    pub(super) reply_to_event_id: Option<String>,
    pub(super) is_edited: bool,
    pub(super) mentioned_user_ids: Vec<String>,
    pub(super) room_mention: bool,
}

impl ConvertedContent {
    fn without_metadata(content: EventContent) -> Self {
        Self {
            content,
            is_redacted: false,
            reply_to_event_id: None,
            is_edited: false,
            mentioned_user_ids: Vec::new(),
            room_mention: false,
        }
    }
}

pub(super) fn unable_to_decrypt_content(encrypted_message: &EncryptedMessage) -> EventContent {
    let cause = match encrypted_message {
        EncryptedMessage::MegolmV1AesSha2 { cause, .. } => cause_from_sdk(*cause),
        EncryptedMessage::OlmV1Curve25519AesSha2 { .. } | EncryptedMessage::Unknown => {
            DecryptionFailureCause::UnsupportedEncryption
        }
    };
    encrypted_content(cause)
}

pub(super) fn local_echo_has_timed_out(created_at: Option<MilliSecondsSinceUnixEpoch>) -> bool {
    let Some(created_at) = created_at else {
        return false;
    };
    let created_at_ms: u64 = created_at.0.into();
    let now_ms: u64 = MilliSecondsSinceUnixEpoch::now().0.into();
    now_ms.saturating_sub(created_at_ms) >= LOCAL_ECHO_STALE_TIMEOUT_MS
}

pub(super) fn resolve_sender_profile(
    sender_id: &str,
    sender_profile: &TimelineDetails<matrix_sdk_ui::timeline::Profile>,
    member_map: &SenderProfileMap,
) -> (String, Option<String>) {
    if let TimelineDetails::Ready(profile) = sender_profile {
        let name = profile
            .display_name
            .as_deref()
            .unwrap_or(sender_id)
            .to_string();
        let avatar = profile
            .avatar_url
            .as_ref()
            .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned));
        return (name, avatar);
    }

    member_map
        .get(sender_id)
        .cloned()
        .unwrap_or_else(|| (sender_id.to_string(), None))
}

/// Collect unique sender user IDs on `event` (top-level event, embedded
/// `in_reply_to`, and `thread_summary.latest_event`) whose SDK `sender_profile`
/// is not yet `Ready`.
pub(super) fn collect_non_ready_profile_senders(
    event: &EventTimelineItem,
    out: &mut HashSet<OwnedUserId>,
) {
    if should_hide_sdk_content(event.content()) {
        return;
    }
    if !matches!(event.sender_profile(), TimelineDetails::Ready(_)) {
        out.insert(event.sender().to_owned());
    }
    if let TimelineItemContent::MsgLike(msg_like) = event.content()
        && let Some(reply) = &msg_like.in_reply_to
        && let TimelineDetails::Ready(embedded) = &reply.event
        && !matches!(embedded.sender_profile, TimelineDetails::Ready(_))
    {
        out.insert(embedded.sender.clone());
    }
    if let Some(summary) = event.content().thread_summary()
        && let TimelineDetails::Ready(embedded) = &summary.latest_event
        && !matches!(embedded.sender_profile, TimelineDetails::Ready(_))
    {
        out.insert(embedded.sender.clone());
    }
}

pub(super) fn convert_sdk_content(
    content: &TimelineItemContent,
    own_user_id: &str,
    sender_id: &str,
    sender_name: &str,
) -> ConvertedContent {
    match content {
        TimelineItemContent::MsgLike(msg_like) => {
            let reply_to_event_id = msg_like
                .in_reply_to
                .as_ref()
                .map(|reply| reply.event_id.to_string());

            let (content, is_redacted, is_edited, mentioned_user_ids, room_mention) =
                match &msg_like.kind {
                    MsgLikeKind::Message(message) => {
                        let content = convert_message_type_pub(message.msgtype());
                        let (mentioned_user_ids, room_mention) = message
                            .mentions()
                            .map(|mentions| {
                                (
                                    mentions
                                        .user_ids
                                        .iter()
                                        .map(|user_id| user_id.to_string())
                                        .collect(),
                                    mentions.room,
                                )
                            })
                            .unwrap_or_default();
                        (
                            content,
                            false,
                            message.is_edited(),
                            mentioned_user_ids,
                            room_mention,
                        )
                    }
                    MsgLikeKind::Sticker(sticker) => (
                        crate::timeline::convert_sticker_content(sticker.content()),
                        false,
                        false,
                        Vec::new(),
                        false,
                    ),
                    MsgLikeKind::Redacted => {
                        (EventContent::Redacted, true, false, Vec::new(), false)
                    }
                    MsgLikeKind::UnableToDecrypt(encrypted_message) => (
                        unable_to_decrypt_content(encrypted_message),
                        false,
                        false,
                        Vec::new(),
                        false,
                    ),
                    MsgLikeKind::LiveLocation(_) | MsgLikeKind::Poll(_) | MsgLikeKind::Other(_) => {
                        (
                            EventContent::Unknown {
                                event_type: "m.unknown".to_string(),
                            },
                            false,
                            false,
                            Vec::new(),
                            false,
                        )
                    }
                };

            ConvertedContent {
                content,
                is_redacted,
                reply_to_event_id,
                is_edited,
                mentioned_user_ids,
                room_mention,
            }
        }

        TimelineItemContent::MembershipChange(change) => {
            let description = format_membership_change(change, own_user_id, sender_id, sender_name)
                .unwrap_or_else(|| format!("{} membership changed", change.user_id()));
            ConvertedContent::without_metadata(EventContent::State {
                state_type: "m.room.member".to_string(),
                description,
            })
        }

        TimelineItemContent::ProfileChange(change) => {
            let description = format_profile_change(change, own_user_id)
                .unwrap_or_else(|| format!("{} changed their profile", change.user_id()));
            ConvertedContent::without_metadata(EventContent::State {
                state_type: "m.room.member".to_string(),
                description,
            })
        }

        TimelineItemContent::OtherState(state) => {
            let description =
                format_other_state(state.content(), own_user_id, sender_id, sender_name)
                    .unwrap_or_else(|| format!("{} state event", state.content().event_type()));
            ConvertedContent::without_metadata(EventContent::State {
                state_type: state.content().event_type().to_string(),
                description,
            })
        }

        TimelineItemContent::RtcNotification {
            call_intent,
            declined_by,
            active_call_info,
        } => ConvertedContent::without_metadata(EventContent::RtcNotification {
            call_intent: call_intent
                .as_ref()
                .map(|intent| intent.as_str().to_owned()),
            declined_by_user_ids: declined_by
                .iter()
                .map(|user_id| user_id.to_string())
                .collect(),
            active_call: active_call_info.as_ref().map(|info| {
                let consensus_intent = match &info.call_intent {
                    CallIntentConsensus::Full(intent)
                    | CallIntentConsensus::Partial { intent, .. } => {
                        Some(intent.as_str().to_owned())
                    }
                    CallIntentConsensus::None => None,
                };
                RtcActiveCallInfo {
                    active_member_count: u32::try_from(info.active_members.len())
                        .unwrap_or(u32::MAX),
                    call_intent: consensus_intent,
                    is_joined: info.is_joined,
                    call_started_ts: info.call_started_ts_millis.map(|ts| ts.0.into()),
                }
            }),
            sender_ts: None,
        }),

        _ => ConvertedContent::without_metadata(EventContent::Unknown {
            event_type: "unknown".to_string(),
        }),
    }
}

pub(super) fn convert_reply_details(
    content: &TimelineItemContent,
    own_user_id: &str,
    member_map: &SenderProfileMap,
) -> Option<TimelineReplyDetails> {
    let TimelineItemContent::MsgLike(msg_like) = content else {
        return None;
    };
    let reply = msg_like.in_reply_to.as_ref()?;

    Some(convert_embedded_details(
        &reply.event,
        own_user_id,
        member_map,
    ))
}

pub(super) fn convert_embedded_details(
    details: &TimelineDetails<Box<EmbeddedEvent>>,
    own_user_id: &str,
    member_map: &SenderProfileMap,
) -> TimelineReplyDetails {
    match details {
        TimelineDetails::Unavailable => TimelineReplyDetails::Unavailable,
        TimelineDetails::Pending => TimelineReplyDetails::Pending,
        TimelineDetails::Ready(event) => TimelineReplyDetails::Ready {
            event: Box::new(convert_embedded_reply_event(event, own_user_id, member_map)),
        },
        TimelineDetails::Error(error) => TimelineReplyDetails::Error {
            message: error.to_string(),
        },
    }
}

fn convert_embedded_reply_event(
    event: &EmbeddedEvent,
    own_user_id: &str,
    member_map: &SenderProfileMap,
) -> TimelineReplyEventData {
    let sender_id = event.sender.to_string();
    let (sender_name, sender_avatar_url) =
        resolve_sender_profile(&sender_id, &event.sender_profile, member_map);
    let converted = convert_sdk_content(&event.content, own_user_id, &sender_id, &sender_name);

    TimelineReplyEventData {
        sender_id,
        sender_name,
        sender_avatar_url,
        timestamp: event.timestamp.0.into(),
        content: converted.content,
        is_edited: converted.is_edited,
        is_redacted: converted.is_redacted,
    }
}

pub(in crate::timeline_manager) fn should_hide_sdk_content(content: &TimelineItemContent) -> bool {
    match content {
        TimelineItemContent::OtherState(state) => {
            should_hide_state_event(state.content().event_type().to_string().as_str())
        }
        TimelineItemContent::MsgLike(msg_like) => match &msg_like.kind {
            MsgLikeKind::Message(message) => should_hide_room_message(message.msgtype()),
            MsgLikeKind::Other(other) => should_hide_message_like_event(other.event_type()),
            _ => false,
        },
        _ => false,
    }
}

/// Returns `true` when an SDK timeline event renders as a regular chat item
/// (excluding unconditionally hidden items and developer-only state events).
pub(super) fn is_chat_visible_sdk_content(content: &TimelineItemContent) -> bool {
    if should_hide_sdk_content(content) {
        return false;
    }
    !matches!(
        content,
        TimelineItemContent::MembershipChange(_)
            | TimelineItemContent::ProfileChange(_)
            | TimelineItemContent::OtherState(_)
    )
}

/// SDK `TimelineBuilder::event_filter` preventing unconditionally hidden
/// signaling/verification events (e.g. MatrixRTC `m.call.member` bursts) from
/// polluting the timeline vector, orphan date dividers, or initial `SkipCount`.
pub(in crate::timeline_manager) fn timeline_event_filter(
    event: &AnySyncTimelineEvent,
    rules: &RoomVersionRules,
) -> bool {
    if !default_event_filter(event, rules) {
        return false;
    }
    match event {
        AnySyncTimelineEvent::State(state) => {
            !should_hide_state_event(state.event_type().to_string().as_str())
        }
        AnySyncTimelineEvent::MessageLike(msg) => {
            if should_hide_message_like_event(&msg.event_type()) {
                return false;
            }
            if let Some(AnyMessageLikeEventContent::RoomMessage(content)) = msg.original_content()
                && should_hide_room_message(&content.msgtype)
            {
                return false;
            }
            true
        }
    }
}

pub(super) fn build_reaction_groups(
    reactions: &ReactionsByKeyBySender,
    own_user_id: &str,
) -> Vec<ReactionGroup> {
    let mut groups: Vec<ReactionGroup> = reactions
        .iter()
        .map(|(key, by_sender)| {
            let mut failed = false;
            let senders: Vec<_> = by_sender
                .iter()
                .filter_map(|(id, info)| {
                    if matches!(
                        info.send_state,
                        Some(matrix_sdk_ui::timeline::EventSendState::SendingFailed { .. })
                    ) {
                        failed |= id.as_str() == own_user_id;
                        None
                    } else {
                        Some(id.to_string())
                    }
                })
                .collect();
            ReactionGroup {
                key: key.clone(),
                count: senders.len() as u32,
                includes_self: senders.iter().any(|id| id == own_user_id),
                senders,
                failed,
            }
        })
        .collect();

    // Sort by count descending for stable display order.
    groups.sort_by_key(|group| std::cmp::Reverse(group.count));
    groups
}
