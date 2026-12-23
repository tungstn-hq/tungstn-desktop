use std::collections::HashMap;

use matrix_sdk::{
    Room,
    ruma::events::room::message::{OriginalSyncRoomMessageEvent, Relation},
};

use super::{
    message_content::{searchable_event_content, searchable_message_body},
    mutation::SearchIndexMutation,
    repository::SearchRepository,
    types::SearchIndexEvent,
};
use crate::{
    error::Result,
    timeline::{EventContent, TimelineEventData},
};

mod history_page;
mod legacy;
mod message_versions;

pub(super) use history_page::project_history_page;
pub(super) use legacy::reconcile_changed;
pub(super) use message_versions::{apply_for_room, apply_history};

#[derive(Debug, Default, Clone, Copy)]
struct SearchMutationStats {
    upserted: usize,
    redacted: usize,
    deferred: usize,
    removed_deferred: usize,
}

impl SearchMutationStats {
    fn from_mutations(mutations: &[SearchIndexMutation]) -> Self {
        let mut stats = Self::default();
        for mutation in mutations {
            match mutation {
                SearchIndexMutation::Upsert(_)
                | SearchIndexMutation::Version { .. }
                | SearchIndexMutation::ReconcileLegacy { .. } => stats.upserted += 1,
                SearchIndexMutation::Redact { .. } => stats.redacted += 1,
                SearchIndexMutation::Defer { .. } => stats.deferred += 1,
                SearchIndexMutation::RemoveDeferred { .. } => stats.removed_deferred += 1,
            }
        }
        stats
    }
}

pub(super) fn enrich_search_events_with_members(
    events: &mut [TimelineEventData],
    member_map: &HashMap<String, (String, Option<String>)>,
) {
    for event in events {
        if let Some((name, avatar)) = member_map.get(&event.sender_id) {
            event.sender_name = name.clone();
            event.sender_avatar_url = avatar.clone();
        }
    }
}

pub(super) async fn apply_timeline_events(
    repository: &SearchRepository,
    client_id: &str,
    room_id: &str,
    events: &[TimelineEventData],
) -> Result<usize> {
    let mutations: Vec<_> = events
        .iter()
        .flat_map(|event| message_versions::timeline_mutations(client_id, room_id, event))
        .collect();
    let count = mutations.len();
    if count == 0 {
        return Ok(0);
    }
    let stats = SearchMutationStats::from_mutations(&mutations);
    repository.apply_mutations(mutations).await?;
    tracing::debug!(
        client_id = %client_id,
        room_id = %room_id,
        event_count = events.len(),
        mutation_count = count,
        upserted = stats.upserted,
        redacted = stats.redacted,
        deferred = stats.deferred,
        removed_deferred = stats.removed_deferred,
        "Applied timeline events to search index"
    );
    Ok(count)
}

pub(super) async fn index_sync_room_message(
    repository: &SearchRepository,
    client_id: &str,
    room: &Room,
    event: &OriginalSyncRoomMessageEvent,
) -> Result<bool> {
    if !room.encryption_state().is_encrypted() {
        return Ok(false);
    }
    if matches!(event.content.relates_to, Some(Relation::Replacement(_))) {
        return Ok(false);
    }
    let Some((body, msgtype)) = searchable_message_body(&event.content.msgtype) else {
        return Ok(false);
    };

    let indexed = SearchIndexEvent {
        client_id: client_id.to_owned(),
        room_id: room.room_id().to_string(),
        event_id: event.event_id.to_string(),
        sender_id: event.sender.to_string(),
        origin_server_ts: event.origin_server_ts.0.into(),
        event_type: "m.room.message".to_owned(),
        msgtype: Some(msgtype),
        body,
        sender_display_name: Some(event.sender.to_string()),
        sender_avatar_url: None,
    };
    let event_id = indexed.event_id.clone();
    let room_id = indexed.room_id.clone();
    let msgtype = indexed.msgtype.clone();
    repository
        .apply_mutations(vec![SearchIndexMutation::Version {
            target_event_id: indexed.event_id.clone(),
            event: indexed,
        }])
        .await?;
    tracing::debug!(
        client_id = %client_id,
        room_id = %room_id,
        event_id = %event_id,
        msgtype = msgtype.as_deref().unwrap_or("unknown"),
        "Indexed live encrypted search event"
    );
    Ok(true)
}

pub(super) async fn redact_event(
    repository: &SearchRepository,
    client_id: &str,
    room_id: &str,
    event_id: &str,
) -> Result<()> {
    repository
        .apply_mutations(vec![SearchIndexMutation::Redact {
            client_id: client_id.to_owned(),
            room_id: room_id.to_owned(),
            event_id: event_id.to_owned(),
        }])
        .await?;
    tracing::info!(
        client_id = %client_id,
        room_id = %room_id,
        event_id = %event_id,
        "Redacted search index event"
    );
    Ok(())
}

fn timeline_event_mutation(
    client_id: &str,
    room_id: &str,
    event: &TimelineEventData,
) -> Option<SearchIndexMutation> {
    let event_id = event.remote_event_id.as_ref()?;
    if event.is_redacted {
        return Some(SearchIndexMutation::Redact {
            client_id: client_id.to_owned(),
            room_id: room_id.to_owned(),
            event_id: event_id.clone(),
        });
    }
    if matches!(event.content, EventContent::Encrypted { .. }) {
        return Some(SearchIndexMutation::Defer {
            client_id: client_id.to_owned(),
            room_id: room_id.to_owned(),
            event_id: event_id.clone(),
            reason: "utd".to_owned(),
        });
    }

    let (body, msgtype) = searchable_event_content(&event.content)?;
    Some(SearchIndexMutation::Upsert(SearchIndexEvent {
        client_id: client_id.to_owned(),
        room_id: room_id.to_owned(),
        event_id: event_id.clone(),
        sender_id: event.sender_id.clone(),
        origin_server_ts: event.timestamp,
        event_type: "m.room.message".to_owned(),
        msgtype: Some(msgtype),
        body,
        sender_display_name: Some(event.sender_name.clone()),
        sender_avatar_url: event.sender_avatar_url.clone(),
    }))
}

#[cfg(test)]
mod tests;
