use matrix_sdk::check_validity_of_replacement_events;
use matrix_sdk::ruma::{EventId, OwnedRoomId, events::relation::RelationType};
use matrix_sdk_ui::timeline::TimelineItemContent;
use tungstn_ipc_types::{TimelineEventData, TimelineReplyEventData, TimelineScope, TimelineView};

use super::TimelineManager;
use crate::{
    error::{CoreError, Result},
    timeline::{convert_timeline_event, fill_room_sender},
};

impl TimelineManager {
    /// Resolve a compact reference without opening or changing any timeline.
    pub async fn room_event_preview(
        &self,
        handle: &crate::room::RoomHandle,
        event_id: &str,
    ) -> Result<Option<TimelineReplyEventData>> {
        let room = handle.matrix_room();
        if room.state() != matrix_sdk::RoomState::Joined {
            return Err(CoreError::RoomNotFound(handle.room_id()));
        }
        let id = <&EventId>::try_from(event_id)?;
        let row =
            fetch_detached_event(&room, id, &handle.client_id, &self.index_worker.search).await?;
        Ok(row.map(|row| TimelineReplyEventData {
            sender_id: row.sender_id,
            sender_name: row.sender_name,
            sender_avatar_url: row.sender_avatar_url,
            timestamp: row.timestamp,
            content: row.content,
            is_edited: row.is_edited,
            is_redacted: row.is_redacted,
        }))
    }

    /// A parked room timeline does not receive updated bundles for its old roots.
    pub async fn room_thread_card(
        &self,
        handle: &crate::room::RoomHandle,
        root_id: &str,
    ) -> Result<Option<tungstn_ipc_types::RoomThreadCard>> {
        let room = handle.matrix_room();
        if room.state() != matrix_sdk::RoomState::Joined {
            return Err(CoreError::RoomNotFound(handle.room_id()));
        }
        let id = <&EventId>::try_from(root_id)?;
        let root = room.event(id, None).await?;
        if root.event_id() != Some(id) {
            return Err(CoreError::msg("Thread root did not match the request"));
        }
        let Some(summary) = root.thread_summary() else {
            return Ok(None);
        };
        let latest = match &summary.latest_reply {
            Some(reply) => self.room_event_preview(handle, reply.as_str()).await?,
            None => None,
        };
        Ok(Some(tungstn_ipc_types::RoomThreadCard {
            count: summary.num_replies,
            latest,
        }))
    }

    /// Read the original independently of the SDK's backward relation cursor.
    /// The thread stream takes over this event once its own history reaches it.
    pub async fn resolve_thread_root(
        &self,
        view: &TimelineView,
        generation: u64,
    ) -> Result<Option<TimelineEventData>> {
        let TimelineScope::Thread { root_event_id } = &view.scope else {
            return Err(CoreError::msg("Expected a thread"));
        };
        let session = self
            .sessions
            .with_active(view, |_, session| session.handle())
            .filter(|session| session.generation.value() == generation)
            .ok_or_else(|| CoreError::msg("Thread was superseded"))?;
        let id = <&EventId>::try_from(root_event_id.as_str())?;
        let result = fetch_detached_event(
            &session.room,
            id,
            &view.client_id,
            &self.index_worker.search,
        )
        .await?;
        if self.sessions.active_generation(view).map(|g| g.value()) != Some(generation) {
            return Err(CoreError::msg("Thread was superseded"));
        }
        Ok(result)
    }
}

async fn fetch_detached_event(
    room: &matrix_sdk::Room,
    id: &EventId,
    client_id: &str,
    search: &crate::search::SearchIndexService,
) -> Result<Option<TimelineEventData>> {
    let (mut original, edits) = room
        .load_or_fetch_event_with_relations(id, Some(vec![RelationType::Replacement]), None)
        .await?;
    // A detached cache entry can still contain ciphertext after its key arrives.
    if original.kind.is_utd()
        && let Ok(recovered) = room
            .decrypt_event(original.raw().cast_ref_unchecked(), None)
            .await
    {
        original = recovered;
    }
    if original.event_id() != Some(id)
        || original
            .raw()
            .get_field::<OwnedRoomId>("room_id")?
            .is_some_and(|response_room| response_room != room.room_id())
    {
        return Err(CoreError::msg("Event response did not match the request"));
    }
    let Some(mut row) = convert_timeline_event(&original) else {
        return Ok(None);
    };
    row.raw_json = None;
    let deleted = known_redactions(room, client_id, search).await?;
    if deleted.contains(id.as_str()) {
        super::sdk_adapter::redact_thread_row(&mut row);
    }
    if !row.is_redacted && !original.kind.is_utd() {
        let latest = edits
            .into_iter()
            .filter(|edit| {
                edit.event_id()
                    .is_some_and(|id| !deleted.contains(id.as_str()))
            })
            .filter(|edit| {
                check_validity_of_replacement_events(
                    original.raw(),
                    original.encryption_info().map(AsRef::as_ref),
                    edit.raw(),
                    edit.encryption_info().map(AsRef::as_ref),
                )
                .is_ok()
            })
            .max_by(|a, b| (a.timestamp(), a.event_id()).cmp(&(b.timestamp(), b.event_id())));
        if let Some(edit) = latest
            && let Some(content) = TimelineItemContent::from_event(room, edit).await
        {
            row.content =
                super::sdk_adapter::root_content(&content, &row, room.own_user_id().as_str());
            row.is_edited = true;
        }
    }
    fill_room_sender(
        room,
        &row.sender_id,
        &mut row.sender_name,
        &mut row.sender_avatar_url,
    )
    .await;
    Ok(Some(row))
}

pub(super) async fn known_redactions(
    room: &matrix_sdk::Room,
    client_id: &str,
    search: &crate::search::SearchIndexService,
) -> Result<std::collections::HashSet<String>> {
    let (cache, _guard) = room
        .client()
        .event_cache()
        .ok_or_else(|| anyhow::anyhow!("Event cache is not available"))?
        .room(room.room_id())
        .await
        .map_err(anyhow::Error::from)?;
    let rules = room.clone_info().room_version_rules_or_default().redaction;
    let mut deleted = if room.encryption_state().is_encrypted() {
        search
            .redacted_event_ids(client_id, room.room_id().as_str())
            .await?
    } else {
        Default::default()
    };
    // A lookup can finish before the projection consumes the room update.
    let events = cache.events().await.map_err(anyhow::Error::from)?;
    deleted.extend(events.iter().filter_map(|event| {
        matrix_sdk_base::serde_helpers::extract_redaction_target(event.raw(), &rules)
            .map(String::from)
    }));
    Ok(deleted)
}
