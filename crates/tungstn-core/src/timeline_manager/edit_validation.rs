use matrix_sdk::ruma::events::room::message::MessageType;
use matrix_sdk_ui::timeline::{EventTimelineItem, MsgLikeKind, TimelineItemContent};

use crate::error::Result;

pub(super) async fn validate_text_message_edit_target(
    timeline: &matrix_sdk_ui::timeline::Timeline,
    target_event_id: &str,
) -> Result<()> {
    let items = timeline.items().await;
    let target = items
        .iter()
        .filter_map(|item| item.as_event())
        .find(|event| {
            event
                .event_id()
                .is_some_and(|event_id| event_id.as_str() == target_event_id)
        })
        .ok_or_else(|| {
            crate::error::CoreError::msg(format!(
                "Cannot edit message that is not in the open timeline: {target_event_id}"
            ))
        })?;

    validate_editable_text_row(target)
}

pub(super) fn validate_editable_text_row(target: &EventTimelineItem) -> Result<()> {
    if !target.is_remote_event() {
        return Err(crate::error::CoreError::msg(
            "Cannot edit a local echo message",
        ));
    }
    if !target.is_own() {
        return Err(crate::error::CoreError::msg(
            "Cannot edit another user's message",
        ));
    }
    if !target.is_editable() {
        return Err(crate::error::CoreError::msg("Cannot edit this event"));
    }
    if raw_event_is_replacement(target) {
        return Err(crate::error::CoreError::msg(
            "Cannot edit an edit replacement event",
        ));
    }
    if !matches!(
        target.content(),
        TimelineItemContent::MsgLike(msg_like)
            if matches!(
                &msg_like.kind,
                MsgLikeKind::Message(message)
                    if matches!(message.msgtype(), MessageType::Text(_))
            )
    ) {
        return Err(crate::error::CoreError::msg(
            "Only text messages can be edited",
        ));
    }

    Ok(())
}

fn raw_event_is_replacement(event: &EventTimelineItem) -> bool {
    let Some(raw) = event.original_json() else {
        return false;
    };

    raw.deserialize().ok().is_some_and(|event| {
        matches!(
            event,
            matrix_sdk::ruma::events::AnySyncTimelineEvent::MessageLike(
                matrix_sdk::ruma::events::AnySyncMessageLikeEvent::RoomMessage(message),
            ) if message.as_original().is_some_and(|original| {
                matches!(
                    original.content.relates_to,
                    Some(matrix_sdk::ruma::events::room::message::Relation::Replacement(_))
                )
            })
        )
    })
}
