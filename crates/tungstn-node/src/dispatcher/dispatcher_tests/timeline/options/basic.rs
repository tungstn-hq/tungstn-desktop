use serde_json::json;

use super::super::{OPEN_ROOM_TIMELINE_AROUND_EVENT, assert_invalid_arguments, test_state};
use super::assert_decodes_to_fixture_outcome;

#[tokio::test]
async fn context_count_preserves_map_default_u16_bounds_and_required_positional_slot() {
    let (state, data_dir) = test_state("timeline-context-count-options");

    for args in [
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventId": "$event:example.org"
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventId": "$event:example.org",
            "numContextEvents": null
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventId": "$event:example.org",
            "numContextEvents": 0
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventId": "$event:example.org",
            "numContextEvents": 65_535
        }),
        json!({
            "clientId": "missing-client",
            "roomId": "!room:example.org",
            "eventId": "$event:example.org",
            "num_context_events": false
        }),
        json!([
            "missing-client",
            "!room:example.org",
            "$event:example.org",
            null
        ]),
        json!([
            "missing-client",
            "!room:example.org",
            "$event:example.org",
            0
        ]),
        json!([
            "missing-client",
            "!room:example.org",
            "$event:example.org",
            65_535
        ]),
    ] {
        assert_decodes_to_fixture_outcome(&state, OPEN_ROOM_TIMELINE_AROUND_EVENT, args).await;
    }

    for (value, expected_message) in [
        (
            json!(-1),
            "Invalid arguments: invalid value: integer `-1`, expected u16",
        ),
        (
            json!(65_536),
            "Invalid arguments: invalid value: integer `65536`, expected u16",
        ),
        (
            json!("20"),
            "Invalid arguments: invalid type: string \"20\", expected u16",
        ),
    ] {
        assert_invalid_arguments(
            &state,
            OPEN_ROOM_TIMELINE_AROUND_EVENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": "$event:example.org",
                "numContextEvents": value
            }),
            expected_message,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
