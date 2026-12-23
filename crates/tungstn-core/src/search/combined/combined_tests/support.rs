use serde_json::{Value, json};

use crate::search::{SearchIndexEvent, SearchResponse};

pub(super) const SEARCH_PATH: &str = "/_matrix/client/v3/search";
pub(super) const LOCAL_ROOM_ID: &str = "!encrypted:example.org";
pub(super) const SERVER_ROOM_ID: &str = "!public:example.org";

pub(super) fn indexed_event(event_id: &str, timestamp: u64) -> SearchIndexEvent {
    SearchIndexEvent {
        client_id: "client".to_owned(),
        room_id: LOCAL_ROOM_ID.to_owned(),
        event_id: event_id.to_owned(),
        sender_id: "@alice:example.org".to_owned(),
        origin_server_ts: timestamp,
        event_type: "m.room.message".to_owned(),
        msgtype: Some("m.text".to_owned()),
        body: "needle".to_owned(),
        sender_display_name: Some("Alice".to_owned()),
        sender_avatar_url: None,
    }
}

fn server_event(event_id: &str, timestamp: u64) -> Value {
    json!({
        "content": {
            "body": "needle",
            "msgtype": "m.text"
        },
        "event_id": event_id,
        "origin_server_ts": timestamp,
        "room_id": SERVER_ROOM_ID,
        "sender": "@server:example.org",
        "type": "m.room.message"
    })
}

pub(super) fn server_result(event_id: &str, timestamp: u64) -> Value {
    json!({
        "rank": 0.5,
        "result": server_event(event_id, timestamp)
    })
}

pub(super) fn server_response(count: u64, next_batch: Option<&str>, results: Vec<Value>) -> Value {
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

pub(super) fn result_ids(response: &SearchResponse) -> Vec<&str> {
    response
        .results
        .iter()
        .map(|result| result.event_id.as_str())
        .collect()
}

pub(super) fn temp_db_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-combined-search-{}.sqlite3",
        uuid::Uuid::new_v4()
    ))
}
