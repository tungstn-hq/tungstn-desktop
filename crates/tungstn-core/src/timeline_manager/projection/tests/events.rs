use crate::timeline::{EventStatus, TimelineDiff};

use super::super::diff::{events_from_item_diffs, events_from_items};
use super::support::{date_divider, event_item, read_marker, row, text_event};

#[test]
fn events_from_items_preserves_event_order_and_skips_virtual_items() {
    let first = text_event("$first", "first", 1_000, EventStatus::Synced);
    let second = text_event("$second", "second", 2_000, EventStatus::Synced);
    let items = vec![
        date_divider("divider", 0),
        event_item(first.clone()),
        read_marker("marker"),
        event_item(second.clone()),
        row("start"),
    ];

    assert_eq!(events_from_items(&items), vec![first, second]);
}

#[test]
fn events_from_item_diffs_preserves_diff_and_value_order() {
    let first = text_event("$first", "first", 1_000, EventStatus::Synced);
    let second = text_event("$second", "second", 2_000, EventStatus::Synced);
    let third = text_event("$third", "third", 3_000, EventStatus::Synced);
    let fourth = text_event("$fourth", "fourth", 4_000, EventStatus::Synced);
    let fifth = text_event("$fifth", "fifth", 5_000, EventStatus::Synced);
    let sixth = text_event("$sixth", "sixth", 6_000, EventStatus::Synced);
    let seventh = text_event("$seventh", "seventh", 7_000, EventStatus::Synced);
    let diffs = vec![
        TimelineDiff::Append {
            values: vec![
                row("append-virtual"),
                event_item(first.clone()),
                event_item(second.clone()),
            ],
        },
        TimelineDiff::PushBack {
            value: event_item(third.clone()),
        },
        TimelineDiff::PushFront {
            value: event_item(fourth.clone()),
        },
        TimelineDiff::Insert {
            index: 2,
            value: event_item(fifth.clone()),
        },
        TimelineDiff::Set {
            index: 3,
            value: event_item(sixth.clone()),
        },
        TimelineDiff::Reset {
            values: vec![read_marker("reset-virtual"), event_item(seventh.clone())],
        },
    ];

    assert_eq!(
        events_from_item_diffs(&diffs),
        vec![first, second, third, fourth, fifth, sixth, seventh]
    );
}

#[test]
fn events_from_item_diffs_skips_virtual_and_removal_only_diffs() {
    let virtual_only = vec![
        TimelineDiff::Append {
            values: vec![row("append")],
        },
        TimelineDiff::PushBack { value: row("back") },
        TimelineDiff::PushFront {
            value: row("front"),
        },
        TimelineDiff::Insert {
            index: 0,
            value: row("insert"),
        },
        TimelineDiff::Set {
            index: 0,
            value: row("set"),
        },
        TimelineDiff::Reset {
            values: vec![row("reset")],
        },
    ];
    let removal_only = vec![
        TimelineDiff::Clear,
        TimelineDiff::Remove { index: 0 },
        TimelineDiff::PopBack,
        TimelineDiff::PopFront,
        TimelineDiff::Truncate { length: 0 },
    ];

    assert!(events_from_item_diffs(&virtual_only).is_empty());
    assert!(events_from_item_diffs(&removal_only).is_empty());
}
