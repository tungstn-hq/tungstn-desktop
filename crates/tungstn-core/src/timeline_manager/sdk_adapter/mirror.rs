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

    /// Build private search-index rows directly from SDK items (`original_json`
    /// plus `latest_edit_json`) so wire `TimelineEventData` never carries
    /// `raw_json` while focused `/context` events and their edits still index
    /// both original and replacement message versions.
    pub(in crate::timeline_manager) fn search_events(
        &self,
        events: Vec<crate::timeline::TimelineEventData>,
    ) -> Vec<crate::search::SearchTimelineRow> {
        let sdk_events: HashMap<&str, &matrix_sdk_ui::timeline::EventTimelineItem> = self
            .events()
            .filter_map(|event| event.event_id().map(|id| (id.as_str(), event)))
            .collect();
        events
            .into_iter()
            .map(|row| {
                let raw_json = if row.is_redacted {
                    None
                } else {
                    row.remote_event_id
                        .as_deref()
                        .and_then(|id| sdk_events.get(id).copied())
                        .and_then(build_search_raw_json)
                };
                crate::search::SearchTimelineRow::with_raw_json(row, raw_json)
            })
            .collect()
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

fn build_search_raw_json(
    event: &matrix_sdk_ui::timeline::EventTimelineItem,
) -> Option<serde_json::Value> {
    let mut raw: serde_json::Value = event
        .original_json()
        .and_then(|json| serde_json::from_str(json.json().get()).ok())?;
    let Some(edit) = event
        .latest_edit_json()
        .and_then(|json| serde_json::from_str::<serde_json::Value>(json.json().get()).ok())
    else {
        return Some(raw);
    };
    let Some(object) = raw.as_object_mut() else {
        return Some(raw);
    };
    let unsigned = object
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
    Some(raw)
}
