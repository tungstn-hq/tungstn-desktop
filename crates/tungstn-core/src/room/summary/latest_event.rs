use matrix_sdk::ruma::events::room::message::MessageType;
use matrix_sdk_ui::timeline::{
    LatestEventValue, Message, MsgLikeKind, RoomExt as _, TimelineItemContent,
};

use crate::room::RoomHandle;

pub(super) async fn fields(handle: &RoomHandle) -> (Option<u64>, Option<String>) {
    match handle.inner.latest_event().await {
        LatestEventValue::Remote {
            timestamp, content, ..
        }
        | LatestEventValue::Local {
            timestamp, content, ..
        } => (
            Some(u64::from(timestamp.get())),
            latest_event_preview(&content),
        ),
        LatestEventValue::RemoteInvite { .. } | LatestEventValue::None => (None, None),
    }
}

fn non_empty_preview(body: &str) -> Option<String> {
    let body = body.trim();
    (!body.is_empty()).then(|| body.to_owned())
}

fn message_preview(message: &Message) -> Option<String> {
    match message.msgtype() {
        MessageType::Text(_)
        | MessageType::Notice(_)
        | MessageType::Emote(_)
        | MessageType::Image(_)
        | MessageType::Video(_)
        | MessageType::File(_)
        | MessageType::Audio(_)
        | MessageType::Location(_) => non_empty_preview(message.body()),
        _ => None,
    }
}

fn latest_event_preview(content: &TimelineItemContent) -> Option<String> {
    match content {
        TimelineItemContent::MsgLike(message_like) => match &message_like.kind {
            MsgLikeKind::Message(message) => message_preview(message),
            MsgLikeKind::Sticker(sticker) => non_empty_preview(&sticker.content().body),
            MsgLikeKind::Poll(poll) => poll
                .fallback_text()
                .and_then(|text| non_empty_preview(&text))
                .or_else(|| {
                    let question = poll.results().question;
                    non_empty_preview(&question)
                }),
            MsgLikeKind::Redacted
            | MsgLikeKind::UnableToDecrypt(_)
            | MsgLikeKind::Other(_)
            | MsgLikeKind::LiveLocation(_) => None,
        },
        TimelineItemContent::MembershipChange(_)
        | TimelineItemContent::ProfileChange(_)
        | TimelineItemContent::OtherState(_)
        | TimelineItemContent::FailedToParseMessageLike { .. }
        | TimelineItemContent::FailedToParseState { .. }
        | TimelineItemContent::CallInvite
        | TimelineItemContent::RtcNotification { .. } => None,
    }
}
