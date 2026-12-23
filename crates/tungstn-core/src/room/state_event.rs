use matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState;
use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::ruma::events::StateEventType;
use serde_json::{Map, Value};

use crate::error::Result;

pub(crate) fn raw_state_content(raw: RawAnySyncOrStrippedState) -> Option<Value> {
    match raw {
        RawAnySyncOrStrippedState::Sync(raw) => raw.get_field::<Value>("content").ok().flatten(),
        RawAnySyncOrStrippedState::Stripped(raw) => {
            raw.get_field::<Value>("content").ok().flatten()
        }
    }
}

fn raw_state_content_object_with_key(
    raw: RawAnySyncOrStrippedState,
) -> Option<(String, Map<String, Value>)> {
    match raw {
        RawAnySyncOrStrippedState::Sync(raw) => {
            let state_key = raw.get_field::<String>("state_key").ok().flatten()?;
            let content = raw
                .get_field::<Value>("content")
                .ok()
                .flatten()?
                .as_object()?
                .clone();
            Some((state_key, content))
        }
        RawAnySyncOrStrippedState::Stripped(raw) => {
            let state_key = raw.get_field::<String>("state_key").ok().flatten()?;
            let content = raw
                .get_field::<Value>("content")
                .ok()
                .flatten()?
                .as_object()?
                .clone();
            Some((state_key, content))
        }
    }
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

    use super::{raw_state_content, raw_state_content_object_with_key};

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
}
