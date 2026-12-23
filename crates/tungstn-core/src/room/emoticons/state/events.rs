use std::collections::{HashMap, HashSet};

use matrix_sdk::ruma::api::client::state::get_state_events;
use serde_json::{Map, Value};

use crate::emoticons::{EmoticonUsage, ImagePack, ImagePackImage, content::usage_from_content};
use crate::error::Result;
use crate::room::{
    LEGACY_ROOM_EMOTES_EVENT_TYPE, ROOM_IMAGE_PACK_EVENT_TYPE, TUNGSTN_EMOJI_META_EVENT_TYPE,
    TUNGSTN_EMOJI_REPAIR_EVENT_TYPE, TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
    state_event::state_content_objects_for_type,
};

use super::super::RoomEmoticons;

#[derive(Debug, Clone)]
pub(crate) struct RoomPackContent {
    pub event_type: String,
    pub state_key: String,
    pub content: Map<String, Value>,
}

#[derive(Debug, Clone)]
pub(super) struct ParsedStateEvent {
    pub(super) event_type: String,
    pub(super) state_key: String,
    pub(super) content: Map<String, Value>,
}

pub(super) async fn can_edit_emoticons(handle: &RoomEmoticons) -> bool {
    let user_id = handle.room.own_user_id();
    let Ok(Some(member)) = handle.room.get_member(user_id).await else {
        return false;
    };

    member.can_send_state(matrix_sdk::ruma::events::StateEventType::from(
        ROOM_IMAGE_PACK_EVENT_TYPE,
    )) || member.can_send_state(matrix_sdk::ruma::events::StateEventType::from(
        LEGACY_ROOM_EMOTES_EVENT_TYPE,
    ))
}

async fn relevant_state_events(
    handle: &RoomEmoticons,
    event_types: &[&str],
) -> Result<Vec<ParsedStateEvent>> {
    let event_types_set = event_types.iter().copied().collect::<HashSet<_>>();

    let server_result = handle
        .room
        .client()
        .send(get_state_events::v3::Request::new(
            handle.room.room_id().to_owned(),
        ))
        .await;

    match server_result {
        Ok(response) => Ok(response
            .room_state
            .into_iter()
            .filter_map(|raw| {
                let event_type = raw.get_field::<String>("type").ok().flatten()?;
                if !event_types_set.contains(event_type.as_str()) {
                    return None;
                }
                let state_key = raw.get_field::<String>("state_key").ok().flatten()?;
                let content = raw
                    .get_field::<Value>("content")
                    .ok()
                    .flatten()?
                    .as_object()?
                    .clone();
                Some(ParsedStateEvent {
                    event_type,
                    state_key,
                    content,
                })
            })
            .collect()),
        Err(error) => {
            tracing::warn!(
                room_id = %handle.room_id(),
                error = %error,
                "Failed to fetch room state from homeserver; falling back to local state store"
            );

            let mut events = Vec::new();
            for event_type in event_types {
                let entries = state_content_objects_for_type(&handle.room, event_type).await?;
                events.extend(
                    entries
                        .into_iter()
                        .map(|(state_key, content)| ParsedStateEvent {
                            event_type: (*event_type).to_string(),
                            state_key,
                            content,
                        }),
                );
            }
            Ok(events)
        }
    }
}

pub(super) async fn read_emoticon_state_events(
    handle: &RoomEmoticons,
) -> Result<Vec<ParsedStateEvent>> {
    relevant_state_events(
        handle,
        &[
            LEGACY_ROOM_EMOTES_EVENT_TYPE,
            ROOM_IMAGE_PACK_EVENT_TYPE,
            TUNGSTN_EMOJI_META_EVENT_TYPE,
            TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
            TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
        ],
    )
    .await
}

