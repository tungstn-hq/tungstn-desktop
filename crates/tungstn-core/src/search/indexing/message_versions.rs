//! Parse immutable originals and replacements before merging timeline projections.
use std::collections::HashMap;

use super::super::{
    SearchIndexEvent, message_content::searchable_message_body, mutation::SearchIndexMutation,
    repository::SearchRepository,
};
use crate::{error::Result, timeline::TimelineEventData};
use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    ruma::{
        events::{
            AnySyncMessageLikeEvent, AnySyncTimelineEvent,
            room::message::{OriginalSyncRoomMessageEvent, Relation},
        },
        serde::Raw,
    },
};

/// Core-only search indexing input pairing a projected wire row with its
/// optional raw Matrix event JSON (decoupled from wire `TimelineEventData`).
#[derive(Debug, Clone)]
pub(crate) struct SearchTimelineRow {
    pub(crate) event: TimelineEventData,
    pub(crate) raw_json: Option<serde_json::Value>,
}

impl SearchTimelineRow {
    pub(crate) fn with_raw_json(
        event: TimelineEventData,
        raw_json: Option<serde_json::Value>,
    ) -> Self {
        Self { event, raw_json }
    }
}

impl From<TimelineEventData> for SearchTimelineRow {
    fn from(event: TimelineEventData) -> Self {
        Self {
            event,
            raw_json: None,
        }
    }
}

fn message_version(
    client: &str,
    room: &str,
    event: &OriginalSyncRoomMessageEvent,
) -> Option<SearchIndexMutation> {
    let (target, content) = match &event.content.relates_to {
        Some(Relation::Replacement(replacement)) => {
            if replacement.event_id == event.event_id {
                return None;
            }
            (
                replacement.event_id.as_str(),
                &replacement.new_content.msgtype,
            )
        }
        _ => (event.event_id.as_str(), &event.content.msgtype),
    };
    let is_edit = target != event.event_id.as_str();
    let searchable = searchable_message_body(content);
    if searchable.is_none() && !is_edit {
        return None;
    }
    // An edit to blank or unsearchable content must remove the old searchable
    // body, while retaining enough identity to restore it if the edit is deleted.
    let (body, msgtype) =
        searchable.map_or((String::new(), None), |(body, kind)| (body, Some(kind)));
    Some(SearchIndexMutation::Version {
        target_event_id: target.to_owned(),
        event: SearchIndexEvent {
            client_id: client.into(),
            room_id: room.into(),
            event_id: event.event_id.to_string(),
            sender_id: event.sender.to_string(),
            origin_server_ts: event.origin_server_ts.0.into(),
            event_type: "m.room.message".into(),
            msgtype,
            body,
            sender_display_name: Some(event.sender.to_string()),
            sender_avatar_url: None,
        },
    })
}

fn message_versions(
    client: &str,
    room: &str,
    event: &OriginalSyncRoomMessageEvent,
) -> Vec<SearchIndexMutation> {
    let mut result: Vec<_> = message_version(client, room, event).into_iter().collect();
    if let Some(replacement) = event.unsigned.relations.replace.as_ref()
        && let Some(version) = message_version(client, room, replacement)
    {
        result.push(version);
    }
    result
}

