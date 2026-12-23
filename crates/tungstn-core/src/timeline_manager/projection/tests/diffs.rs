use crate::timeline::{EventStatus, TimelineDiff, TimelineItemData};

use super::super::diff::build_projected_item_diffs;
use super::support::{event_item, row, text_event};

fn apply_diff(items: &mut Vec<TimelineItemData>, diff: &TimelineDiff) {
    match diff {
        TimelineDiff::Append { values } => items.extend(values.clone()),
        TimelineDiff::Clear => items.clear(),
        TimelineDiff::Insert { index, value } => items.insert(*index, value.clone()),
        TimelineDiff::Set { index, value } => items[*index] = value.clone(),
        TimelineDiff::Remove { index } => {
            items.remove(*index);
        }
        TimelineDiff::PushBack { value } => items.push(value.clone()),
        TimelineDiff::PushFront { value } => items.insert(0, value.clone()),
        TimelineDiff::PopBack => {
            let _ = items.pop();
        }
        TimelineDiff::PopFront => {
            items.remove(0);
        }
        TimelineDiff::Truncate { length } => items.truncate(*length),
        TimelineDiff::Reset { values } => *items = values.clone(),
    }
}

fn assert_diff_case(
    description: &str,
    previous: Vec<TimelineItemData>,
    next: Vec<TimelineItemData>,
    expected: Vec<TimelineDiff>,
) {
    let actual = build_projected_item_diffs(&previous, &next);
    assert_eq!(actual, expected, "{description}: exact diff");

    let mut replayed = previous;
    for diff in &actual {
        apply_diff(&mut replayed, diff);
    }
    assert_eq!(replayed, next, "{description}: replayed vector");
}

#[test]
fn projected_item_diffs_characterize_unchanged_and_append_shapes() {
    let a = row("a");
    let b = row("b");
    let c = row("c");

    assert_diff_case("unchanged", vec![a.clone()], vec![a.clone()], vec![]);
    assert_diff_case(
        "empty to many",
        vec![],
        vec![a.clone(), b.clone()],
        vec![TimelineDiff::Append {
            values: vec![a.clone(), b.clone()],
        }],
    );
    assert_diff_case(
        "append many",
        vec![a.clone()],
        vec![a, b.clone(), c.clone()],
        vec![TimelineDiff::Append { values: vec![b, c] }],
    );
}

#[test]
fn projected_item_diffs_characterize_single_insertions() {
    let a = row("a");
    let b = row("b");
    let c = row("c");

    assert_diff_case(
        "push front",
        vec![b.clone(), c.clone()],
        vec![a.clone(), b.clone(), c.clone()],
        vec![TimelineDiff::PushFront { value: a.clone() }],
    );
    assert_diff_case(
        "push back",
        vec![a.clone(), b.clone()],
        vec![a.clone(), b.clone(), c.clone()],
        vec![TimelineDiff::PushBack { value: c.clone() }],
    );
    assert_diff_case(
        "middle insert",
        vec![a.clone(), c.clone()],
        vec![a.clone(), b.clone(), c.clone()],
        vec![TimelineDiff::Insert {
            index: 1,
            value: b.clone(),
        }],
    );
    assert_diff_case(
        "middle insert many",
        vec![a.clone(), c.clone()],
        vec![a, b.clone(), row("b-2"), c],
        vec![
            TimelineDiff::Insert { index: 1, value: b },
            TimelineDiff::Insert {
                index: 2,
                value: row("b-2"),
            },
        ],
    );
}

#[test]
fn projected_item_diffs_characterize_removal_shapes() {
    let a = row("a");
    let b = row("b");
    let c = row("c");
    let d = row("d");

    assert_diff_case(
        "clear",
        vec![a.clone(), b.clone()],
        vec![],
        vec![TimelineDiff::Clear],
    );
    assert_diff_case(
        "pop front",
        vec![a.clone(), b.clone()],
        vec![b.clone()],
        vec![TimelineDiff::PopFront],
    );
    assert_diff_case(
        "pop back",
        vec![a.clone(), b.clone()],
        vec![a.clone()],
        vec![TimelineDiff::PopBack],
    );
    assert_diff_case(
        "truncate",
        vec![a.clone(), b.clone(), c.clone()],
        vec![a.clone()],
        vec![TimelineDiff::Truncate { length: 1 }],
    );
    assert_diff_case(
        "repeated middle remove",
        vec![a.clone(), b, c, d.clone()],
        vec![a, d],
        vec![
            TimelineDiff::Remove { index: 1 },
            TimelineDiff::Remove { index: 1 },
        ],
    );
}

#[test]
fn projected_item_diffs_characterize_replacement_shapes() {
    let a = row("a");
    let b = row("b");
    let c = row("c");
    let d = row("d");
    let x = row("x");
    let y = row("y");

    assert_diff_case(
        "set",
        vec![a.clone(), b.clone(), d.clone()],
        vec![a.clone(), x.clone(), d.clone()],
        vec![TimelineDiff::Set {
            index: 1,
            value: x.clone(),
        }],
    );
    assert_diff_case(
        "many to many",
        vec![a.clone(), b, c, d.clone()],
        vec![a, x.clone(), y.clone(), d],
        vec![
            TimelineDiff::Remove { index: 1 },
            TimelineDiff::Remove { index: 1 },
            TimelineDiff::Insert { index: 1, value: x },
            TimelineDiff::Insert { index: 2, value: y },
        ],
    );
}

#[test]
fn projected_event_diffs_replace_local_echo_with_remote_echo_using_set() {
    let local = text_event("$local:txn", "hello", 1_000, EventStatus::Sending);
    let remote = text_event("$event", "hello", 1_100, EventStatus::Synced);

    assert_diff_case(
        "local echo replacement",
        vec![event_item(local)],
        vec![event_item(remote.clone())],
        vec![TimelineDiff::Set {
            index: 0,
            value: event_item(remote),
        }],
    );
}

#[test]
fn projected_event_diffs_append_new_live_event_without_reset() {
    let remote = text_event("$event", "hello", 1_000, EventStatus::Synced);
    let pending = text_event("$local:txn", "hello", 5_000, EventStatus::Sending);

    assert_diff_case(
        "new live event",
        vec![event_item(remote.clone())],
        vec![event_item(remote), event_item(pending.clone())],
        vec![TimelineDiff::PushBack {
            value: event_item(pending),
        }],
    );
}

#[test]
fn projected_event_diffs_append_incoming_event_after_quiet_gap() {
    let first = text_event(
        "$first",
        "before the quiet period",
        1_000,
        EventStatus::Synced,
    );
    let incoming = text_event(
        "$incoming",
        "after the quiet period",
        1_000 + 10 * 60 * 1_000,
        EventStatus::Synced,
    );

    assert_diff_case(
        "incoming after quiet gap",
        vec![event_item(first.clone())],
        vec![event_item(first), event_item(incoming.clone())],
        vec![TimelineDiff::PushBack {
            value: event_item(incoming),
        }],
    );
}
