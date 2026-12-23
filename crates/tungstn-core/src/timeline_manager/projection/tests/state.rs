use crate::timeline::{EventStatus, TimelineDiff, TimelineItemData};
use crate::timeline_manager::converted::ConvertedTimelineItem;

use super::super::TimelineProjection;
use super::support::{date_divider, event_item, local_event, read_marker, remote_event, row};

#[test]
fn projection_updates_are_diffed_against_and_replace_the_owned_snapshot() {
    let first = row("first");
    let second = row("second");
    let replacement = row("replacement");
    let mut projection =
        TimelineProjection::new(vec![ConvertedTimelineItem::Virtual(first.clone())]);

    let appended = projection.update(vec![
        ConvertedTimelineItem::Virtual(first.clone()),
        ConvertedTimelineItem::Virtual(second.clone()),
    ]);

    assert_eq!(
        appended,
        vec![TimelineDiff::PushBack {
            value: second.clone(),
        }]
    );
    assert_eq!(projection.items(), &[first, second.clone()]);

    let replaced = projection.update(vec![
        ConvertedTimelineItem::Virtual(replacement.clone()),
        ConvertedTimelineItem::Virtual(second.clone()),
    ]);

    assert_eq!(
        replaced,
        vec![TimelineDiff::Set {
            index: 0,
            value: replacement.clone(),
        }]
    );
    assert_eq!(projection.items(), &[replacement, second]);
}

#[test]
fn projection_hides_local_echo_matching_converted_remote_transaction_id() {
    let pending = local_event("pending", None, "still sending", 900, EventStatus::Sending);
    let matching_local = local_event("matched", None, "sent", 1_000, EventStatus::Sending);
    let mut remote = remote_event("$event", "sent", 1_100);
    remote.remote_transaction_id = Some("matched".to_owned());

    let projection = TimelineProjection::new(vec![
        ConvertedTimelineItem::Event(pending.clone()),
        ConvertedTimelineItem::Event(matching_local),
        ConvertedTimelineItem::Event(remote.clone()),
    ]);

    assert_eq!(
        projection.items(),
        &[event_item(pending.data), event_item(remote.data)]
    );
}

#[test]
fn projection_initial_snapshot_keeps_pending_local_echo_and_drops_remote_duplicate() {
    let pending_local = local_event("pending", None, "still sending", 900, EventStatus::Sending);
    let sent_local = local_event(
        "sent",
        Some("$sent-event"),
        "sent",
        1_000,
        EventStatus::Sent,
    );
    let remote = remote_event("$sent-event", "sent", 1_100);

    let projection = TimelineProjection::new(vec![
        ConvertedTimelineItem::Event(pending_local.clone()),
        ConvertedTimelineItem::Event(sent_local),
        ConvertedTimelineItem::Event(remote.clone()),
    ]);

    assert_eq!(
        projection.items(),
        &[event_item(pending_local.data), event_item(remote.data)]
    );
}

#[test]
fn projection_hides_local_echo_when_remote_echo_arrives_without_unsigned_transaction_id() {
    let sent_local = local_event("txn", Some("$event"), "hello", 1_000, EventStatus::Sent);

    let mut projection = TimelineProjection::new(vec![ConvertedTimelineItem::Event(sent_local)]);

    assert_eq!(projection.items().len(), 1);
    let TimelineItemData::Event { event } = &projection.items()[0] else {
        panic!("expected event");
    };
    assert_eq!(event.event_or_transaction_id, "$event");
    assert_eq!(event.status, EventStatus::Sent);

    let stale_local = local_event("txn", None, "hello", 1_000, EventStatus::Sending);
    let remote = remote_event("$event", "hello", 1_100);
    let _diffs = projection.update(vec![
        ConvertedTimelineItem::Event(stale_local),
        ConvertedTimelineItem::Event(remote.clone()),
    ]);

    assert_eq!(projection.items(), &[event_item(remote.data)]);
}

#[test]
fn projection_restores_local_echo_chronology_from_queue_timestamp() {
    let early = remote_event("$early", "early", 1_000);
    let late = remote_event("$late", "late", 2_000);
    let restored_local = local_event(
        "restored",
        None,
        "restored local",
        1_050,
        EventStatus::Error {
            message: "Message send timed out".to_owned(),
        },
    );

    let projection = TimelineProjection::new(vec![
        ConvertedTimelineItem::Event(early.clone()),
        ConvertedTimelineItem::Event(late.clone()),
        ConvertedTimelineItem::Event(restored_local.clone()),
    ]);

    assert_eq!(
        projection.items(),
        &[
            event_item(early.data),
            event_item(restored_local.data),
            event_item(late.data)
        ]
    );
}

#[test]
fn projection_orders_equal_timestamp_local_echoes_by_id_without_crossing_virtual_items() {
    let divider = date_divider("divider", 0);
    let marker = read_marker("marker");
    let tail = row("tail");
    let early = remote_event("$early", "early", 1_000);
    let late = remote_event("$late", "late", 2_000);
    let tie_b = local_event("tie-b", None, "tie b", 1_500, EventStatus::Sending);
    let trailing = local_event("trailing", None, "trailing", 2_500, EventStatus::Sending);
    let tie_a = local_event("tie-a", None, "tie a", 1_500, EventStatus::Sending);

    let projection = TimelineProjection::new(vec![
        ConvertedTimelineItem::Virtual(divider.clone()),
        ConvertedTimelineItem::Event(early.clone()),
        ConvertedTimelineItem::Virtual(marker.clone()),
        ConvertedTimelineItem::Event(late.clone()),
        ConvertedTimelineItem::Virtual(tail.clone()),
        ConvertedTimelineItem::Event(tie_b.clone()),
        ConvertedTimelineItem::Event(trailing.clone()),
        ConvertedTimelineItem::Event(tie_a.clone()),
    ]);

    assert_eq!(
        projection.items(),
        &[
            divider,
            event_item(early.data),
            marker,
            event_item(tie_a.data),
            event_item(tie_b.data),
            event_item(late.data),
            tail,
            event_item(trailing.data),
        ]
    );
}
