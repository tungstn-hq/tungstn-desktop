//! A thread's relation pages and the room's redactions arrive on separate SDK streams.
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use futures_util::{Stream, StreamExt, stream};
use matrix_sdk::{
    Room,
    event_cache::{RoomEventCache, RoomEventCacheUpdate, Subscriber},
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, events::relation::RelationType,
        room_version_rules::RedactionRules,
    },
};
use matrix_sdk_base::{
    event_cache::Event,
    serde_helpers::{extract_redaction_target, extract_relation},
};
use matrix_sdk_ui::eyeball_im::VectorDiff;
use tokio::sync::broadcast::error::RecvError;

use super::super::converted::ConvertedTimelineItem;
use crate::{
    error::Result,
    event_bus::ThreadRootChange,
    search::SearchIndexService,
    timeline::{EventContent, TimelineEventData, TimelineReplyDetails},
};

#[derive(Default)]
pub(in crate::timeline_manager) struct ThreadChanges {
    pub(in crate::timeline_manager) redactions: Vec<String>,
    related_targets: HashSet<OwnedEventId>,
    pub(in crate::timeline_manager) root: Option<ThreadRootChange>,
}

impl ThreadChanges {
    fn observe(
        &mut self,
        events: impl IntoIterator<Item = Event>,
        root: &EventId,
        rules: &RedactionRules,
    ) {
        for event in events {
            if let Some(id) = extract_redaction_target(event.raw(), rules) {
                if id == root {
                    self.root = Some(ThreadRootChange::Redacted);
                } else {
                    self.root.get_or_insert(ThreadRootChange::RelationRedacted);
                }
                self.redactions.push(id.to_string());
            } else if let Some((relation, target)) = extract_relation(event.raw()) {
                if relation == RelationType::Replacement
                    && target == root
                    && self.root != Some(ThreadRootChange::Redacted)
                {
                    self.root = Some(ThreadRootChange::Edited);
                }
                if matches!(
                    relation,
                    RelationType::Annotation | RelationType::Replacement
                ) {
                    self.related_targets.insert(target);
                }
            }
        }
    }
}

#[derive(Default)]
pub(in crate::timeline_manager) struct ThreadRelations {
    redactions: HashSet<String>,
    source: Option<(Room, RoomEventCache, OwnedEventId)>,
    replies: HashMap<OwnedEventId, super::reply_relations::ReplyRelations>,
    dirty: HashSet<OwnedEventId>,
}

impl ThreadRelations {
    pub(in crate::timeline_manager) fn initial_redactions(&self) -> Vec<String> {
        self.redactions.iter().cloned().collect()
    }

    pub(in crate::timeline_manager) async fn subscribe(
        room: &Room,
        root: OwnedEventId,
        search: Arc<SearchIndexService>,
        client_id: String,
    ) -> Result<(Self, impl Stream<Item = ThreadChanges> + Send + use<>)> {
        let (cache, _guard) = room
            .client()
            .event_cache()
            .ok_or_else(|| anyhow::anyhow!("Event cache is not available"))?
            .room(room.room_id())
            .await
            .map_err(anyhow::Error::from)?;
        let rules = room.clone_info().room_version_rules_or_default().redaction;
        let (events, receiver) = cache.subscribe().await.map_err(anyhow::Error::from)?;
        let encrypted_room = room
            .encryption_state()
            .is_encrypted()
            .then(|| room.room_id().to_owned());
        let source = Some((room.clone(), cache.clone(), root.clone()));
        let observer = ThreadRoomObserver {
            cache,
            receiver,
            root,
            rules,
            encrypted_room,
            search,
            client_id,
        };
        let mut redactions = Self {
            source,
            redactions: observer.stored_redactions().await?,
            ..Default::default()
        };
        let mut initial = ThreadChanges::default();
        initial.observe(events, &observer.root, &observer.rules);
        redactions.redactions.extend(initial.redactions);
        let updates = stream::unfold(observer, |mut observer| async move {
            let changes = observer.next_changes().await?;
            Some((changes, observer))
        });
        let keys = if room.encryption_state().is_encrypted() {
            room.client().encryption().room_keys_received_stream().await
        } else {
            None
        };
        let room_id = room.room_id().to_owned();
        let keys = stream::iter(keys).flatten().filter_map(move |update| {
            let affected = update.map_or(true, |sessions| {
                sessions.iter().any(|key| key.room_id == room_id)
            });
            std::future::ready(affected.then(|| ThreadChanges {
                root: Some(ThreadRootChange::KeysReceived),
                ..Default::default()
            }))
        });
        Ok((redactions, stream::select(updates, keys)))
    }

    pub(in crate::timeline_manager) fn update(&mut self, changes: ThreadChanges) {
        self.dirty.extend(
            changes
                .related_targets
                .into_iter()
                .filter(|id| self.replies.contains_key(id)),
        );
        if changes.root == Some(ThreadRootChange::KeysReceived) {
            self.dirty.extend(self.replies.keys().cloned());
        }
        self.redactions.extend(changes.redactions);
    }

