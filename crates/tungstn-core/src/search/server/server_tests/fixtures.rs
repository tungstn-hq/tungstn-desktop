use matrix_sdk::ruma::{
    events::room::message::Relation,
    events::{AnyMessageLikeEvent, AnyTimelineEvent},
    serde::Raw,
};
use serde_json::{Value, json};

use super::ROOM_ID;

pub(super) fn search_request_body(query: &str, rooms: &[String], limit: usize) -> Value {
    json!({
        "search_categories": {
            "room_events": {
                "event_context": {
                    "after_limit": 1,
                    "before_limit": 1,
                    "include_profile": true
                },
                "filter": {
                    "limit": limit,
                    "rooms": rooms,
                    "types": ["m.room.message"]
                },
                "keys": ["content.body"],
                "order_by": "recent",
                "search_term": query
            }
        }
    })
}

pub(super) fn room_message_event(
    event_id: &str,
    room_id: &str,
    sender: &str,
    timestamp: u64,
    msgtype: &str,
    body: &str,
) -> Value {
    json!({
        "content": {
            "body": body,
            "msgtype": msgtype
        },
        "event_id": event_id,
        "origin_server_ts": timestamp,
        "room_id": room_id,
        "sender": sender,
        "type": "m.room.message"
    })
}

pub(super) fn replacement_event(event_id: &str, sender: &str, timestamp: u64, body: &str) -> Value {
    let mut event = room_message_event(
        event_id,
        ROOM_ID,
        sender,
        timestamp,
        "m.text",
        &format!("* {body}"),
    );
    event["content"] = json!({
        "body": format!("* {body}"),
        "m.new_content": {
            "body": body,
            "msgtype": "m.text"
        },
        "m.relates_to": {
            "event_id": "$original:example.org",
            "rel_type": "m.replace"
        },
        "msgtype": "m.text"
    });
    event
}

pub(super) fn assert_is_replacement_event(raw_event: &Value) {
    let raw: Raw<AnyTimelineEvent> =
        serde_json::from_value(raw_event.clone()).expect("replacement fixture should be raw JSON");
    let event = raw
        .deserialize()
        .expect("replacement fixture should deserialize");
    let AnyTimelineEvent::MessageLike(AnyMessageLikeEvent::RoomMessage(message)) = event else {
        panic!("replacement fixture should be a room message");
    };
    let original = message
        .as_original()
        .expect("replacement fixture should be original");
    assert!(matches!(
        original.content.relates_to,
        Some(Relation::Replacement(_))
    ));
}

pub(super) fn search_response(count: u64, next_batch: Option<&str>, results: Vec<Value>) -> Value {
    json!({
        "search_categories": {
            "room_events": {
                "count": count,
                "next_batch": next_batch,
                "results": results
            }
        }
    })
}
