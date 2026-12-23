use std::collections::{HashMap, HashSet};

use crate::timeline::{TimelineDiff, TimelineItemData};

use super::converted::{ConvertedTimelineEvent, ConvertedTimelineItem};

mod diff;

pub(super) struct TimelineProjection {
    sent_local_echoes: HashMap<String, String>,
    items: Vec<TimelineItemData>,
}

impl TimelineProjection {
    pub(super) fn new(items: Vec<ConvertedTimelineItem>) -> Self {
        let mut projection = Self {
            sent_local_echoes: HashMap::new(),
            items: Vec::new(),
        };
        projection.items = projection.project_items(items);
        projection
    }

    pub(super) fn items(&self) -> &[TimelineItemData] {
        &self.items
    }

    pub(super) fn events(&self) -> Vec<crate::timeline::TimelineEventData> {
        diff::events_from_items(&self.items)
    }

    pub(super) fn update(&mut self, items: Vec<ConvertedTimelineItem>) -> Vec<TimelineDiff> {
        let next = self.project_items(items);
        let diffs = diff::build_projected_item_diffs(&self.items, &next);
        self.items = next;
        diffs
    }

    fn project_items(&mut self, items: Vec<ConvertedTimelineItem>) -> Vec<TimelineItemData> {
        for item in &items {
            let ConvertedTimelineItem::Event(event) = item else {
                continue;
            };
            if !event.is_local_echo {
                continue;
            }
            if let (Some(txn_id), Some(event_id)) = (
                event.local_transaction_id.as_ref(),
                event.local_sent_event_id.as_ref(),
            ) {
                self.sent_local_echoes
                    .insert(txn_id.clone(), event_id.clone());
            }
        }

        let remote_event_ids: HashSet<String> = items
            .iter()
            .filter_map(|item| match item {
                ConvertedTimelineItem::Event(event) if !event.is_local_echo => Some(event),
                _ => None,
            })
            .filter_map(|event| event.data.remote_event_id.clone())
            .collect();
        let remote_transaction_ids: HashSet<String> = items
            .iter()
            .filter_map(|item| match item {
                ConvertedTimelineItem::Event(event) if !event.is_local_echo => Some(event),
                _ => None,
            })
            .filter_map(|event| event.remote_transaction_id.clone())
            .collect();

        let projected = items
            .into_iter()
            .filter_map(|item| match item {
                ConvertedTimelineItem::Event(event) => {
                    if event.is_local_echo
                        && self.local_echo_has_remote_echo(
                            &event,
                            &remote_event_ids,
                            &remote_transaction_ids,
                        )
                    {
                        return None;
                    }
                    Some(TimelineItemData::Event { event: event.data })
                }
                ConvertedTimelineItem::Virtual(item) => Some(item),
            })
            .collect();

        restore_local_echo_chronology(projected)
    }

    fn local_echo_has_remote_echo(
        &self,
        event: &ConvertedTimelineEvent,
        remote_event_ids: &HashSet<String>,
        remote_transaction_ids: &HashSet<String>,
    ) -> bool {
        if event
            .local_transaction_id
            .as_ref()
            .is_some_and(|txn_id| remote_transaction_ids.contains(txn_id))
        {
            return true;
        }

        if event
            .local_sent_event_id
            .as_ref()
            .is_some_and(|event_id| remote_event_ids.contains(event_id))
        {
            return true;
        }

        event
            .local_transaction_id
            .as_ref()
            .and_then(|txn_id| self.sent_local_echoes.get(txn_id))
            .is_some_and(|event_id| remote_event_ids.contains(event_id))
    }
}

fn restore_local_echo_chronology(items: Vec<TimelineItemData>) -> Vec<TimelineItemData> {
    let mut local_echoes = Vec::new();
    let mut base_items = Vec::with_capacity(items.len());

    for item in items {
        match item {
            TimelineItemData::Event { event }
                if !event.is_remote && event.transaction_id.is_some() =>
            {
                local_echoes.push(event);
            }
            item => base_items.push(item),
        }
    }

    if local_echoes.is_empty() {
        return base_items;
    }

    local_echoes.sort_by(|left, right| {
        left.timestamp
            .cmp(&right.timestamp)
            .then_with(|| left.timeline_item_id.cmp(&right.timeline_item_id))
    });

    let mut local_echoes = local_echoes.into_iter().peekable();
    let mut restored = Vec::with_capacity(base_items.len() + local_echoes.size_hint().0);
    for item in base_items {
        if let Some(anchor) = item.as_event() {
            while local_echoes
                .peek()
                .is_some_and(|event| event.timestamp <= anchor.timestamp)
            {
                let event = local_echoes.next().expect("peeked local echo exists");
                restored.push(TimelineItemData::Event { event });
            }
        }
        restored.push(item);
    }

    restored.extend(local_echoes.map(|event| TimelineItemData::Event { event }));
    restored
}

pub(super) use diff::events_from_item_diffs;

#[cfg(test)]
mod tests;
