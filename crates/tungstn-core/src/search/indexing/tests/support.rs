use matrix_sdk::ruma::events::room::message::OriginalSyncRoomMessageEvent;
use serde_json::{Value, json};

use crate::timeline::{EventContent, EventStatus, TimelineEventData};

pub(super) const CLIENT_ID: &str = "indexing-client";
pub(super) const ROOM_ID: &str = "!indexing:example.org";
pub(super) const SENDER_ID: &str = "@alice:example.org";
pub(super) const TIMESTAMP: u64 = 1_700_000_000_123;

pub(super) fn timeline_event(
    remote_event_id: Option<&str>,
    sender_id: &str,
    sender_name: &str,
    sender_avatar_url: Option<&str>,
    content: EventContent,
) -> TimelineEventData {
    TimelineEventData {
        timeline_item_id: "timeline-item".to_owned(),
        event_or_transaction_id: "event-or-transaction".to_owned(),
        remote_event_id: remote_event_id.map(str::to_owned),
        transaction_id: Some("transaction-id".to_owned()),
        is_remote: remote_event_id.is_some(),
        local_send_state: None,
        sender_id: sender_id.to_owned(),
        sender_name: sender_name.to_owned(),
        sender_avatar_url: sender_avatar_url.map(str::to_owned),
        timestamp: TIMESTAMP,
        content,
        status: EventStatus::Synced,
        is_edited: true,
        reactions: Vec::new(),
        reply_to_event_id: Some("$reply:example.org".to_owned()),
        thread_root_event_id: None,
        thread_reply_count: None,
        latest_thread_reply: None,
        reply_details: None,
        is_redacted: false,
        mentioned_user_ids: vec!["@mentioned:example.org".to_owned()],
        room_mention: true,
        remote_transaction_id: None,
        is_replacement: false,
        rtc_raw_type: None,
    }
}

pub(super) fn text_content(body: &str) -> EventContent {
    EventContent::Text {
        body: body.to_owned(),
        formatted_body: Some("<b>formatted</b>".to_owned()),
        format: Some("org.matrix.custom.html".to_owned()),
    }
}

pub(super) fn sync_message_event(
    event_id: &str,
    sender_id: &str,
    timestamp: u64,
    content: Value,
) -> OriginalSyncRoomMessageEvent {
    serde_json::from_value(json!({
        "content": content,
        "event_id": event_id,
        "origin_server_ts": timestamp,
        "sender": sender_id,
        "type": "m.room.message",
        "unsigned": {}
    }))
    .expect("valid original sync room message event")
}

pub(super) fn temp_db_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-indexing-characterization-{}.sqlite3",
        uuid::Uuid::new_v4()
    ))
}
