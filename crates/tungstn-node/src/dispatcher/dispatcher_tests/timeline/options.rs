use serde_json::{Value, json};

use super::{
    PAGINATE_BACKWARD, PAGINATE_FORWARD, assert_invalid_arguments, assert_outcome, command_cases,
    test_state,
};
use crate::state::AppState;

mod basic;

async fn assert_decodes_to_fixture_outcome(
    state: &std::sync::Arc<AppState>,
    command: &str,
    args: Value,
) {
    let case = command_cases()
        .into_iter()
        .find(|case| case.command == command)
        .unwrap_or_else(|| panic!("missing Timeline fixture for {command}"));
    assert_outcome(state, command, args, &case.outcome).await;
}

fn pagination_options(limit: Value, reason: &str) -> Value {
    json!({
        "limit": limit,
        "requestId": "request-1",
        "reason": reason
    })
}

fn pagination_args(options: Value) -> Value {
    json!({
        "clientId": "missing-client",
        "roomId": "!room:example.org",
        "options": options
    })
}

#[tokio::test]
async fn pagination_outer_option_preserves_map_omission_and_required_positional_slot() {
    let (state, data_dir) = test_state("timeline-pagination-outer-options");

    for command in [PAGINATE_BACKWARD, PAGINATE_FORWARD] {
        for args in [
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            }),
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "options": null
            }),
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "options": pagination_options(json!(20), "Wheel")
            }),
            json!(["missing-client", "!room:example.org", null]),
            json!([
                "missing-client",
                "!room:example.org",
                pagination_options(json!(20), "Wheel")
            ]),
        ] {
            assert_decodes_to_fixture_outcome(&state, command, args).await;
        }

        assert_invalid_arguments(
            &state,
            command,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "options": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected struct TimelinePaginationOptions",
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn pagination_limit_preserves_default_null_and_u16_boundaries() {
    let (state, data_dir) = test_state("timeline-pagination-limit-options");

    for options in [
        json!({ "requestId": "request-1", "reason": "Wheel" }),
        pagination_options(Value::Null, "Wheel"),
        pagination_options(json!(0), "Wheel"),
        pagination_options(json!(65_535), "Wheel"),
        json!([null, "request-1", "Wheel"]),
        json!([65_535, "request-1", "Wheel"]),
        json!({
            "requestId": "request-1",
            "reason": "Wheel",
            "unknownField": true
        }),
    ] {
        assert_decodes_to_fixture_outcome(&state, PAGINATE_BACKWARD, pagination_args(options))
            .await;
    }

    for (limit, expected_message) in [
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
            PAGINATE_BACKWARD,
            pagination_args(pagination_options(limit, "Wheel")),
            expected_message,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn pagination_reason_preserves_every_legacy_variant_spelling() {
    let (state, data_dir) = test_state("timeline-pagination-reason-options");

    for command in [PAGINATE_BACKWARD, PAGINATE_FORWARD] {
        for reason in [
            "Wheel",
            "ScrollbarRelease",
            "ScrollbarPrefetch",
            "Jump",
            "ViewportFill",
        ] {
            assert_decodes_to_fixture_outcome(
                &state,
                command,
                pagination_args(pagination_options(json!(20), reason)),
            )
            .await;
        }
    }

    assert_invalid_arguments(
        &state,
        PAGINATE_BACKWARD,
        pagination_args(pagination_options(json!(20), "wheel")),
        "Invalid arguments: unknown variant `wheel`, expected one of `Wheel`, `ScrollbarRelease`, `ScrollbarPrefetch`, `Jump`, `ViewportFill`",
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn pagination_nested_fields_preserve_camel_case_and_type_diagnostics() {
    let (state, data_dir) = test_state("timeline-pagination-field-options");

    for (options, expected_message) in [
        (
            json!({ "limit": 20, "reason": "Wheel" }),
            "Invalid arguments: missing field `requestId`",
        ),
        (
            json!({ "limit": 20, "request_id": false, "reason": "Wheel" }),
            "Invalid arguments: missing field `requestId`",
        ),
        (
            json!({ "limit": 20, "requestId": 42, "reason": "Wheel" }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            json!({ "limit": 20, "requestId": "request-1" }),
            "Invalid arguments: missing field `reason`",
        ),
    ] {
        assert_invalid_arguments(
            &state,
            PAGINATE_BACKWARD,
            pagination_args(options),
            expected_message,
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}