    pub(in crate::timeline_manager) async fn apply(
        &mut self,
        items: &mut [ConvertedTimelineItem],
        mirror: &super::SdkTimelineMirror,
    ) {
        let Some((room, cache, root)) = &self.source else {
            return;
        };
        let rows: HashMap<_, _> = mirror
            .events()
            .filter_map(|event| {
                (event.is_remote_event() && event.content().thread_root().as_ref() == Some(root))
                    .then(|| Some((event.event_id()?, event)))
                    .flatten()
            })
            .collect();
        self.replies.retain(|id, _| {
            rows.contains_key::<EventId>(id) && !self.redactions.contains(id.as_str())
        });
        let changed = rows
            .keys()
            .copied()
            .filter(|id| {
                !self.redactions.contains(id.as_str())
                    && (!self.replies.contains_key(*id) || self.dirty.contains(*id))
            })
            .map(EventId::to_owned);
        let loads = changed.map(|id| async move {
            let result = super::reply_relations::ReplyRelations::load(room, cache, &id).await;
            (id, result)
        });
        for (id, result) in futures_util::future::join_all(loads).await {
            if let Ok(recovered) = result {
                self.dirty.remove(&id);
                self.replies.entry(id).or_default().merge(recovered);
            }
        }
        for item in items {
            let ConvertedTimelineItem::Event(event) = item else {
                continue;
            };
            let row = &mut event.data;
            if row
                .remote_event_id
                .as_ref()
                .is_some_and(|id| self.redactions.contains(id))
            {
                redact_thread_row(row);
                continue;
            }
            if !row.is_redacted
                && let Some(id) = row
                    .remote_event_id
                    .as_deref()
                    .and_then(|id| <&EventId>::try_from(id).ok())
                && let (Some(relations), Some(sdk)) = (self.replies.get(id), rows.get(id))
            {
                relations.apply(row, sdk, &self.redactions, room.own_user_id().as_str());
            }
            if row
                .reply_to_event_id
                .as_ref()
                .is_some_and(|id| self.redactions.contains(id))
                && let Some(TimelineReplyDetails::Ready { event }) = &mut row.reply_details
            {
                event.content = EventContent::Redacted;
                event.is_redacted = true;
                event.is_edited = false;
            }
        }
    }
}

struct ThreadRoomObserver {
    cache: RoomEventCache,
    receiver: Subscriber<RoomEventCacheUpdate>,
    root: OwnedEventId,
    rules: RedactionRules,
    encrypted_room: Option<OwnedRoomId>,
    search: Arc<SearchIndexService>,
    client_id: String,
}

impl ThreadRoomObserver {
    async fn stored_redactions(&self) -> Result<HashSet<String>> {
        match &self.encrypted_room {
            Some(room) => {
                self.search
                    .redacted_event_ids(&self.client_id, room.as_str())
                    .await
            }
            None => Ok(HashSet::new()),
        }
    }

    async fn next_changes(&mut self) -> Option<ThreadChanges> {
        loop {
            let mut changes = ThreadChanges::default();
            match self.receiver.recv().await {
                Ok(RoomEventCacheUpdate::UpdateTimelineEvents(update)) => {
                    for diff in update.diffs {
                        match diff {
                            VectorDiff::Append { values } | VectorDiff::Reset { values } => {
                                changes.observe(values, &self.root, &self.rules)
                            }
                            VectorDiff::PushBack { value }
                            | VectorDiff::PushFront { value }
                            | VectorDiff::Insert { value, .. }
                            | VectorDiff::Set { value, .. } => {
                                changes.observe([value], &self.root, &self.rules)
                            }
                            _ => {}
                        }
                    }
                }
                Ok(_) => continue,
                Err(RecvError::Lagged(_)) => {
                    let (events, next) = self.cache.subscribe().await.ok()?;
                    self.receiver = next;
                    if let Ok(stored) = self.stored_redactions().await {
                        changes.redactions.extend(stored);
                    }
                    changes.observe(events, &self.root, &self.rules);
                    if changes.root != Some(ThreadRootChange::Redacted) {
                        changes.root = Some(ThreadRootChange::Edited);
                    }
                }
                Err(RecvError::Closed) => return None,
            }
            if !changes.redactions.is_empty()
                || changes.root.is_some()
                || !changes.related_targets.is_empty()
            {
                return Some(changes);
            }
        }
    }
}

pub(in crate::timeline_manager) fn redact_thread_row(row: &mut TimelineEventData) {
    row.content = EventContent::Redacted;
    row.is_redacted = true;
    row.remote_transaction_id = None;
    row.is_replacement = false;
    row.rtc_raw_type = None;
    row.is_edited = false;
    row.reactions.clear();
    row.mentioned_user_ids.clear();
    row.room_mention = false;
    row.thread_reply_count = None;
    row.latest_thread_reply = None;
    row.thread_root_event_id = None;
    row.reply_details = None;
    row.reply_to_event_id = None;
}
