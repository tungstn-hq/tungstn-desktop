use std::{collections::HashMap, sync::Arc};

use matrix_sdk_ui::{
    eyeball_im::{Vector, VectorDiff},
    timeline::TimelineItem,
};

use super::{super::converted::ConvertedTimelineItem, SdkTimelineItemMapper};

/// Owns the SDK timeline snapshot and applies each emitted diff batch in order.
pub(in crate::timeline_manager) struct SdkTimelineMirror {
    items: Vector<Arc<TimelineItem>>,
}

impl SdkTimelineMirror {
    pub(in crate::timeline_manager) fn new(items: Vector<Arc<TimelineItem>>) -> Self {
        Self { items }
    }

    pub(in crate::timeline_manager) fn len(&self) -> usize {
        self.items.len()
    }

    pub(in crate::timeline_manager) fn apply_batch(
        &mut self,
        diffs: Vec<VectorDiff<Arc<TimelineItem>>>,
    ) {
        for diff in diffs {
            self.apply(diff);
        }
    }

    pub(in crate::timeline_manager) fn converted_items(
        &self,
        mapper: &SdkTimelineItemMapper<'_>,
    ) -> Vec<ConvertedTimelineItem> {
        self.items
            .iter()
            .filter_map(|item| mapper.convert(item))
            .collect()
    }

    pub(in crate::timeline_manager) fn items(&self) -> impl Iterator<Item = &Arc<TimelineItem>> {
        self.items.iter()
    }

    pub(in crate::timeline_manager) fn events(
        &self,
    ) -> impl Iterator<Item = &matrix_sdk_ui::timeline::EventTimelineItem> {
        self.items.iter().filter_map(|item| item.as_event())
    }

    /// Enrich only the private index copy with the SDK's selected edit. Focused
    /// /context events and their edits need not exist in the persistent room cache.
    pub(in crate::timeline_manager) fn search_events(
        &self,
        mut events: Vec<crate::timeline::TimelineEventData>,
    ) -> Vec<crate::timeline::TimelineEventData> {
        let positions: HashMap<_, _> = events
            .iter()
            .enumerate()
            .filter_map(|(index, row)| row.remote_event_id.clone().map(|id| (id, index)))
            .collect();
        for event in self.events() {
            let Some(index) = event.event_id().and_then(|id| positions.get(id.as_str())) else {
                continue;
            };
            let Some(edit) = event
                .latest_edit_json()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw.json().get()).ok())
            else {
                continue;
            };
            let Some(raw) = events[*index]
                .raw_json
                .as_mut()
                .and_then(serde_json::Value::as_object_mut)
            else {
                continue;
            };
            let unsigned = raw
                .entry("unsigned")
                .or_insert_with(|| serde_json::json!({}));
            if !unsigned.is_object() {
                *unsigned = serde_json::json!({});
            }
            let relations = unsigned
                .as_object_mut()
                .expect("unsigned object")
                .entry("m.relations")
                .or_insert_with(|| serde_json::json!({}));
            if !relations.is_object() {
                *relations = serde_json::json!({});
            }
            relations["m.replace"] = edit;
        }
        events
    }

    fn apply(&mut self, diff: VectorDiff<Arc<TimelineItem>>) {
        let invalid_index = match &diff {
            VectorDiff::Set { index, .. } | VectorDiff::Remove { index } => {
                *index >= self.items.len()
            }
            _ => false,
        };
        if !invalid_index {
            diff.apply(&mut self.items);
        }
    }

    #[cfg(test)]
    pub(super) fn observed_items(&self) -> &Vector<Arc<TimelineItem>> {
        &self.items
    }
}