fn room_pack_contents_from_state_events(state_events: &[ParsedStateEvent]) -> Vec<RoomPackContent> {
    let mut merged = HashMap::<String, RoomPackContent>::new();

    for event in state_events {
        if !matches!(
            event.event_type.as_str(),
            LEGACY_ROOM_EMOTES_EVENT_TYPE | ROOM_IMAGE_PACK_EVENT_TYPE
        ) {
            continue;
        }

        merged.insert(
            event.state_key.clone(),
            RoomPackContent {
                event_type: event.event_type.clone(),
                state_key: event.state_key.clone(),
                content: event.content.clone(),
            },
        );
    }

    let mut packs = merged.into_values().collect::<Vec<_>>();
    packs.sort_by(|left, right| left.state_key.cmp(&right.state_key));
    packs
}

pub(in crate::room::emoticons) async fn room_image_pack_state_events(
    handle: &RoomEmoticons,
) -> Result<Vec<RoomPackContent>> {
    let state_events = relevant_state_events(
        handle,
        &[LEGACY_ROOM_EMOTES_EVENT_TYPE, ROOM_IMAGE_PACK_EVENT_TYPE],
    )
    .await?;
    Ok(room_pack_contents_from_state_events(&state_events))
}

pub(super) fn image_packs_from_state_events(state_events: &[ParsedStateEvent]) -> Vec<ImagePack> {
    room_pack_contents_from_state_events(state_events)
        .into_iter()
        .filter_map(|event| image_pack_from_state_key(event.state_key, &event.content))
        .collect()
}

fn image_pack_from_state_key(state_key: String, content: &Map<String, Value>) -> Option<ImagePack> {
    if content.is_empty() {
        return None;
    }

    let pack = content.get("pack").and_then(Value::as_object);
    let display_name = pack
        .and_then(|pack| pack.get("display_name"))
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let avatar_url = pack
        .and_then(|pack| pack.get("avatar_url"))
        .and_then(Value::as_str)
        .and_then(crate::media::validated_mxc)
        .map(ToString::to_string);
    let usage = usage_from_content(pack.and_then(|pack| pack.get("usage")), EmoticonUsage::All);

    let images = content
        .get("images")
        .and_then(Value::as_object)
        .map(|images| {
            images
                .iter()
                .filter_map(|(key, value)| {
                    let image = value.as_object()?;
                    let url = crate::media::validated_mxc(image.get("url")?.as_str()?)?.to_owned();
                    Some(ImagePackImage {
                        key: key.clone(),
                        url,
                        display_name: image
                            .get("display_name")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        body: image
                            .get("body")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    Some(ImagePack {
        id: state_key.clone(),
        state_key,
        display_name,
        avatar_url,
        usage,
        images,
    })
}

pub(in crate::room::emoticons) async fn get_room_pack_content(
    handle: &RoomEmoticons,
    state_key: &str,
) -> Result<Option<RoomPackContent>> {
    let mut legacy = None;

    for event in relevant_state_events(
        handle,
        &[ROOM_IMAGE_PACK_EVENT_TYPE, LEGACY_ROOM_EMOTES_EVENT_TYPE],
    )
    .await?
    {
        if event.state_key != state_key {
            continue;
        }

        if event.event_type == ROOM_IMAGE_PACK_EVENT_TYPE {
            return Ok(Some(RoomPackContent {
                event_type: event.event_type,
                state_key: event.state_key,
                content: event.content,
            }));
        }

        if event.event_type == LEGACY_ROOM_EMOTES_EVENT_TYPE {
            legacy = Some(RoomPackContent {
                event_type: event.event_type,
                state_key: event.state_key,
                content: event.content,
            });
        }
    }

    Ok(legacy)
}

pub(in crate::room::emoticons) fn next_pack_state_key(
    events: &[RoomPackContent],
    name: &str,
) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return "Pack".to_string();
    }

    if let Some(event) = events.iter().find(|event| event.content.is_empty()) {
        return event.state_key.clone();
    }

    let mut candidate = trimmed.to_string();
    let mut suffix = 2;
    while events.iter().any(|event| event.state_key == candidate) {
        candidate = format!("{trimmed} {suffix}");
        suffix += 1;
    }
    candidate
}

#[cfg(test)]
mod events_tests;
