use crate::timeline::{
    EventContent, EventStatus, LocalSendState, TimelineEventData, TimelineItemData,
};
use crate::timeline_manager::converted::ConvertedTimelineEvent;

pub(super) fn text_event(
    event_id: &str,
    body: &str,
    timestamp: u64,
    status: EventStatus,
) -> TimelineEventData {
    TimelineEventData {
        timeline_item_id: event_id.to_owned(),
        event_or_transaction_id: event_id.to_owned(),
        remote_event_id: event_id
            .starts_with('$')
            .then(|| event_id.to_owned())
            .filter(|id| !id.starts_with("$local:")),
        transaction_id: event_id.strip_prefix("$local:").map(ToOwned::to_owned),
        is_remote: !event_id.starts_with("$local:"),
        local_send_state: None,
        sender_id: "@alice:example.com".to_owned(),
        sender_name: "Alice".to_owned(),
        sender_avatar_url: None,
        timestamp,
        content: EventContent::Text {
            body: body.to_owned(),
            formatted_body: None,
            format: None,
        },
        status,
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
        remote_transaction_id: None,
        is_replacement: false,
        rtc_raw_type: None,
    }
}

pub(super) fn local_event(
    transaction_id: &str,
    sent_event_id: Option<&str>,
    body: &str,
    timestamp: u64,
    status: EventStatus,
) -> ConvertedTimelineEvent {
    let event_id = sent_event_id
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("$local:{transaction_id}"));
    let local_send_state = match &status {
        EventStatus::Sent => LocalSendState::Sent {
            event_id: sent_event_id.unwrap_or(&event_id).to_owned(),
        },
        EventStatus::Error { message } => LocalSendState::Error {
            message: message.clone(),
            is_recoverable: false,
            failure: None,
        },
        _ => LocalSendState::Sending,
    };
    let mut data = text_event(&event_id, body, timestamp, status);
    data.remote_event_id = sent_event_id.map(ToOwned::to_owned);
    data.transaction_id = Some(transaction_id.to_owned());
    data.is_remote = false;
    data.local_send_state = Some(local_send_state);

    ConvertedTimelineEvent {
        data,
        is_local_echo: true,
        local_transaction_id: Some(transaction_id.to_owned()),
        local_sent_event_id: sent_event_id.map(ToOwned::to_owned),
        remote_transaction_id: None,
    }
}

pub(super) fn remote_event(event_id: &str, body: &str, timestamp: u64) -> ConvertedTimelineEvent {
    ConvertedTimelineEvent {
        data: text_event(event_id, body, timestamp, EventStatus::Synced),
        is_local_echo: false,
        local_transaction_id: None,
        local_sent_event_id: None,
        remote_transaction_id: None,
    }
}

pub(super) fn event_item(event: TimelineEventData) -> TimelineItemData {
    TimelineItemData::Event { event }
}

pub(super) fn row(id: &str) -> TimelineItemData {
    TimelineItemData::TimelineStart {
        timeline_item_id: id.to_owned(),
    }
}

pub(super) fn date_divider(id: &str, timestamp: u64) -> TimelineItemData {
    TimelineItemData::DateDivider {
        timeline_item_id: id.to_owned(),
        timestamp,
    }
}

pub(super) fn read_marker(id: &str) -> TimelineItemData {
    TimelineItemData::ReadMarker {
        timeline_item_id: id.to_owned(),
    }
}
