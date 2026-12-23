use std::{collections::HashSet, time::Duration};

use matrix_sdk::{
    Room, RoomState, check_validity_of_replacement_events,
    deserialized_responses::TimelineEvent,
    ruma::{EventId, OwnedEventId, OwnedRoomId, events::relation::RelationType},
};
use serde::Deserialize;
use tungstn_ipc_types::{ResolvedEventNavigation, TimelineScope, TimelineView};

use super::{ClientManager, ParsedRoomAddress, parse_room_address};
use crate::error::{CoreError, Result};

const MAX_EVENTS: usize = 16;

#[cfg(test)]
mod tests;

impl ClientManager {
    /// Resolve an event link or a search hit without joining a room or changing a timeline.
    pub async fn resolve_event_navigation(
        &self,
        client_id: &str,
        address: &str,
        event_id: Option<&str>,
    ) -> Result<ResolvedEventNavigation> {
        let ParsedRoomAddress {
            room_or_alias,
            via,
            event_id: linked_id,
        } = parse_room_address(address)?;
        let requested = match (
            linked_id,
            event_id.map(str::parse::<OwnedEventId>).transpose()?,
        ) {
            (Some(a), Some(b)) if a != b => return Err(CoreError::msg("Conflicting event IDs")),
            (Some(id), _) | (None, Some(id)) => id,
            (None, None) => return Err(CoreError::msg("Missing event ID")),
        };
        let session = self.resolve_session(Some(client_id))?;
        let (room_id, scope, display_id) = tokio::time::timeout(Duration::from_secs(30), async {
            let room_id = match OwnedRoomId::try_from(room_or_alias) {
                Ok(id) => id,
                Err(alias) => session.client.resolve_room_alias(&alias).await?.room_id,
            };
            let room = session
                .client
                .get_room(&room_id)
                .filter(|room| {
                    room.state() == RoomState::Joined
                        && !room.is_space()
                        && !session.is_hidden_vault_room(room.room_id())
                })
                .ok_or_else(|| CoreError::msg("This account cannot read the room"))?;
            let (scope, display_id) = Box::pin(resolve_display_event(&room, &requested)).await?;
            if room.state() != RoomState::Joined {
                return Err(CoreError::msg("This account can no longer read the room"));
            }
            Ok::<_, CoreError>((room_id, scope, display_id))
        })
        .await
        .map_err(|_| CoreError::Network("Event lookup timed out".into()))??;
        Ok(ResolvedEventNavigation {
            view: TimelineView::scoped(client_id, room_id.as_str(), scope),
            event_id: requested.to_string(),
            display_event_id: display_id.to_string(),
            via: via.into_iter().map(String::from).collect(),
        })
    }
}

async fn resolve_display_event(
    room: &Room,
    requested: &EventId,
) -> Result<(TimelineScope, OwnedEventId)> {
    let mut current = requested.to_owned();
    let mut seen = HashSet::new();
    let mut replacement: Option<TimelineEvent> = None;
    while seen.len() < MAX_EVENTS && seen.insert(current.clone()) {
        let event = Box::pin(readable_event(room, &current)).await?;
        if let Some(edit) = replacement.take() {
            check_validity_of_replacement_events(
                event.raw(),
                event.encryption_info().map(AsRef::as_ref),
                edit.raw(),
                edit.encryption_info().map(AsRef::as_ref),
            )
            .map_err(|_| CoreError::msg("Invalid replacement event"))?;
        }
        match navigation_relation(&event)? {
            Some((RelationType::Thread, root)) if !seen.contains(&root) => {
                return Ok((
                    TimelineScope::Thread {
                        root_event_id: root.to_string(),
                    },
                    current,
                ));
            }
            Some((RelationType::Replacement, target)) => {
                replacement = Some(event);
                current = target;
            }
            Some((RelationType::Annotation, target)) => current = target,
            None => return Ok((TimelineScope::Room, current)),
            _ => return Err(CoreError::msg("Unsupported event relation")),
        }
    }
    Err(CoreError::msg("Cyclic or too deeply nested event relation"))
}

async fn readable_event(room: &Room, id: &EventId) -> Result<TimelineEvent> {
    let mut event = Box::pin(room.load_or_fetch_event(id, None)).await?;
    let missing_keys =
        || CoreError::Crypto("The decryption key for this event is unavailable".into());
    let encrypted = |event: &TimelineEvent| -> Result<bool> {
        Ok(event.kind.is_utd()
            || event.raw().get_field::<String>("type")?.as_deref() == Some("m.room.encrypted"))
    };
    if encrypted(&event)? {
        event = Box::pin(room.decrypt_event(event.raw().cast_ref_unchecked(), None))
            .await
            .map_err(|_| missing_keys())?;
        if encrypted(&event)? {
            return Err(missing_keys());
        }
    }
    if event.event_id() != Some(id)
        || event
            .raw()
            .get_field::<OwnedRoomId>("room_id")?
            .is_some_and(|room_id| room_id != room.room_id())
    {
        return Err(CoreError::msg("Event response did not match the request"));
    }
    Ok(event)
}

fn navigation_relation(event: &TimelineEvent) -> Result<Option<(RelationType, OwnedEventId)>> {
    if let Some(edge) = matrix_sdk_base::serde_helpers::extract_relation(event.raw()) {
        return Ok(Some(edge));
    }
    // An ordinary m.in_reply_to has no rel_type. A malformed typed relation or
    // a redaction that lost its relation cannot establish room scope.
    #[derive(Deserialize)]
    struct Content {
        #[serde(rename = "m.relates_to")]
        relation: Option<Relation>,
    }
    #[derive(Deserialize)]
    struct Relation {
        rel_type: Option<RelationType>,
    }
    #[derive(Deserialize)]
    struct Unsigned {
        redacted_because: Option<serde::de::IgnoredAny>,
    }
    let content: Content = event
        .raw()
        .get_field("content")?
        .ok_or_else(|| CoreError::msg("Missing event content"))?;
    let redacted = event
        .raw()
        .get_field::<Unsigned>("unsigned")?
        .is_some_and(|unsigned| unsigned.redacted_because.is_some());
    if redacted
        || content
            .relation
            .is_some_and(|relation| relation.rel_type.is_some())
    {
        return Err(CoreError::msg("Event relation is unavailable"));
    }
    Ok(None)
}
