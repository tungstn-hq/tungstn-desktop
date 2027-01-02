use std::collections::HashMap;

use matrix_sdk::{
    deserialized_responses::TimelineEvent,
    ruma::events::{
        AnySyncMessageLikeEvent, AnySyncTimelineEvent, Mentions,
        room::message::{Relation, RoomMessageEventContent},
    },
};

use crate::timeline::{EventContent, TimelineEventData, convert_timeline_event};

#[derive(Clone, Debug)]
struct ReplacementCandidate {
    event_id: String,
    target_event_id: String,
    sender_id: String,
    timestamp: u64,
    content: EventContent,
    mentioned_user_ids: Vec<String>,
    room_mention: bool,
}

fn replacement_candidate_from_room_message(
    original: &matrix_sdk::ruma::events::OriginalSyncMessageLikeEvent<RoomMessageEventContent>,
) -> Option<ReplacementCandidate> {
    let Some(Relation::Replacement(replacement)) = &original.content.relates_to else {
        return None;
    };
    let (mentioned_user_ids, room_mention) =
        mentions_from_mentions(replacement.new_content.mentions.as_ref());

    Some(ReplacementCandidate {
        event_id: original.event_id.to_string(),
        target_event_id: replacement.event_id.to_string(),
        sender_id: original.sender.to_string(),
        timestamp: original.origin_server_ts.0.into(),
        content: crate::timeline::convert_message_type_pub(&replacement.new_content.msgtype),
        mentioned_user_ids,
        room_mention,
    })
}

fn mentions_from_mentions(mentions: Option<&Mentions>) -> (Vec<String>, bool) {
    match mentions {
        Some(mentions) => (
            mentions
                .user_ids
                .iter()
                .map(|user_id| user_id.to_string())
                .collect(),
            mentions.room,
        ),
        None => (Vec::new(), false),
    }
}

fn is_room_message_content(content: &EventContent) -> bool {
    matches!(
        content,
        EventContent::Text { .. }
            | EventContent::Image { .. }
            | EventContent::Video { .. }
            | EventContent::File { .. }
            | EventContent::Audio { .. }
            | EventContent::Location { .. }
            | EventContent::Notice { .. }
            | EventContent::Emote { .. }
    )
}

fn replacement_applies_to_event(
    event: &TimelineEventData,
    replacement: &ReplacementCandidate,
    event_types: &HashMap<String, String>,
) -> bool {
    let Some(remote_event_id) = event.remote_event_id.as_ref() else {
        return false;
    };
    if replacement.target_event_id != *remote_event_id {
        return false;
    }
    if replacement.sender_id != event.sender_id {
        return false;
    }
    if event.is_redacted || matches!(event.content, EventContent::Redacted) {
        return false;
    }
    if event.is_replacement {
        return false;
    }
    if let Some(event_type) = event_types.get(remote_event_id) {
        return event_type == "m.room.message";
    }

    is_room_message_content(&event.content)
}

fn replacement_order_key(replacement: &ReplacementCandidate) -> (u64, &str) {
    (replacement.timestamp, replacement.event_id.as_str())
}

fn collect_edit_candidates_from_timeline_event(
    event: &TimelineEvent,
    edits_map: &mut HashMap<String, Vec<ReplacementCandidate>>,
) {
    let Ok(AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomMessage(msg))) =
        event.raw().deserialize()
    else {
        return;
    };

    let Some(original) = msg.as_original() else {
        return;
    };

    if let Some(replacement) = replacement_candidate_from_room_message(original) {
        edits_map
            .entry(replacement.target_event_id.clone())
            .or_default()
            .push(replacement);
    }

    if let Some(replacement) = original.unsigned.relations.replace.as_ref()
        && let Some(replacement) = replacement_candidate_from_room_message(replacement)
    {
        edits_map
            .entry(replacement.target_event_id.clone())
            .or_default()
            .push(replacement);
    }
}

fn apply_message_edits_from_timeline_chunk(
    events: &mut [TimelineEventData],
    chunk: &[TimelineEvent],
) {
    let mut edits_map: HashMap<String, Vec<ReplacementCandidate>> = HashMap::new();
    let mut event_types: HashMap<String, String> = HashMap::new();
    for event in chunk {
        collect_edit_candidates_from_timeline_event(event, &mut edits_map);
        if let Some(event_id) = event.event_id()
            && let Ok(Some(event_type)) = event.raw().get_field::<String>("type")
        {
            event_types.insert(event_id.to_string(), event_type);
        }
    }
    apply_edits_with_event_types(events, &mut edits_map, &event_types);
}

#[cfg(test)]
fn apply_edits(
    events: &mut [TimelineEventData],
    edits_map: &mut HashMap<String, Vec<ReplacementCandidate>>,
) {
    apply_edits_with_event_types(events, edits_map, &HashMap::new());
}

fn apply_edits_with_event_types(
    events: &mut [TimelineEventData],
    edits_map: &mut HashMap<String, Vec<ReplacementCandidate>>,
    event_types: &HashMap<String, String>,
) {
    for event in events {
        let Some(remote_event_id) = event.remote_event_id.as_ref() else {
            continue;
        };
        if let Some(replacements) = edits_map.remove(remote_event_id)
            && let Some(newest) = replacements
                .iter()
                .filter(|replacement| {
                    replacement_applies_to_event(event, replacement, event_types)
                })
                .max_by_key(|replacement| replacement_order_key(replacement))
        {
            event.content = newest.content.clone();
            event.is_edited = true;
            event.mentioned_user_ids = newest.mentioned_user_ids.clone();
            event.room_mention = newest.room_mention;
        }
    }
}

pub(in crate::search) fn project_history_page(chunk: &[TimelineEvent]) -> Vec<TimelineEventData> {
    let mut events: Vec<_> = chunk.iter().filter_map(convert_timeline_event).collect();
    apply_message_edits_from_timeline_chunk(&mut events, chunk);
    events
}

#[cfg(test)]
mod history_page_tests;