pub(super) fn raw_mutations(
    client: &str,
    room: &str,
    raw: &Raw<AnySyncTimelineEvent>,
) -> Vec<SearchIndexMutation> {
    if raw
        .get_field::<serde_json::Value>("state_key")
        .ok()
        .flatten()
        .is_some()
    {
        return Vec::new();
    }
    match raw.deserialize() {
        Ok(AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomMessage(event))) => event
            .as_original()
            .map(|e| message_versions(client, room, e))
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn timeline_mutations_with_raw(
    client: &str,
    room: &str,
    row: &TimelineEventData,
    raw: Option<&Raw<AnySyncTimelineEvent>>,
) -> Vec<SearchIndexMutation> {
    let fallback = super::timeline_event_mutation(client, room, row);
    // Preserve remote/redacted/UTD precedence, including synthetic legacy rows.
    if row.remote_event_id.is_none()
        || row.is_redacted
        || matches!(row.content, crate::timeline::EventContent::Encrypted { .. })
    {
        return fallback.into_iter().collect();
    }
    if let Some(raw) = raw {
        let mut versions = raw_mutations(client, room, raw);
        if !versions.is_empty() {
            for version in &mut versions {
                if let SearchIndexMutation::Version { event, .. } = version
                    && row.remote_event_id.as_deref() == Some(event.event_id.as_str())
                {
                    event.sender_display_name = Some(row.sender_name.clone());
                    event.sender_avatar_url = row.sender_avatar_url.clone();
                }
            }
            return versions;
        }
    }
    fallback.into_iter().collect()
}

pub(super) fn timeline_mutations(
    client: &str,
    room: &str,
    row: &SearchTimelineRow,
) -> Vec<SearchIndexMutation> {
    let raw = row
        .raw_json
        .as_ref()
        .and_then(|json| Raw::new(json).ok())
        .map(Raw::cast_unchecked);
    timeline_mutations_with_raw(client, room, &row.event, raw.as_ref())
}

pub(in crate::search) async fn apply_for_room(
    repository: &SearchRepository,
    client: &str,
    room: &Room,
    rows: &[SearchTimelineRow],
) -> Result<usize> {
    if !room.encryption_state().is_encrypted() {
        return Ok(0);
    }
    let room_id = room.room_id().as_str();
    let mut mutations: Vec<_> = rows
        .iter()
        .flat_map(|row| timeline_mutations(client, room_id, row))
        .collect();
    // Detached /context originals need not exist in the room cache. Resolve
    // relations by target ID independently, retaining raw originals from rows.
    if !rows
        .iter()
        .any(|row| row.event.is_edited && !row.event.is_redacted)
    {
        let count = mutations.len();
        repository.apply_mutations(mutations).await?;
        return Ok(count);
    }
    let (cache, _guard) = room
        .client()
        .event_cache()
        .ok_or_else(|| anyhow::anyhow!("Event cache is not available"))?
        .room(room.room_id())
        .await
        .map_err(anyhow::Error::from)?;
    for row in rows
        .iter()
        .filter(|row| row.event.is_edited && !row.event.is_redacted)
    {
        let Some(id) = row
            .event
            .remote_event_id
            .as_deref()
            .and_then(|id| <&matrix_sdk::ruma::EventId>::try_from(id).ok())
        else {
            continue;
        };
        let mut original = cache.find_event(id).await.map_err(anyhow::Error::from)?;
        if let Some(event) = &original
            && event.kind.is_utd()
            && let Ok(clear) = room
                .decrypt_event(event.raw().cast_ref_unchecked(), None)
                .await
        {
            original = Some(clear);
        }
        for mut event in cache
            .find_event_relations(
                id,
                Some(vec![
                    matrix_sdk::ruma::events::relation::RelationType::Replacement,
                ]),
            )
            .await
            .map_err(anyhow::Error::from)?
        {
            if event.kind.is_utd()
                && let Ok(clear) = room
                    .decrypt_event(event.raw().cast_ref_unchecked(), None)
                    .await
            {
                event = clear;
            }
            if let Some(original) = &original
                && matrix_sdk::check_validity_of_replacement_events(
                    original.raw(),
                    original.encryption_info().map(AsRef::as_ref),
                    event.raw(),
                    event.encryption_info().map(AsRef::as_ref),
                )
                .is_err()
            {
                continue;
            }
            mutations.extend(raw_mutations(client, room_id, event.raw()));
        }
    }
    let count = mutations.len();
    repository.apply_mutations(mutations).await?;
    Ok(count)
}

pub(in crate::search) async fn apply_history(
    repository: &SearchRepository,
    client: &str,
    room: &Room,
    rows: &[TimelineEventData],
    chunk: &[TimelineEvent],
) -> Result<usize> {
    let room_id = room.room_id().as_str();
    let raw_by_id: HashMap<String, &Raw<AnySyncTimelineEvent>> = chunk
        .iter()
        .filter_map(|event| {
            event
                .event_id()
                .map(|id| (id.to_string(), event.raw()))
        })
        .collect();
    let mut mutations: Vec<_> = rows
        .iter()
        .flat_map(|row| {
            let raw = row
                .remote_event_id
                .as_deref()
                .and_then(|id| raw_by_id.get(id).copied());
            timeline_mutations_with_raw(client, room_id, row, raw)
        })
        .collect();
    // Standalone edits are absent from displayed rows; retain them even when
    // their original lies on another history page.
    let rules = room.clone_info().room_version_rules_or_default().redaction;
    for event in chunk {
        if let Some(id) =
            matrix_sdk_base::serde_helpers::extract_redaction_target(event.raw(), &rules)
        {
            mutations.push(SearchIndexMutation::Redact {
                client_id: client.into(),
                room_id: room_id.into(),
                event_id: id.to_string(),
            });
        }
        if matrix_sdk_base::serde_helpers::extract_relation(event.raw()).is_some_and(|(kind, _)| {
            kind == matrix_sdk::ruma::events::relation::RelationType::Replacement
        }) {
            mutations.extend(raw_mutations(client, room_id, event.raw()));
        }
    }
    let count = mutations.len();
    repository.apply_mutations(mutations).await?;
    Ok(count)
}
