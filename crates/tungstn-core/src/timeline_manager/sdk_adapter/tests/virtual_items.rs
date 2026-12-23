//! Virtual timeline item conversion contracts.

use matrix_sdk::ruma::{MilliSecondsSinceUnixEpoch, UInt};
use matrix_sdk_ui::timeline::VirtualTimelineItem;

use crate::timeline::TimelineItemData;

use super::super::{bridge_timeline_item_id, convert_sdk_virtual_item, timeline_item_id_scope};

#[test]
fn bridge_ids_are_scoped_to_the_timeline_instance() {
    let primary_scope = timeline_item_id_scope("client", "!primary:example.org", 7);
    let secondary_scope = timeline_item_id_scope("client", "!secondary:example.org", 8);

    assert_eq!(
        bridge_timeline_item_id(&primary_scope, "0"),
        "client:!primary:example.org:7:0"
    );
    assert_ne!(
        bridge_timeline_item_id(&primary_scope, "0"),
        bridge_timeline_item_id(&secondary_scope, "0")
    );
    assert_ne!(
        bridge_timeline_item_id(&primary_scope, "__read_marker"),
        bridge_timeline_item_id(&secondary_scope, "__read_marker")
    );
}

#[test]
fn date_divider_preserves_the_sdk_timestamp_and_bridge_identity() {
    let timestamp = 1_720_123_456_789_u64;
    let sdk_timestamp =
        MilliSecondsSinceUnixEpoch(UInt::try_from(timestamp).expect("timestamp fits UInt"));

    assert_eq!(
        convert_sdk_virtual_item(
            "scope:date-divider".to_owned(),
            &VirtualTimelineItem::DateDivider(sdk_timestamp),
        ),
        TimelineItemData::DateDivider {
            timeline_item_id: "scope:date-divider".to_owned(),
            timestamp,
        }
    );
}

#[test]
fn read_marker_preserves_the_bridge_identity() {
    assert_eq!(
        convert_sdk_virtual_item(
            "scope:read-marker".to_owned(),
            &VirtualTimelineItem::ReadMarker,
        ),
        TimelineItemData::ReadMarker {
            timeline_item_id: "scope:read-marker".to_owned(),
        }
    );
}

#[test]
fn timeline_start_preserves_the_bridge_identity() {
    assert_eq!(
        convert_sdk_virtual_item(
            "scope:timeline-start".to_owned(),
            &VirtualTimelineItem::TimelineStart,
        ),
        TimelineItemData::TimelineStart {
            timeline_item_id: "scope:timeline-start".to_owned(),
        }
    );
}
