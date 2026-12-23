//! Text submissions require a current reader lease. Confirmed file uploads can
//! finish at their original destination after navigation. The SDK owns delivery.
use matrix_sdk::{
    Room,
    room::reply::{EnforceThread, Reply},
    ruma::{
        EventId, OwnedEventId,
        events::{
            AnyMessageLikeEventContent, AnySyncMessageLikeEvent, AnySyncTimelineEvent,
            relation::Thread,
            room::message::{AddMentions, Relation, ReplyWithinThread, RoomMessageEventContent},
        },
    },
    send_queue::LocalEchoContent,
};
use matrix_sdk_ui::timeline::Timeline;
use tungstn_ipc_types::{LocalSendFailureAction, TimelineScope, TimelineView};

use super::{
    TimelineManager,
    generation_registry::TimelineGeneration,
    thread_submission::{Receipt, SUBMISSION_FIELD},
};
use crate::{
    error::{CoreError, Result},
    room::{RoomHandle, build_emote_message_content, build_text_message_content},
};
use tungstn_ipc_types::ThreadSubmissionState;
use uuid::Uuid;

mod files;

pub struct ThreadSubmission {
    pub id: Uuid,
    pub generation: u64,
}

impl TimelineManager {
    pub async fn send_thread_message(
        &self,
        view: &TimelineView,
        submission: ThreadSubmission,
        body: &str,
        formatted_body: Option<&str>,
        reply_to: Option<&str>,
        mentions: &[String],
    ) -> Result<()> {
        let content = build_text_message_content(body, formatted_body, mentions);
        self.send_thread_room_message(view, submission, content, reply_to)
            .await
    }

    pub async fn send_thread_emote_message(
        &self,
        view: &TimelineView,
        submission: ThreadSubmission,
        body: &str,
        formatted_body: Option<&str>,
        reply_to: Option<&str>,
        mentions: &[String],
    ) -> Result<()> {
        let content = build_emote_message_content(body, formatted_body, mentions);
        self.send_thread_room_message(view, submission, content, reply_to)
            .await
    }

    async fn send_thread_room_message(
        &self,
        view: &TimelineView,
        submission: ThreadSubmission,
        content: RoomMessageEventContent,
        reply_to: Option<&str>,
    ) -> Result<()> {
        let generation = submission.generation;

        let session = self
            .sessions
            .with_active(view, |_, s| s.handle())
            .filter(|s| s.generation.value() == generation)
            .ok_or_else(|| CoreError::msg("Thread was superseded"))?;
        self.enqueue_thread_content(
            ThreadSend {
                view,
                room: &session.room,
                timeline: &session.timeline,
                lease: Some(session.generation),
                id: submission.id,
            },
            content,
            reply_to,
        )
        .await
    }

    async fn enqueue_thread_content(
        &self,
        destination: ThreadSend<'_>,
        mut content: RoomMessageEventContent,
        reply_to: Option<&str>,
    ) -> Result<()> {
        let ThreadSend {
            view,
            room,
            timeline,
            lease,
            id,
        } = destination;
        let root = thread_root(view)?;
        let _guard = self.thread_submissions.lock(id).await;
        let receipt = Receipt::new(view, id);
        match receipt.state(room).await? {
            Some(ThreadSubmissionState::Accepted) => return Ok(()),
            Some(_) => return Err(CoreError::msg("Check the earlier thread submission")),
            None => {}
        }
        validate_thread_target(room, root, root).await?;
        let selected: Option<OwnedEventId> = reply_to.map(str::parse).transpose()?;
        if let Some(id) = &selected
            && id.as_str() != root.as_str()
        {
            validate_thread_target(room, id, root).await?;
        }
        if let Some(id) = selected.as_ref() {
            // send_reply uses this SDK builder internally. Retain its exact relation
            // while attaching the same submission identity as a continuation.
            content = room
                .make_reply_event(
                    content.into(),
                    Reply {
                        event_id: id.clone(),
                        enforce_thread: EnforceThread::Threaded(ReplyWithinThread::Yes),
                        add_mentions: AddMentions::Yes,
                    },
                )
                .await
                .map_err(anyhow::Error::from)?;
            if !matches!(content.relates_to, Some(Relation::Thread(ref rel)) if rel.event_id == root)
            {
                return Err(CoreError::msg("Reply destination changed"));
            }
        }
        let deleted =
            super::thread_root::known_redactions(room, &view.client_id, &self.index_worker.search)
                .await?;
        if deleted.contains(root.as_str())
            || selected
                .as_ref()
                .is_some_and(|id| deleted.contains(id.as_str()))
        {
            return Err(CoreError::msg("Thread message was deleted"));
        }
        if selected.is_none() {
            // A redacted last item has lost its m.thread relation. The SDK would
            // infer that item's ID as a new root for a continuation.
            let latest = timeline
                .items()
                .await
                .iter()
                .rev()
                .find_map(|item| {
                    let event = item.as_event()?;
                    let id = event.event_id()?;
                    (event.is_remote_event()
                        && !event.content().is_redacted()
                        && event.content().thread_root().as_deref() == Some(root)
                        && !deleted.contains(id.as_str()))
                    .then(|| id.to_owned())
                })
                .unwrap_or_else(|| root.to_owned());
            content.relates_to = Some(Relation::Thread(Thread::plain(root.to_owned(), latest)));
        }
        if lease.is_some() && self.sessions.active_generation(view) != lease {
            return Err(CoreError::msg("Thread was superseded"));
        }
        // The receipt must reach stable storage before the queue may accept an event.
        // A crash after this point can leave an uncertain outcome, never a second send.
        receipt.save(room, ThreadSubmissionState::Unknown).await?;
        if lease.is_some() && self.sessions.active_generation(view) != lease {
            receipt.save(room, ThreadSubmissionState::Unsent).await?;
            return Err(CoreError::msg("Thread was superseded"));
        }
        let mut extra = serde_json::Map::new();
        extra.insert(SUBMISSION_FIELD.into(), id.to_string().into());
        if let Err(error) = timeline
            .send_with_extra_content(content.into(), Some(extra))
            .await
        {
            // A relation-construction error precedes enqueueing. Treat a storage
            // failure conservatively until a queue entry or remote echo confirms it.
            if matches!(error, matrix_sdk_ui::timeline::Error::ReplyError(_)) {
                receipt.save(room, ThreadSubmissionState::Unsent).await?;
            }
            return Err(error.into());
        }
        receipt.save(room, ThreadSubmissionState::Accepted).await?;
        Ok(())
    }
}

