use std::collections::HashSet;

use matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState;
use matrix_sdk::ruma::api::client::state::get_state_events;
use matrix_sdk::ruma::events::StateEventType;
use serde_json::{Map, Value};

use crate::error::Result;
use crate::room::{
    HALF_SHOT_BRIDGE_EVENT_TYPE, MATRIX_BRIDGE_EVENT_TYPE, RoomBridgeReference, RoomBridgeState,
    RoomBridgeStateEvent,
};

use super::{RoomSettings, string_value};

#[derive(Debug, Clone)]
struct ParsedStateEvent {
    event_type: String,
    state_key: String,
    sender: Option<String>,
    content: Map<String, Value>,
}

fn raw_state_event(event_type: &str, raw: RawAnySyncOrStrippedState) -> Option<ParsedStateEvent> {
    match raw {
        RawAnySyncOrStrippedState::Sync(raw) => {
            let state_key = raw.get_field::<String>("state_key").ok().flatten()?;
            let sender = raw.get_field::<String>("sender").ok().flatten();
            let content = raw
                .get_field::<Value>("content")
                .ok()
                .flatten()?
                .as_object()?
                .clone();
            Some(ParsedStateEvent {
                event_type: event_type.to_owned(),
                state_key,
                sender,
                content,
            })
        }
        RawAnySyncOrStrippedState::Stripped(raw) => {
            let state_key = raw.get_field::<String>("state_key").ok().flatten()?;
            let sender = raw.get_field::<String>("sender").ok().flatten();
            let content = raw
                .get_field::<Value>("content")
                .ok()
                .flatten()?
                .as_object()?
                .clone();
            Some(ParsedStateEvent {
                event_type: event_type.to_owned(),
                state_key,
                sender,
                content,
            })
        }
    }
}

async fn local_state_events_for_type(
    settings: &RoomSettings,
    event_type: &str,
) -> Result<Vec<ParsedStateEvent>> {
    let events = settings
        .room
        .get_state_events(StateEventType::from(event_type))
        .await?;

    Ok(events
        .into_iter()
        .filter_map(|raw| raw_state_event(event_type, raw))
        .collect())
}

async fn room_state_events_for_types(
    settings: &RoomSettings,
    event_types: &[&str],
) -> Result<Vec<ParsedStateEvent>> {
    let event_type_set = event_types.iter().copied().collect::<HashSet<_>>();
    let server_result = settings
        .room
        .client()
        .send(get_state_events::v3::Request::new(
            settings.room.room_id().to_owned(),
        ))
        .await;

    match server_result {
        Ok(response) => Ok(response
            .room_state
            .into_iter()
            .filter_map(|raw| {
                let event_type = raw.get_field::<String>("type").ok().flatten()?;
                if !event_type_set.contains(event_type.as_str()) {
                    return None;
                }
                let state_key = raw.get_field::<String>("state_key").ok().flatten()?;
                let sender = raw.get_field::<String>("sender").ok().flatten();
                let content = raw
                    .get_field::<Value>("content")
                    .ok()
                    .flatten()?
                    .as_object()?
                    .clone();
                Some(ParsedStateEvent {
                    event_type,
                    state_key,
                    sender,
                    content,
                })
            })
            .collect()),
        Err(error) => {
            tracing::warn!(
                room_id = %settings.room_id(),
                error = %error,
                "Failed to fetch room bridge state from homeserver; falling back to local state store"
            );

            let mut events = Vec::new();
            for event_type in event_types {
                events.extend(local_state_events_for_type(settings, event_type).await?);
            }
            Ok(events)
        }
    }
}

fn bridge_reference(value: Option<&Value>) -> Option<RoomBridgeReference> {
    match value? {
        Value::Object(map) => {
            let id = string_value(map.get("id"))?;
            Some(RoomBridgeReference {
                id,
                display_name: string_value(map.get("displayname"))
                    .or_else(|| string_value(map.get("display_name"))),
                avatar_url: string_value(map.get("avatar_url")),
                external_url: string_value(map.get("external_url")),
            })
        }
        Value::String(id) => {
            let id = id.trim();
            if id.is_empty() {
                None
            } else {
                Some(RoomBridgeReference {
                    id: id.to_owned(),
                    display_name: None,
                    avatar_url: None,
                    external_url: None,
                })
            }
        }
        _ => None,
    }
}

fn bridge_state_event_from_content(
    event_type: &str,
    state_key: &str,
    sender: Option<&str>,
    content: &Map<String, Value>,
) -> RoomBridgeStateEvent {
    let bridgebot = string_value(content.get("bridgebot"))
        .or_else(|| sender.map(ToOwned::to_owned))
        .or_else(|| state_key.starts_with('@').then(|| state_key.to_owned()));

    RoomBridgeStateEvent {
        event_type: event_type.to_owned(),
        state_key: state_key.to_owned(),
        sender: sender.map(ToOwned::to_owned),
        bridgebot,
        creator: string_value(content.get("creator")),
        protocol: bridge_reference(content.get("protocol")),
        network: bridge_reference(content.get("network")),
        channel: bridge_reference(content.get("channel")),
    }
}

pub(super) async fn bridge_state(settings: &RoomSettings) -> Result<RoomBridgeState> {
    let mut events = room_state_events_for_types(
        settings,
        &[HALF_SHOT_BRIDGE_EVENT_TYPE, MATRIX_BRIDGE_EVENT_TYPE],
    )
    .await?
    .into_iter()
    .map(|event| {
        bridge_state_event_from_content(
            &event.event_type,
            &event.state_key,
            event.sender.as_deref(),
            &event.content,
        )
    })
    .collect::<Vec<_>>();

    events.sort_by(|left, right| {
        let left_protocol = left
            .protocol
            .as_ref()
            .and_then(|protocol| protocol.display_name.as_ref())
            .unwrap_or_else(|| {
                left.protocol
                    .as_ref()
                    .map(|protocol| &protocol.id)
                    .unwrap_or(&left.event_type)
            });
        let right_protocol = right
            .protocol
            .as_ref()
            .and_then(|protocol| protocol.display_name.as_ref())
            .unwrap_or_else(|| {
                right
                    .protocol
                    .as_ref()
                    .map(|protocol| &protocol.id)
                    .unwrap_or(&right.event_type)
            });
        left_protocol
            .cmp(right_protocol)
            .then_with(|| left.state_key.cmp(&right.state_key))
    });

    Ok(RoomBridgeState { events })
}

#[cfg(test)]
mod bridge_tests;
