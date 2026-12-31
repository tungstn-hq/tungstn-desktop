use matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState;
use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::ruma::{events::StateEventType, serde::Raw};
use serde_json::{Map, Value};

use crate::error::Result;

#[derive(Debug, Clone)]
pub(crate) struct LocalStateEventObject {
    pub(crate) state_key: String,
    pub(crate) content: Map<String, Value>,
    pub(crate) origin_server_ts: Option<i64>,
}

fn extract_state_content_and_ts<T>(raw: &Raw<T>) -> Option<(Map<String, Value>, Option<i64>)> {
    let content = raw
        .get_field::<Map<String, Value>>("content")
        .ok()
        .flatten()?;
    let origin_server_ts = raw.get_field::<i64>("origin_server_ts").ok().flatten();
    Some((content, origin_server_ts))
}

fn extract_state_event_object<T>(raw: &Raw<T>) -> Option<LocalStateEventObject> {
    let state_key = raw.get_field::<String>("state_key").ok().flatten()?;
    let (content, origin_server_ts) = extract_state_content_and_ts(raw)?;
    Some(LocalStateEventObject {
        state_key,
        content,
        origin_server_ts,
    })
}

pub(crate) fn raw_state_content(raw: RawAnySyncOrStrippedState) -> Option<Value> {
    match raw {
        RawAnySyncOrStrippedState::Sync(raw) => raw.get_field::<Value>("content").ok().flatten(),
        RawAnySyncOrStrippedState::Stripped(raw) => {
            raw.get_field::<Value>("content").ok().flatten()
        }
    }
}

pub(crate) fn raw_state_content_and_ts(
    raw: RawAnySyncOrStrippedState,
) -> Option<(Map<String, Value>, Option<i64>)> {
    match raw {
        RawAnySyncOrStrippedState::Sync(raw) => extract_state_content_and_ts(&raw),
        RawAnySyncOrStrippedState::Stripped(raw) => extract_state_content_and_ts(&raw),
    }
}

fn raw_state_event_object(raw: RawAnySyncOrStrippedState) -> Option<LocalStateEventObject> {
    match raw {
        RawAnySyncOrStrippedState::Sync(raw) => extract_state_event_object(&raw),
        RawAnySyncOrStrippedState::Stripped(raw) => extract_state_event_object(&raw),
    }
}

fn raw_state_content_object_with_key(
    raw: RawAnySyncOrStrippedState,
) -> Option<(String, Map<String, Value>)> {
    let event = raw_state_event_object(raw)?;
    Some((event.state_key, event.content))
}

pub(crate) async fn state_event_objects_for_type(
    room: &MatrixRoom,
    event_type: &str,
) -> Result<Vec<LocalStateEventObject>> {
    let events = room
        .get_state_events(StateEventType::from(event_type))
        .await?;

    Ok(events
        .into_iter()
        .filter_map(raw_state_event_object)
        .collect())
}

pub(crate) async fn state_content_objects_for_type(
    room: &MatrixRoom,
    event_type: &str,
) -> Result<Vec<(String, Map<String, Value>)>> {
    let events = room
        .get_state_events(StateEventType::from(event_type))
        .await?;

    Ok(events
        .into_iter()
        .filter_map(raw_state_content_object_with_key)
        .collect())
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        deserialized_responses::RawAnySyncOrStrippedState,
        ruma::{
            events::{AnyStrippedStateEvent, AnySyncStateEvent},
            serde::Raw,
        },
    };
    use serde_json::{Value, json};

    use super::{
        raw_state_content, raw_state_content_and_ts, raw_state_content_object_with_key,
        raw_state_event_object,
    };

    fn sync(value: Value) -> RawAnySyncOrStrippedState {
        let raw: Raw<AnySyncStateEvent> =
            serde_json::from_value(value).expect("valid raw sync state event");
        RawAnySyncOrStrippedState::Sync(raw)
    }

    fn stripped(value: Value) -> RawAnySyncOrStrippedState {
        let raw: Raw<AnyStrippedStateEvent> =
            serde_json::from_value(value).expect("valid raw stripped state event");
        RawAnySyncOrStrippedState::Stripped(raw)
    }

    fn assert_raw_state_content_cases(extract: fn(RawAnySyncOrStrippedState) -> Option<Value>) {
        assert_eq!(
            extract(sync(json!({"content": {"kind": "sync"}}))),
            Some(json!({"kind": "sync"}))
        );
        assert_eq!(
            extract(stripped(json!({"content": ["stripped"]}))),
            Some(json!(["stripped"]))
        );
        assert_eq!(extract(sync(json!({"state_key": ""}))), None);
        assert_eq!(
            extract(stripped(json!({"content": null}))),
            Some(Value::Null)
        );
    }

    #[test]
    fn extracts_content_from_full_and_stripped_state() {
        assert_raw_state_content_cases(raw_state_content);
    }

    #[test]
    fn extracts_object_content_and_state_key_from_full_and_stripped_state() {
        let sync_event = raw_state_content_object_with_key(sync(json!({
            "state_key": "sync",
            "content": {"kind": "sync"}
        })))
        .expect("sync object state");
        let stripped_event = raw_state_content_object_with_key(stripped(json!({
            "state_key": "stripped",
            "content": {"kind": "stripped"}
        })))
        .expect("stripped object state");

        assert_eq!(sync_event.0, "sync");
        assert_eq!(sync_event.1["kind"], "sync");
        assert_eq!(stripped_event.0, "stripped");
        assert_eq!(stripped_event.1["kind"], "stripped");
        assert!(
            raw_state_content_object_with_key(sync(json!({"content": {}}))).is_none(),
            "missing state keys are filtered"
        );
        assert!(
            raw_state_content_object_with_key(stripped(json!({
                "state_key": "not-an-object",
                "content": []
            })))
            .is_none(),
            "non-object content is filtered"
        );
    }

    #[test]
    fn extracts_origin_server_ts_when_present_on_sync_or_stripped_state() {
        let sync_event = raw_state_event_object(sync(json!({
            "state_key": "cats",
            "origin_server_ts": 1_700_000_000_123_i64,
            "content": {"pack": {}}
        })))
        .expect("sync event with timestamp");
        assert_eq!(sync_event.state_key, "cats");
        assert_eq!(sync_event.origin_server_ts, Some(1_700_000_000_123));

        let stripped_event = raw_state_event_object(stripped(json!({
            "state_key": "cats",
            "content": {"pack": {}}
        })))
        .expect("stripped event without timestamp");
        assert_eq!(stripped_event.origin_server_ts, None);

        let (content, ts) = raw_state_content_and_ts(sync(json!({
            "origin_server_ts": 42,
            "content": {"pack": {}}
        })))
        .expect("content and timestamp");
        assert!(content.contains_key("pack"));
        assert_eq!(ts, Some(42));
    }
}
