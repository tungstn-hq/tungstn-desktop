use serde_json::{Value, json};

use super::{
    CLOSE_ROOM_TIMELINE, FETCH_REPLY_DETAILS, GET_ROOM_MEMBERS, GET_ROOM_VOICE_PARTICIPANTS,
    OPEN_ROOM_TIMELINE, OPEN_ROOM_TIMELINE_AROUND_EVENT, PAGINATE_BACKWARD, PAGINATE_FORWARD,
    SEND_FULLY_READ_MARKER, SEND_TYPING_NOTICE, TOGGLE_REACTION, UNSUBSCRIBE,
    assert_invalid_arguments, test_state,
};

const TIMELINE_COMMANDS: [&str; 12] = [
    FETCH_REPLY_DETAILS,
    OPEN_ROOM_TIMELINE,
    OPEN_ROOM_TIMELINE_AROUND_EVENT,
    CLOSE_ROOM_TIMELINE,
    UNSUBSCRIBE,
    PAGINATE_BACKWARD,
    PAGINATE_FORWARD,
    TOGGLE_REACTION,
    SEND_TYPING_NOTICE,
    SEND_FULLY_READ_MARKER,
    GET_ROOM_MEMBERS,
    GET_ROOM_VOICE_PARTICIPANTS,
];

struct PositionalLayout {
    command: &'static str,
    full_args: Value,
    min_arity: usize,
    max_arity: usize,
}

fn positional_layouts() -> Vec<PositionalLayout> {
    vec![
        PositionalLayout {
            command: FETCH_REPLY_DETAILS,
            full_args: json!([
                "missing-client",
                "!room:example.org",
                "$replying:example.org"
            ]),
            min_arity: 3,
            max_arity: 3,
        },
        PositionalLayout {
            command: OPEN_ROOM_TIMELINE,
            full_args: json!(["missing-client", "!room:example.org", "$saved"]),
            min_arity: 2,
            max_arity: 3,
        },
        PositionalLayout {
            command: OPEN_ROOM_TIMELINE_AROUND_EVENT,
            full_args: json!([
                "missing-client",
                "!room:example.org",
                "$event:example.org",
                20
            ]),
            min_arity: 4,
            max_arity: 4,
        },
        PositionalLayout {
            command: UNSUBSCRIBE,
            full_args: json!(["00000000-0000-0000-0000-000000000000"]),
            min_arity: 1,
            max_arity: 1,
        },
        PositionalLayout {
            command: PAGINATE_BACKWARD,
            full_args: json!([
                "missing-client",
                "!room:example.org",
                {
                    "limit": 20,
                    "requestId": "request-1",
                    "reason": "Wheel"
                }
            ]),
            min_arity: 3,
            max_arity: 3,
        },
        PositionalLayout {
            command: TOGGLE_REACTION,
            full_args: json!([
                "missing-client",
                "!room:example.org",
                "$event:example.org",
                "👍",
                null
            ]),
            min_arity: 4,
            max_arity: 5,
        },
        PositionalLayout {
            command: SEND_TYPING_NOTICE,
            full_args: json!(["missing-client", "!room:example.org", true]),
            min_arity: 3,
            max_arity: 3,
        },
        PositionalLayout {
            command: SEND_FULLY_READ_MARKER,
            full_args: json!(["missing-client", "!room:example.org", "$event:example.org"]),
            min_arity: 3,
            max_arity: 3,
        },
    ]
}

#[tokio::test]
async fn anonymous_requests_preserve_top_level_scalar_diagnostics() {
    let (state, data_dir) = test_state("timeline-scalar-contract");

    for command in TIMELINE_COMMANDS {
        for (args, expected_message) in [
            (
                Value::Null,
                "Invalid arguments: invalid type: null, expected struct A",
            ),
            (
                json!(true),
                "Invalid arguments: invalid type: boolean `true`, expected struct A",
            ),
            (
                json!(42),
                "Invalid arguments: invalid type: integer `42`, expected struct A",
            ),
            (
                json!("ignored"),
                "Invalid arguments: invalid type: string \"ignored\", expected struct A",
            ),
        ] {
            assert_invalid_arguments(&state, command, args, expected_message).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn required_camel_case_fields_preserve_missing_diagnostics() {
    let (state, data_dir) = test_state("timeline-missing-field-contract");

    for (command, args, expected_message) in [
        (
            FETCH_REPLY_DETAILS,
            json!({ "clientId": "missing-client", "roomId": "!room:example.org" }),
            "Invalid arguments: missing field `replyingEventId`",
        ),
        (
            OPEN_ROOM_TIMELINE_AROUND_EVENT,
            json!({ "clientId": "missing-client", "roomId": "!room:example.org" }),
            "Invalid arguments: missing field `eventId`",
        ),
        (
            UNSUBSCRIBE,
            json!({}),
            "Invalid arguments: missing field `subscriptionId`",
        ),
        (
            TOGGLE_REACTION,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": "$event:example.org"
            }),
            "Invalid arguments: missing field `key`",
        ),
        (
            SEND_TYPING_NOTICE,
            json!({ "clientId": "missing-client", "roomId": "!room:example.org" }),
            "Invalid arguments: missing field `typing`",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn required_fields_preserve_type_and_unsigned_integer_diagnostics() {
    let (state, data_dir) = test_state("timeline-field-type-contract");

    for (command, args, expected_message) in [
        (
            FETCH_REPLY_DETAILS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "replyingEventId": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            OPEN_ROOM_TIMELINE_AROUND_EVENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            UNSUBSCRIBE,
            json!({ "subscriptionId": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            TOGGLE_REACTION,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "eventId": "$event:example.org",
                "key": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            SEND_TYPING_NOTICE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "typing": 1
            }),
            "Invalid arguments: invalid type: integer `1`, expected a boolean",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn snake_case_lookalikes_remain_ignored_for_required_renamed_fields() {
    let (state, data_dir) = test_state("timeline-snake-case-contract");

    for (command, args, expected_message) in [
        (
            FETCH_REPLY_DETAILS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "replying_event_id": false
            }),
            "Invalid arguments: missing field `replyingEventId`",
        ),
        (
            OPEN_ROOM_TIMELINE_AROUND_EVENT,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "event_id": false
            }),
            "Invalid arguments: missing field `eventId`",
        ),
        (
            UNSUBSCRIBE,
            json!({ "subscription_id": false }),
            "Invalid arguments: missing field `subscriptionId`",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn every_distinct_positional_layout_preserves_under_and_over_bounds() {
    let (state, data_dir) = test_state("timeline-positional-bounds-contract");
    let layouts = positional_layouts();
    assert_eq!(
        layouts.len(),
        8,
        "every distinct Timeline layout needs bounds"
    );

    for layout in layouts {
        let full_args = layout
            .full_args
            .as_array()
            .expect("layout fixture should be positional");
        assert_eq!(full_args.len(), layout.max_arity, "{}", layout.command);

        let underlength = full_args[..layout.min_arity - 1].to_vec();
        let suffix = if layout.max_arity == 1 {
            "element"
        } else {
            "elements"
        };
        assert_invalid_arguments(
            &state,
            layout.command,
            Value::Array(underlength),
            &format!(
                "Invalid arguments: invalid length {}, expected struct A with {} {suffix}",
                layout.min_arity - 1,
                layout.max_arity
            ),
        )
        .await;

        let mut overlength = full_args.clone();
        overlength.push(json!("extra"));
        assert_invalid_arguments(
            &state,
            layout.command,
            Value::Array(overlength),
            &format!(
                "Invalid arguments: invalid length {}, expected fewer elements in array",
                layout.max_arity + 1
            ),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
