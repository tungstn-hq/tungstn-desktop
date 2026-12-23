use std::collections::HashMap;

use matrix_sdk::{
    deserialized_responses::TimelineEvent,
    ruma::{events::AnySyncTimelineEvent, serde::Raw},
};
use serde_json::{Value, json};

use super::{ReplacementCandidate, apply_edits, project_history_page};
use crate::timeline::{EventContent, EventStatus, TimelineEventData, convert_timeline_event};

const ORIGINAL_EVENT_ID: &str = "$original:example.org";
const ORIGINAL_SENDER_ID: &str = "@alice:example.org";

fn text_event(event_id: &str, sender_id: &str, body: &str) -> TimelineEventData {
    TimelineEventData {
        timeline_item_id: event_id.to_owned(),
        event_or_transaction_id: event_id.to_owned(),
        remote_event_id: Some(event_id.to_owned()),
        transaction_id: None,
        is_remote: true,
        local_send_state: None,
        sender_id: sender_id.to_owned(),
        sender_name: sender_id.to_owned(),
        sender_avatar_url: None,
        timestamp: 0,
        content: EventContent::Text {
            body: body.to_owned(),
            formatted_body: None,
            format: None,
        },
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
        raw_json: None,
    }
}

fn edit_candidate(
    event_id: &str,
    target_event_id: &str,
    sender_id: &str,
    timestamp: u64,
    body: &str,
) -> ReplacementCandidate {
    ReplacementCandidate {
        event_id: event_id.to_owned(),
        target_event_id: target_event_id.to_owned(),
        sender_id: sender_id.to_owned(),
        timestamp,
        content: EventContent::Text {
            body: body.to_owned(),
            formatted_body: None,
            format: None,
        },
        mentioned_user_ids: Vec::new(),
        room_mention: false,
    }
}

fn original_message(unsigned: Value) -> Value {
    json!({
        "type": "m.room.message",
        "event_id": ORIGINAL_EVENT_ID,
        "sender": ORIGINAL_SENDER_ID,
        "origin_server_ts": 1_000,
        "content": {
            "msgtype": "m.text",
            "body": "before",
            "m.mentions": { "user_ids": ["@old:example.org"] },
            "m.relates_to": {
                "m.in_reply_to": { "event_id": "$reply:example.org" }
            }
        },
        "unsigned": unsigned
    })
}

fn replacement_message() -> Value {
    json!({
        "type": "m.room.message",
        "event_id": "$edit:example.org",
        "sender": ORIGINAL_SENDER_ID,
        "origin_server_ts": 2_000,
        "content": {
            "msgtype": "m.text",
            "body": "* after",
            "m.new_content": {
                "msgtype": "m.text",
                "body": "after",
                "format": "org.matrix.custom.html",
                "formatted_body": "<strong>after</strong>",
                "m.mentions": {
                    "user_ids": ["@bob:example.org"],
                    "room": true
                }
            },
            "m.relates_to": {
                "rel_type": "m.replace",
                "event_id": ORIGINAL_EVENT_ID
            },
            "m.mentions": { "user_ids": [] }
        }
    })
}

fn raw_timeline_event(value: Value) -> TimelineEvent {
    let raw: Raw<AnySyncTimelineEvent> =
        serde_json::from_value(value).expect("raw sync timeline event deserializes");
    TimelineEvent::from_plaintext(raw)
}

fn assert_raw_edit_projection(chunk: Vec<TimelineEvent>) {
    let original = chunk
        .iter()
        .find_map(convert_timeline_event)
        .expect("the original event projects before the edit overlay");
    let events = project_history_page(&chunk);
    assert_eq!(
        events.len(),
        1,
        "the original projects once and standalone edits stay hidden"
    );
    assert_eq!(original.remote_event_id.as_deref(), Some(ORIGINAL_EVENT_ID));
    assert_eq!(original.sender_id, ORIGINAL_SENDER_ID);
    assert_eq!(original.timestamp, 1_000);
    assert_eq!(
        original.reply_to_event_id.as_deref(),
        Some("$reply:example.org")
    );
    assert!(original.raw_json.is_some());

    let mut expected = original;
    expected.content = EventContent::Text {
        body: "after".to_owned(),
        formatted_body: Some("<strong>after</strong>".to_owned()),
        format: Some("org.matrix.custom.html".to_owned()),
    };
    expected.is_edited = true;
    expected.mentioned_user_ids = vec!["@bob:example.org".to_owned()];
    expected.room_mention = true;
    assert_eq!(events, vec![expected]);
}

#[test]
fn raw_standalone_replacement_projects_edited_history_message() {
    let original = raw_timeline_event(original_message(json!({})));
    let replacement = raw_timeline_event(replacement_message());

    assert_raw_edit_projection(vec![replacement, original]);
}

