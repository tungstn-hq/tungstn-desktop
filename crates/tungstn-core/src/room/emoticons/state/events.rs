use std::collections::{HashMap, HashSet};

use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::ruma::api::client::state::get_state_events;
use matrix_sdk::ruma::events::StateEventType;
use serde_json::{Map, Value};

use crate::emoticons::{
    EmoticonUsage, ImagePack, ImagePackImage,
    content::{
        image_pack_order_key, parse_image_pack_order, sort_image_pack_images, usage_from_content,
    },
};
use crate::error::Result;
use crate::room::{
    LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE, LEGACY_ROOM_EMOTES_EVENT_TYPE,
    ROOM_IMAGE_PACK_EVENT_TYPE, ROOM_IMAGE_PACK_EVENT_TYPES, TUNGSTN_EMOJI_META_EVENT_TYPE,
    TUNGSTN_EMOJI_REPAIR_EVENT_TYPE, TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
    room_image_pack_event_precedence, state_event::state_event_objects_for_type,
};

use super::super::RoomEmoticons;

/// Maximum allowable clock skew into the future for a higher-ranked tombstone's
/// `origin_server_ts`. Tombstones timestamped further in the future are treated
/// as untrusted so a federated homeserver with a spoofed clock cannot permanently
/// shadow lower-ranked live packs.
pub(super) const MAX_FUTURE_TOMBSTONE_SKEW_MS: i64 = 5 * 60 * 1000;

fn current_timestamp_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone)]
pub(crate) struct RoomPackContent {
    pub event_type: String,
    pub state_key: String,
    pub content: Map<String, Value>,
    pub origin_server_ts: Option<i64>,
}

