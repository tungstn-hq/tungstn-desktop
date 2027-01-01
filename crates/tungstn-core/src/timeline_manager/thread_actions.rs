//! Validate the selected reply in the current SDK view before mutating it.
use matrix_sdk::{
    Room, RoomState,
    ruma::{EventId, events::AnyMessageLikeEventContent},
    send_queue::LocalEchoContent,
};
use matrix_sdk_ui::timeline::{EventSendState, Timeline, TimelineEventItemId};
use tungstn_ipc_types::{ThreadReplyAction, TimelineView};

use super::{
    TimelineManager, edit_validation::validate_editable_text_row, thread_root::known_redactions,
    thread_send::thread_root,
};
use crate::{
    error::{CoreError, Result},
    room::{build_text_message_edit_content, members::permissions_from_power_levels},
};

impl TimelineManager {
    pub async fn apply_thread_reply_action(
        &self,
        view: &TimelineView,
        generation: u64,
        event_id: &str,
        action: ThreadReplyAction,
    ) -> Result<()> {
        let root = thread_root(view)?;
        let id: &EventId = event_id.try_into()?;
        let session = self
            .sessions
            .with_active(view, |_, session| session.handle())
            .filter(|session| session.generation.value() == generation)
            .ok_or_else(|| CoreError::msg("Thread was superseded"))?;
        let room = &session.room;
        let timeline = &session.timeline;
        let row = timeline
            .item_by_event_id(id)
            .await
            .ok_or_else(|| CoreError::msg("Reply is unavailable"))?;
        if root == id
            || !row.is_remote_event()
            || row.content().thread_root().as_deref() != Some(root)
            || !row.content().is_message()
        {
            return Err(CoreError::msg("Reply is unavailable in this thread"));
        }
        let remote = if matches!(action, ThreadReplyAction::ToggleReaction { .. }) {
            let (cache, _guard) = room
                .client()
                .event_cache()
                .ok_or_else(|| anyhow::anyhow!("Event cache is not available"))?
                .room(room.room_id())
                .await
                .map_err(anyhow::Error::from)?;
            super::sdk_adapter::reply_relations::ReplyRelations::load(room, &cache, id).await?
        } else {
            Default::default()
        };
        let deleted = known_redactions(room, &view.client_id, &self.index_worker.search).await?;
        if deleted.contains(event_id) {
            return Err(CoreError::msg("Reply was deleted"));
        }
        let levels = room.power_levels().await.map_err(anyhow::Error::from)?;
        let permissions = permissions_from_power_levels(
            &levels,
            room.own_user_id(),
            room.encryption_state().is_encrypted(),
        );
        if room.state() != RoomState::Joined
            || self.sessions.active_generation(view) != Some(session.generation)
        {
            return Err(CoreError::msg("Thread is no longer available"));
        }
        match action {
            ThreadReplyAction::Edit {
                body,
                formatted_body,
                mentioned_user_ids,
            } => {
                validate_editable_text_row(&row)?;
                if !permissions.can_send_message {
                    return Err(CoreError::msg("Editing is unavailable"));
                }
                let previous = row
                    .content()
                    .as_message()
                    .and_then(|message| message.mentions())
                    .map(|mentions| {
                        mentions
                            .user_ids
                            .iter()
                            .map(ToString::to_string)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let content = build_text_message_edit_content(
                    event_id,
                    &body,
                    formatted_body.as_deref(),
                    &mentioned_user_ids,
                    &previous,
                )?;
                room.send(content).await?;
            }
            ThreadReplyAction::ToggleReaction { key, metadata } => {
                let own = row
                    .reactions()
                    .get(&key)
                    .and_then(|senders| senders.get(room.own_user_id()));
                let failed = own.is_some_and(|info| {
                    matches!(info.send_state, Some(EventSendState::SendingFailed { .. }))
                });
                let (remote_id, seen) =
                    remote.own_reaction(&key, room.own_user_id().as_str(), &deleted);
                let sdk_local = own.is_some_and(|info| info.send_state.is_some());
                let removing = if seen && !sdk_local {
                    remote_id.is_some()
                } else {
                    own.is_some() && !failed
                };
                let allowed = if removing {
                    permissions.can_redact_own
                } else {
                    permissions.can_react
                };
                if key.trim().is_empty() || !allowed {
                    return Err(CoreError::msg("Reaction is unavailable"));
                }
                let extra_content = if removing {
                    None
                } else {
                    crate::media::validate_reaction_key_for_add(&key)?;
                    crate::media::reaction_extra_content(&key, metadata.as_ref())
                };
                if let Some(reaction) = remote_id
                    && own.is_none()
                {
                    room.redact(reaction, None, None).await?;
                } else if seen && remote_id.is_none() && own.is_some() && !sdk_local {
                    use matrix_sdk::ruma::events::{
                        reaction::ReactionEventContent, relation::Annotation,
                    };
                    let queue = room.send_queue();
                    let send = queue.send(AnyMessageLikeEventContent::Reaction(
                        ReactionEventContent::new(Annotation::new(id.to_owned(), key)),
                    ));
                    let send = match extra_content {
                        Some(extra) => send.with_extra_content(extra),
                        None => send,
                    };
                    send.await.map_err(anyhow::Error::from)?;
                } else {
                    toggle_or_retry(timeline, id, &key, failed, extra_content).await?;
                }
            }
            ThreadReplyAction::Redact => {
                let allowed = if row.is_own() {
                    permissions.can_redact_own
                } else {
                    permissions.can_redact_others
                };
                if !allowed {
                    return Err(CoreError::msg("Deletion is unavailable"));
                }
                room.redact(id, None, None).await?;
                if let Err(error) = self
                    .index_worker
                    .search
                    .redact_event(&view.client_id, &view.room_id, event_id)
                    .await
                {
                    tracing::warn!("Could not update the search index after redaction: {error}");
                }
            }
        }
        Ok(())
    }
}

pub(super) async fn toggle_or_retry(
    timeline: &Timeline,
    id: &EventId,
    key: &str,
    failed: bool,
    extra_content: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<()> {
    if failed {
        return retry_reaction(timeline.room(), id, key).await;
    }
    timeline
        .toggle_reaction_with_extra_content(
            &TimelineEventItemId::EventId(id.to_owned()),
            key,
            extra_content,
        )
        .await?;
    Ok(())
}

async fn retry_reaction(room: &Room, id: &EventId, key: &str) -> Result<()> {
    let queue = room.send_queue();
    let (entries, _) = queue.subscribe().await.map_err(anyhow::Error::from)?;
    for echo in entries {
        if let LocalEchoContent::Event {
            serialized_event,
            send_handle,
            ..
        } = echo.content
            && let Ok(AnyMessageLikeEventContent::Reaction(reaction)) =
                serialized_event.deserialize()
            && reaction.relates_to.event_id == id
            && reaction.relates_to.key == key
        {
            send_handle.unwedge().await.map_err(anyhow::Error::from)?;
            queue.set_enabled(true);
            return Ok(());
        }
    }
    Err(CoreError::msg("Failed reaction is already being resolved"))
}
