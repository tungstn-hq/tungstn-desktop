//! Recover verified remote relations that a thread stream missed before its reply was known.
use std::collections::{BTreeMap, HashSet};

use crate::{
    error::Result,
    timeline::{convert_message_type_pub, convert_timeline_event},
};
use matrix_sdk::{
    Room, check_validity_of_replacement_events,
    event_cache::RoomEventCache,
    ruma::{
        EventId, OwnedEventId,
        events::{AnySyncMessageLikeEvent, AnySyncTimelineEvent, room::message::Relation},
    },
};
use matrix_sdk_base::{event_cache::Event, serde_helpers::extract_redaction_target};
use matrix_sdk_ui::timeline::EventTimelineItem;
use tungstn_ipc_types::{EventContent, ReactionGroup, TimelineEventData};

#[derive(Default)]
pub(in crate::timeline_manager) struct ReplyRelations {
    edits: BTreeMap<(u64, OwnedEventId), Message>,
    original: Option<Message>,
    reactions: BTreeMap<OwnedEventId, (String, String)>,
    deleted: HashSet<String>,
}

struct Message {
    content: EventContent,
    mentions: Vec<String>,
    room_mention: bool,
}

impl Message {
    fn apply(&self, row: &mut TimelineEventData, edited: bool) {
        row.content = self.content.clone();
        row.is_edited = edited;
        row.mentioned_user_ids.clone_from(&self.mentions);
        row.room_mention = self.room_mention;
    }
}

impl ReplyRelations {
    pub(in crate::timeline_manager) async fn load(
        room: &Room,
        cache: &RoomEventCache,
        target: &EventId,
    ) -> Result<Self> {
        let mut result = Self::default();
        let Some((original, related)) = cache
            .find_event_with_relations(target, None)
            .await
            .map_err(anyhow::Error::from)?
        else {
            return Ok(result);
        };
        if related.is_empty() {
            return Ok(result);
        }
        let original = decrypted(room, original).await;
        let rules = room.clone_info().room_version_rules_or_default().redaction;
        for event in related {
            if let Some(id) = extract_redaction_target(event.raw(), &rules) {
                result.deleted.insert(id.to_string());
                continue;
            }
            let event = decrypted(room, event).await;
            let Ok(AnySyncTimelineEvent::MessageLike(message)) = event.raw().deserialize() else {
                continue;
            };
            match message {
                AnySyncMessageLikeEvent::Reaction(reaction) => {
                    if let Some(e) = reaction.as_original()
                        && e.content.relates_to.event_id == target
                    {
                        result.reactions.insert(
                            e.event_id.clone(),
                            (e.content.relates_to.key.clone(), e.sender.to_string()),
                        );
                    }
                }
                AnySyncMessageLikeEvent::RoomMessage(message) => {
                    if let Some(e) = message.as_original()
                        && let Some(Relation::Replacement(edit)) = &e.content.relates_to
                        && edit.event_id == target
                        && check_validity_of_replacement_events(
                            original.raw(),
                            original.encryption_info().map(AsRef::as_ref),
                            event.raw(),
                            event.encryption_info().map(AsRef::as_ref),
                        )
                        .is_ok()
                    {
                        let mentions = edit.new_content.mentions.as_ref();
                        result.edits.insert(
                            (e.origin_server_ts.0.into(), e.event_id.clone()),
                            Message {
                                content: convert_message_type_pub(&edit.new_content.msgtype),
                                mentions: mentions
                                    .map(|m| m.user_ids.iter().map(ToString::to_string).collect())
                                    .unwrap_or_default(),
                                room_mention: mentions.is_some_and(|m| m.room),
                            },
                        );
                    }
                }
                _ => {}
            }
        }
        if !result.edits.is_empty()
            && let Some(row) = convert_timeline_event(&original)
        {
            result.original = Some(Message {
                content: row.content,
                mentions: row.mentioned_user_ids,
                room_mention: row.room_mention,
            });
        }
        Ok(result)
    }

    pub(super) fn merge(&mut self, mut updates: Self) {
        self.reactions.append(&mut updates.reactions);
        self.edits = updates.edits;
        self.deleted.extend(updates.deleted);
        if updates.original.is_some() {
            self.original = updates.original;
        }
    }

    fn deleted(&self, id: &EventId, redactions: &HashSet<String>) -> bool {
        self.deleted.contains(id.as_str()) || redactions.contains(id.as_str())
    }

    pub(in crate::timeline_manager) fn own_reaction(
        &self,
        key: &str,
        sender: &str,
        redactions: &HashSet<String>,
    ) -> (Option<&EventId>, bool) {
        let mut seen = false;
        for (id, (k, s)) in &self.reactions {
            if k == key && s == sender {
                seen = true;
                if !self.deleted(id, redactions) {
                    return (Some(id), true);
                }
            }
        }
        (None, seen)
    }

    pub(super) fn apply(
        &self,
        row: &mut TimelineEventData,
        sdk: &EventTimelineItem,
        redactions: &HashSet<String>,
        own: &str,
    ) {
        if self.edits.is_empty() && self.reactions.is_empty() && self.original.is_none() {
            return;
        }
        let sdk_edit = sdk.latest_edit_json().and_then(|e| {
            Some((
                e.get_field::<u64>("origin_server_ts").ok()??,
                e.get_field::<OwnedEventId>("event_id").ok()??,
            ))
        });
        let sdk_edit_deleted = sdk_edit
            .as_ref()
            .is_some_and(|(_, id)| self.deleted(id, redactions));
        let latest = self
            .edits
            .iter()
            .rev()
            .find(|((_, id), _)| !self.deleted(id, redactions));
        if let Some((position, edit)) = latest {
            if !row.is_edited
                || sdk_edit_deleted
                || sdk_edit.as_ref().is_some_and(|current| position > current)
            {
                edit.apply(row, true);
            }
        } else if sdk_edit_deleted && let Some(original) = &self.original {
            original.apply(row, false);
        }
        // Keep the SDK's local sends, including failures. Remote annotations are
        // uniquely identified by event ID and displayed once per sender and key.
        let mut remote = BTreeMap::new();
        for (id, pair) in &self.reactions {
            *remote.entry(pair).or_insert(false) |= !self.deleted(id, redactions);
        }
        for ((key, sender), present) in remote {
            if sdk
                .reactions()
                .get(key)
                .and_then(|s| s.iter().find(|(id, _)| id.as_str() == sender))
                .is_some_and(|(_, r)| r.send_state.is_some())
            {
                continue;
            }
            if let Some(group) = row.reactions.iter_mut().find(|g| &g.key == key) {
                if present && !group.senders.contains(sender) {
                    group.senders.push(sender.clone());
                }
                if !present {
                    group.senders.retain(|s| s != sender);
                }
                group.count = group.senders.len() as u32;
                group.includes_self = group.senders.iter().any(|s| s == own);
            } else if present {
                row.reactions.push(ReactionGroup {
                    key: key.clone(),
                    senders: vec![sender.clone()],
                    count: 1,
                    includes_self: sender == own,
                    failed: false,
                });
            }
        }
        row.reactions.retain(|g| g.count != 0 || g.failed);
        row.reactions.sort_by_key(|g| std::cmp::Reverse(g.count));
    }
}

async fn decrypted(room: &Room, event: Event) -> Event {
    if event.kind.is_utd()
        && let Ok(clear) = room
            .decrypt_event(event.raw().cast_ref_unchecked(), None)
            .await
    {
        return clear;
    }
    event
}