impl RoomPackContent {
    fn from_parsed(event: &ParsedStateEvent) -> Self {
        Self {
            event_type: event.event_type.clone(),
            state_key: event.state_key.clone(),
            content: event.content.clone(),
            origin_server_ts: event.origin_server_ts,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedStateEvent {
    pub(crate) event_type: String,
    pub(crate) state_key: String,
    pub(crate) content: Map<String, Value>,
    pub(crate) origin_server_ts: Option<i64>,
}

#[derive(Clone, Copy)]
struct RankSlot {
    is_empty: bool,
    origin_server_ts: Option<i64>,
}

pub(super) async fn can_edit_emoticons(handle: &RoomEmoticons) -> bool {
    if handle.room.state() != matrix_sdk::RoomState::Joined {
        return false;
    }
    let user_id = handle.room.own_user_id();
    let power_levels = handle.room.power_levels_or_default().await;

    ROOM_IMAGE_PACK_EVENT_TYPES.iter().any(|event_type| {
        power_levels.user_can_send_state(user_id, StateEventType::from(*event_type))
    })
}

pub(in crate::room::emoticons) async fn preferred_create_pack_event_type(
    handle: &RoomEmoticons,
) -> &'static str {
    let user_id = handle.room.own_user_id();
    let power_levels = handle.room.power_levels_or_default().await;

    ROOM_IMAGE_PACK_EVENT_TYPES
        .iter()
        .copied()
        .find(|event_type| {
            power_levels.user_can_send_state(user_id, StateEventType::from(*event_type))
        })
        .unwrap_or(ROOM_IMAGE_PACK_EVENT_TYPE)
}

async fn fetch_server_state_events(
    room: &MatrixRoom,
    event_types: &[&str],
) -> Result<Vec<ParsedStateEvent>> {
    let event_types_set = event_types.iter().copied().collect::<HashSet<_>>();
    let response = room
        .client()
        .send(get_state_events::v3::Request::new(
            room.room_id().to_owned(),
        ))
        .await?;

    Ok(response
        .room_state
        .into_iter()
        .filter_map(|raw| {
            let event_type = raw.get_field::<String>("type").ok().flatten()?;
            if !event_types_set.contains(event_type.as_str()) {
                return None;
            }
            let state_key = raw.get_field::<String>("state_key").ok().flatten()?;
            let content = raw
                .get_field::<Map<String, Value>>("content")
                .ok()
                .flatten()?;
            let origin_server_ts = raw.get_field::<i64>("origin_server_ts").ok().flatten();
            Some(ParsedStateEvent {
                event_type,
                state_key,
                content,
                origin_server_ts,
            })
        })
        .collect())
}

async fn local_state_events(
    handle: &RoomEmoticons,
    event_types: &[&str],
) -> Result<Vec<ParsedStateEvent>> {
    let mut events = Vec::new();
    for event_type in event_types {
        let entries = state_event_objects_for_type(&handle.room, event_type).await?;
        events.extend(entries.into_iter().map(|entry| ParsedStateEvent {
            event_type: (*event_type).to_string(),
            state_key: entry.state_key,
            content: entry.content,
            origin_server_ts: entry.origin_server_ts,
        }));
    }
    Ok(events)
}

async fn relevant_state_events(
    handle: &RoomEmoticons,
    event_types: &[&str],
) -> Result<Vec<ParsedStateEvent>> {
    match fetch_server_state_events(&handle.room, event_types).await {
        Ok(events) => Ok(events),
        Err(error) => {
            tracing::warn!(
                room_id = %handle.room_id(),
                error = %error,
                "Failed to fetch room state from homeserver; falling back to local state store"
            );

            local_state_events(handle, event_types).await
        }
    }
}

const EMOTICON_STATE_EVENT_TYPES: [&str; 6] = [
    ROOM_IMAGE_PACK_EVENT_TYPE,
    LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
    LEGACY_ROOM_EMOTES_EVENT_TYPE,
    TUNGSTN_EMOJI_META_EVENT_TYPE,
    TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
    TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
];

pub(super) async fn read_emoticon_state_events(
    handle: &RoomEmoticons,
) -> Result<Vec<ParsedStateEvent>> {
    relevant_state_events(handle, &EMOTICON_STATE_EVENT_TYPES).await
}

pub(super) async fn read_local_emoticon_state_events(
    handle: &RoomEmoticons,
) -> Result<Vec<ParsedStateEvent>> {
    local_state_events(handle, &EMOTICON_STATE_EVENT_TYPES).await
}

fn collapse_candidates_by_rank<'a>(
    candidates: &[&'a ParsedStateEvent],
) -> [Option<&'a ParsedStateEvent>; 3] {
    let mut by_rank: [Option<&'a ParsedStateEvent>; 3] = [None, None, None];

    for &event in candidates {
        let Some(rank) = room_image_pack_event_precedence(&event.event_type) else {
            continue;
        };
        let slot = &mut by_rank[usize::from(rank - 1)];
        let should_replace = match slot {
            None => true,
            Some(existing) => match (existing.origin_server_ts, event.origin_server_ts) {
                (Some(existing_ts), Some(candidate_ts)) => candidate_ts >= existing_ts,
                (None, Some(_)) => true,
                (Some(_), None) => false,
                (None, None) => !event.content.is_empty() || existing.content.is_empty(),
            },
        };
        if should_replace {
            *slot = Some(event);
        }
    }

    by_rank
}

fn trusted_tombstone_ts(origin_server_ts: Option<i64>, now_ms: i64) -> Option<i64> {
    origin_server_ts.filter(|&ts| ts <= now_ms.saturating_add(MAX_FUTURE_TOMBSTONE_SKEW_MS))
}

fn is_shadowed_by_higher_tombstone(
    slots: &[Option<RankSlot>; 3],
    rank: u8,
    live_ts: Option<i64>,
    now_ms: i64,
) -> bool {
    let Some(live_ts) = live_ts else {
        return false;
    };

    ((rank + 1)..=3).any(|higher_rank| {
        slots[usize::from(higher_rank - 1)].is_some_and(|higher| {
            higher.is_empty
                && trusted_tombstone_ts(higher.origin_server_ts, now_ms)
                    .is_some_and(|tombstone_ts| tombstone_ts >= live_ts)
        })
    })
}

fn winning_live_rank_index(slots: &[Option<RankSlot>; 3], now_ms: i64) -> Option<usize> {
    for rank in [3u8, 2, 1] {
        let index = usize::from(rank - 1);
        let Some(slot) = slots[index] else {
            continue;
        };
        if !slot.is_empty
            && !is_shadowed_by_higher_tombstone(slots, rank, slot.origin_server_ts, now_ms)
        {
            return Some(index);
        }
    }

    None
}

fn resolve_pack_content_for_candidates_at(
    candidates: &[&ParsedStateEvent],
    now_ms: i64,
) -> Option<RoomPackContent> {
    let by_rank = collapse_candidates_by_rank(candidates);
    let slots = by_rank.map(|entry| {
        entry.map(|event| RankSlot {
            is_empty: event.content.is_empty(),
            origin_server_ts: event.origin_server_ts,
        })
    });

    if let Some(winner_index) = winning_live_rank_index(&slots, now_ms) {
        return by_rank[winner_index].map(RoomPackContent::from_parsed);
    }

    for rank in [3u8, 2, 1] {
        if let Some(event) = by_rank[usize::from(rank - 1)]
            && event.content.is_empty()
        {
            return Some(RoomPackContent::from_parsed(event));
        }
    }

    None
}

pub(crate) fn resolve_room_pack_content_for_key_at(
    state_events: &[ParsedStateEvent],
    state_key: &str,
    now_ms: i64,
) -> Option<RoomPackContent> {
    let candidates = state_events
        .iter()
        .filter(|event| {
            event.state_key == state_key
                && room_image_pack_event_precedence(&event.event_type).is_some()
        })
        .collect::<Vec<_>>();

    resolve_pack_content_for_candidates_at(&candidates, now_ms)
}

pub(crate) fn resolve_room_pack_content_for_key(
    state_events: &[ParsedStateEvent],
    state_key: &str,
) -> Option<RoomPackContent> {
    resolve_room_pack_content_for_key_at(state_events, state_key, current_timestamp_ms())
}

fn resolve_winning_live_pack_from_copies_at(
    copies: &[RoomPackContent],
    now_ms: i64,
) -> Option<&RoomPackContent> {
    let mut by_rank: [Option<&RoomPackContent>; 3] = [None, None, None];
    for copy in copies {
        if let Some(rank) = room_image_pack_event_precedence(&copy.event_type)
            && by_rank[usize::from(rank - 1)].is_none()
        {
            by_rank[usize::from(rank - 1)] = Some(copy);
        }
    }
    let slots = by_rank.map(|entry| {
        entry.map(|copy| RankSlot {
            is_empty: copy.content.is_empty(),
            origin_server_ts: copy.origin_server_ts,
        })
    });

    winning_live_rank_index(&slots, now_ms).and_then(|index| by_rank[index])
}

pub(in crate::room::emoticons) fn resolve_winning_live_pack_from_copies(
    copies: &[RoomPackContent],
) -> Option<&RoomPackContent> {
    resolve_winning_live_pack_from_copies_at(copies, current_timestamp_ms())
}

fn room_pack_contents_from_state_events_at(
    state_events: &[ParsedStateEvent],
    now_ms: i64,
) -> Vec<RoomPackContent> {
    let mut grouped = HashMap::<&str, Vec<&ParsedStateEvent>>::new();

    for event in state_events {
        if room_image_pack_event_precedence(&event.event_type).is_none() {
            continue;
        }
        grouped
            .entry(event.state_key.as_str())
            .or_default()
            .push(event);
    }

    let mut packs = grouped
        .into_values()
        .filter_map(|candidates| resolve_pack_content_for_candidates_at(&candidates, now_ms))
        .collect::<Vec<_>>();
    packs.sort_by(|left, right| left.state_key.cmp(&right.state_key));
    packs
}

fn room_pack_contents_from_state_events(state_events: &[ParsedStateEvent]) -> Vec<RoomPackContent> {
    room_pack_contents_from_state_events_at(state_events, current_timestamp_ms())
}

pub(in crate::room::emoticons) async fn room_image_pack_state_events(
    handle: &RoomEmoticons,
) -> Result<Vec<RoomPackContent>> {
    let state_events = relevant_state_events(handle, &ROOM_IMAGE_PACK_EVENT_TYPES).await?;
    Ok(room_pack_contents_from_state_events(&state_events))
}

pub(super) fn image_packs_with_event_type_from_state_events(
    state_events: &[ParsedStateEvent],
) -> Vec<(ImagePack, String)> {
    let mut packs = room_pack_contents_from_state_events(state_events)
        .into_iter()
        .filter_map(|event| {
            let image_pack = image_pack_from_state_key(event.state_key, &event.content)?;
            Some((image_pack, event.event_type))
        })
        .collect::<Vec<_>>();
    packs.sort_by(|(left, _), (right, _)| {
        image_pack_order_key(left.order.as_deref(), &left.state_key).cmp(&image_pack_order_key(
            right.order.as_deref(),
            &right.state_key,
        ))
    });
    packs
}

#[cfg(test)]
pub(super) fn image_packs_from_state_events(state_events: &[ParsedStateEvent]) -> Vec<ImagePack> {
    image_packs_with_event_type_from_state_events(state_events)
        .into_iter()
        .map(|(pack, _)| pack)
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
    let order = parse_image_pack_order(pack.and_then(|pack| pack.get("order")));
    let usage = usage_from_content(pack.and_then(|pack| pack.get("usage")), EmoticonUsage::All);

    let mut images = content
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
                        order: parse_image_pack_order(image.get("order")),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    sort_image_pack_images(&mut images);

    Some(ImagePack {
        id: state_key.clone(),
        state_key,
        display_name,
        avatar_url,
        usage,
        images,
        order,
    })
}

pub(in crate::room::emoticons) async fn get_room_pack_content(
    handle: &RoomEmoticons,
    state_key: &str,
) -> Result<Option<RoomPackContent>> {
    let state_events = relevant_state_events(handle, &ROOM_IMAGE_PACK_EVENT_TYPES).await?;
    Ok(resolve_room_pack_content_for_key(&state_events, state_key)
        .filter(|pack| !pack.content.is_empty()))
}

pub(in crate::room::emoticons) async fn get_room_pack_contents_for_key(
    handle: &RoomEmoticons,
    state_key: &str,
) -> Result<Vec<RoomPackContent>> {
    let state_events = relevant_state_events(handle, &ROOM_IMAGE_PACK_EVENT_TYPES).await?;
    let matching = state_events
        .iter()
        .filter(|event| {
            event.state_key == state_key
                && room_image_pack_event_precedence(&event.event_type).is_some()
        })
        .collect::<Vec<_>>();
    let by_rank = collapse_candidates_by_rank(&matching);

    let mut copies = Vec::new();
    for rank in [3u8, 2, 1] {
        if let Some(event) = by_rank[usize::from(rank - 1)] {
            copies.push(RoomPackContent::from_parsed(event));
        }
    }
    Ok(copies)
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
