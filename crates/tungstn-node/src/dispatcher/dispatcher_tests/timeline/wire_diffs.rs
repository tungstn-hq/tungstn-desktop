use serde_json::{Value, json};
use tungstn_core::timeline::{TimelineDiff, TimelineItemData};

fn timeline_start_item() -> TimelineItemData {
    TimelineItemData::TimelineStart {
        timeline_item_id: "timeline-start".to_owned(),
    }
}

fn expected_timeline_start_item() -> Value {
    json!({
        "type": "TimelineStart",
        "timeline_item_id": "timeline-start"
    })
}

#[test]
fn every_timeline_diff_variant_preserves_internal_tagging() {
    let item = timeline_start_item();
    let expected_item = expected_timeline_start_item();
    let cases = vec![
        (
            TimelineDiff::Append {
                values: vec![item.clone()],
            },
            json!({ "op": "Append", "values": [expected_item] }),
        ),
        (TimelineDiff::Clear, json!({ "op": "Clear" })),
        (
            TimelineDiff::Insert {
                index: 2,
                value: item.clone(),
            },
            json!({ "op": "Insert", "index": 2, "value": expected_item }),
        ),
        (
            TimelineDiff::Set {
                index: 3,
                value: item.clone(),
            },
            json!({ "op": "Set", "index": 3, "value": expected_item }),
        ),
        (
            TimelineDiff::Remove { index: 4 },
            json!({ "op": "Remove", "index": 4 }),
        ),
        (
            TimelineDiff::PushBack {
                value: item.clone(),
            },
            json!({ "op": "PushBack", "value": expected_item }),
        ),
        (
            TimelineDiff::PushFront {
                value: item.clone(),
            },
            json!({ "op": "PushFront", "value": expected_item }),
        ),
        (TimelineDiff::PopBack, json!({ "op": "PopBack" })),
        (TimelineDiff::PopFront, json!({ "op": "PopFront" })),
        (
            TimelineDiff::Truncate { length: 5 },
            json!({ "op": "Truncate", "length": 5 }),
        ),
        (
            TimelineDiff::Reset { values: vec![item] },
            json!({ "op": "Reset", "values": [expected_item] }),
        ),
    ];

    for (diff, expected) in cases {
        let serialized = serde_json::to_value(&diff).expect("timeline diff should serialize");
        assert_eq!(serialized, expected);

        let deserialized: TimelineDiff =
            serde_json::from_value(serialized).expect("timeline diff should deserialize");
        assert_eq!(deserialized, diff);
    }
}
