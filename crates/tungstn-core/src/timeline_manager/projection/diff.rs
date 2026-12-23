use crate::timeline::{TimelineDiff, TimelineEventData, TimelineItemData};

pub(super) fn events_from_items(items: &[TimelineItemData]) -> Vec<TimelineEventData> {
    items
        .iter()
        .filter_map(|item| match item {
            TimelineItemData::Event { event } => Some(event.clone()),
            _ => None,
        })
        .collect()
}

pub(in crate::timeline_manager) fn events_from_item_diffs(
    diffs: &[TimelineDiff],
) -> Vec<TimelineEventData> {
    diffs
        .iter()
        .flat_map(|diff| match diff {
            TimelineDiff::Append { values } | TimelineDiff::Reset { values } => {
                events_from_items(values)
            }
            TimelineDiff::PushBack { value }
            | TimelineDiff::PushFront { value }
            | TimelineDiff::Insert { value, .. }
            | TimelineDiff::Set { value, .. } => events_from_items(std::slice::from_ref(value)),
            _ => Vec::new(),
        })
        .collect()
}

pub(super) fn build_projected_item_diffs(
    previous: &[TimelineItemData],
    next: &[TimelineItemData],
) -> Vec<TimelineDiff> {
    if previous == next {
        return Vec::new();
    }

    if previous.is_empty() {
        return if next.is_empty() {
            Vec::new()
        } else {
            vec![TimelineDiff::Append {
                values: next.to_vec(),
            }]
        };
    }

    if next.is_empty() {
        return vec![TimelineDiff::Clear];
    }

    let mut prefix_len = 0;
    while prefix_len < previous.len()
        && prefix_len < next.len()
        && previous[prefix_len] == next[prefix_len]
    {
        prefix_len += 1;
    }

    let mut previous_suffix = previous.len();
    let mut next_suffix = next.len();
    while previous_suffix > prefix_len
        && next_suffix > prefix_len
        && previous[previous_suffix - 1] == next[next_suffix - 1]
    {
        previous_suffix -= 1;
        next_suffix -= 1;
    }

    let previous_middle = &previous[prefix_len..previous_suffix];
    let next_middle = &next[prefix_len..next_suffix];

    if previous_middle.is_empty() {
        return inserted_item_diffs(prefix_len, next_middle, previous.len());
    }

    if next_middle.is_empty() {
        return removed_item_diffs(prefix_len, previous_middle.len(), previous.len());
    }

    if previous_middle.len() == 1 && next_middle.len() == 1 {
        return vec![TimelineDiff::Set {
            index: prefix_len,
            value: next_middle[0].clone(),
        }];
    }

    let mut diffs = Vec::with_capacity(previous_middle.len() + next_middle.len());
    for _ in 0..previous_middle.len() {
        diffs.push(TimelineDiff::Remove { index: prefix_len });
    }
    for (offset, value) in next_middle.iter().enumerate() {
        diffs.push(TimelineDiff::Insert {
            index: prefix_len + offset,
            value: value.clone(),
        });
    }
    diffs
}

fn inserted_item_diffs(
    index: usize,
    inserted: &[TimelineItemData],
    previous_len: usize,
) -> Vec<TimelineDiff> {
    if inserted.is_empty() {
        return Vec::new();
    }

    if index == previous_len {
        if inserted.len() == 1 {
            vec![TimelineDiff::PushBack {
                value: inserted[0].clone(),
            }]
        } else {
            vec![TimelineDiff::Append {
                values: inserted.to_vec(),
            }]
        }
    } else if index == 0 && inserted.len() == 1 {
        vec![TimelineDiff::PushFront {
            value: inserted[0].clone(),
        }]
    } else {
        inserted
            .iter()
            .enumerate()
            .map(|(offset, value)| TimelineDiff::Insert {
                index: index + offset,
                value: value.clone(),
            })
            .collect()
    }
}

fn removed_item_diffs(index: usize, count: usize, previous_len: usize) -> Vec<TimelineDiff> {
    if count == 0 {
        return Vec::new();
    }

    if index == 0 && count == previous_len {
        vec![TimelineDiff::Clear]
    } else if index + count == previous_len {
        if count == 1 {
            vec![TimelineDiff::PopBack]
        } else {
            vec![TimelineDiff::Truncate { length: index }]
        }
    } else if index == 0 && count == 1 {
        vec![TimelineDiff::PopFront]
    } else {
        (0..count).map(|_| TimelineDiff::Remove { index }).collect()
    }
}