#[test]
fn raw_bundled_replacement_projects_edited_history_message() {
    let original = raw_timeline_event(original_message(json!({
        "m.relations": { "m.replace": replacement_message() }
    })));

    assert_raw_edit_projection(vec![original]);
}

#[test]
fn apply_edits_replaces_matching_event_content() {
    let mut events = vec![
        text_event("$event1", "@alice:example.com", "before"),
        text_event("$event2", "@bob:example.com", "unchanged"),
    ];
    let mut edits_map = HashMap::from([(
        "$event1".to_owned(),
        vec![ReplacementCandidate {
            event_id: "$edit1".to_owned(),
            target_event_id: "$event1".to_owned(),
            sender_id: "@alice:example.com".to_owned(),
            timestamp: 10,
            content: EventContent::Notice {
                body: "after".to_owned(),
                formatted_body: None,
            },
            mentioned_user_ids: vec!["@bob:example.com".to_owned()],
            room_mention: true,
        }],
    )]);

    apply_edits(&mut events, &mut edits_map);

    assert!(events[0].is_edited);
    match &events[0].content {
        EventContent::Notice { body, .. } => assert_eq!(body, "after"),
        other => panic!("expected notice content, got {other:?}"),
    }
    assert_eq!(events[0].mentioned_user_ids, vec!["@bob:example.com"]);
    assert!(events[0].room_mention);
    assert!(!events[1].is_edited);
    assert!(edits_map.is_empty());
}

#[test]
fn apply_edits_ignores_replacement_from_different_sender() {
    let mut events = vec![text_event("$event1", "@alice:example.com", "before")];
    let mut edits_map = HashMap::from([(
        "$event1".to_owned(),
        vec![edit_candidate(
            "$edit1",
            "$event1",
            "@mallory:example.com",
            10,
            "after",
        )],
    )]);

    apply_edits(&mut events, &mut edits_map);

    assert!(!events[0].is_edited);
    match &events[0].content {
        EventContent::Text { body, .. } => assert_eq!(body, "before"),
        other => panic!("expected text content, got {other:?}"),
    }
}

#[test]
fn apply_edits_ignores_replacement_targeting_redacted_event() {
    let mut event = text_event("$event1", "@alice:example.com", "before");
    event.is_redacted = true;
    event.content = EventContent::Redacted;
    let mut events = vec![event];
    let mut edits_map = HashMap::from([(
        "$event1".to_owned(),
        vec![edit_candidate(
            "$edit1",
            "$event1",
            "@alice:example.com",
            10,
            "after",
        )],
    )]);

    apply_edits(&mut events, &mut edits_map);

    assert!(!events[0].is_edited);
    assert!(matches!(events[0].content, EventContent::Redacted));
}

#[test]
fn apply_edits_ignores_replacement_targeting_another_replacement() {
    let mut event = text_event("$event1", "@alice:example.com", "before");
    event.raw_json = Some(json!({
        "type": "m.room.message",
        "content": {
            "m.relates_to": {
                "rel_type": "m.replace",
                "event_id": "$original"
            }
        }
    }));
    let mut events = vec![event];
    let mut edits_map = HashMap::from([(
        "$event1".to_owned(),
        vec![edit_candidate(
            "$edit1",
            "$event1",
            "@alice:example.com",
            10,
            "after",
        )],
    )]);

    apply_edits(&mut events, &mut edits_map);

    assert!(!events[0].is_edited);
    match &events[0].content {
        EventContent::Text { body, .. } => assert_eq!(body, "before"),
        other => panic!("expected text content, got {other:?}"),
    }
}

#[test]
fn apply_edits_uses_newest_replacement_by_matrix_ordering() {
    let mut events = vec![text_event("$event1", "@alice:example.com", "before")];
    let mut edits_map = HashMap::from([(
        "$event1".to_owned(),
        vec![
            edit_candidate("$edit2", "$event1", "@alice:example.com", 20, "newer"),
            edit_candidate("$edit3", "$event1", "@alice:example.com", 20, "tie winner"),
            edit_candidate("$edit4", "$event1", "@alice:example.com", 10, "older"),
        ],
    )]);

    apply_edits(&mut events, &mut edits_map);

    assert!(events[0].is_edited);
    match &events[0].content {
        EventContent::Text { body, .. } => assert_eq!(body, "tie winner"),
        other => panic!("expected text content, got {other:?}"),
    }
}

#[test]
fn apply_edits_preserves_original_reply_relationship() {
    let mut event = text_event("$event1", "@alice:example.com", "before");
    event.reply_to_event_id = Some("$reply".to_owned());
    let mut events = vec![event];
    let mut edits_map = HashMap::from([(
        "$event1".to_owned(),
        vec![edit_candidate(
            "$edit1",
            "$event1",
            "@alice:example.com",
            10,
            "after",
        )],
    )]);

    apply_edits(&mut events, &mut edits_map);

    assert!(events[0].is_edited);
    assert_eq!(events[0].reply_to_event_id.as_deref(), Some("$reply"));
}