struct ThreadSend<'a> {
    view: &'a TimelineView,
    room: &'a Room,
    timeline: &'a Timeline,
    lease: Option<TimelineGeneration>,
    id: Uuid,
}

pub(super) fn thread_root(view: &TimelineView) -> Result<&EventId> {
    let TimelineScope::Thread { root_event_id } = &view.scope else {
        return Err(CoreError::msg("Expected a thread destination"));
    };
    Ok(root_event_id.as_str().try_into()?)
}

// The SDK derives the root from the selected event. Check membership before
// passing it to send_reply, including when restoring an old saved reply target.
async fn validate_thread_target(room: &Room, id: &EventId, root: &EventId) -> Result<()> {
    let event = room.load_or_fetch_event(id, None).await?;
    let event = event.raw().deserialize().map_err(anyhow::Error::from)?;
    let AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomMessage(message)) = event
    else {
        return Err(CoreError::msg("Thread message is unavailable"));
    };
    let original = message
        .as_original()
        .ok_or_else(|| CoreError::msg("Thread message was deleted"))?;
    let belongs = match &original.content.relates_to {
        Some(Relation::Thread(relation)) => id != root && relation.event_id == root,
        Some(Relation::Replacement(_)) => false,
        _ => id == root,
    };
    if original.event_id != id || !belongs {
        return Err(CoreError::msg("Message does not belong to this thread"));
    }
    Ok(())
}

impl RoomHandle {
    /// Recover a durable SDK queue entry after the originating pane closed.
    pub async fn recover_thread_message(
        &self,
        view: &TimelineView,
        transaction_id: &str,
        action: LocalSendFailureAction,
    ) -> Result<()> {
        let root = thread_root(view)?;
        if view.client_id != self.client_id || view.room_id != self.room_id() {
            return Err(CoreError::msg("Thread destination has changed"));
        }
        let room = self.matrix_room();
        let queue = room.send_queue();
        let (entries, _) = queue.subscribe().await.map_err(anyhow::Error::from)?;
        let handle = entries.into_iter().find_map(|entry| {
            if entry.transaction_id.as_str() != transaction_id { return None; }
            let LocalEchoContent::Event { serialized_event, send_handle, .. } = entry.content else { return None; };
            let AnyMessageLikeEventContent::RoomMessage(content) = serialized_event.deserialize().ok()? else { return None; };
            matches!(content.relates_to, Some(Relation::Thread(ref relation)) if relation.event_id == root)
                .then_some(send_handle)
        }).ok_or_else(|| CoreError::msg("Queued message is unavailable in this thread"))?;
        match action {
            LocalSendFailureAction::Retry => {
                handle.unwedge().await.map_err(anyhow::Error::from)?;
                queue.set_enabled(true);
            }
            LocalSendFailureAction::Discard => {
                if !handle.abort().await.map_err(anyhow::Error::from)? {
                    return Err(CoreError::msg("Message was already sent"));
                }
            }
            _ => return Err(CoreError::msg("Unsupported thread queue action")),
        }
        Ok(())
    }
}
