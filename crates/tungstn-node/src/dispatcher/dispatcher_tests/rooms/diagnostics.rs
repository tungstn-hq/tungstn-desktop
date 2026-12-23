use std::sync::Arc;

use serde_json::{Value, json};

use super::assert_invalid_arguments;
use crate::state::AppState;

mod arity_core;
mod arity_settings;
mod fields_core;
mod fields_settings;
mod scalar;

pub(super) async fn assert_missing_and_type(
    state: &Arc<AppState>,
    command: &str,
    missing: Value,
    missing_field: &str,
    wrong_type: Value,
    type_diagnostic: &str,
) {
    assert_invalid_arguments(
        state,
        command,
        missing,
        &format!("Invalid arguments: missing field `{missing_field}`"),
    )
    .await;
    assert_invalid_arguments(
        state,
        command,
        wrong_type,
        &format!("Invalid arguments: {type_diagnostic}"),
    )
    .await;
}

pub(super) async fn assert_arity_bounds(
    state: &Arc<AppState>,
    command: &str,
    under: Value,
    concrete_name: &str,
    total_fields: usize,
    mut max: Value,
) {
    let under_len = under
        .as_array()
        .expect("under-length fixture should be an array")
        .len();
    let element_word = if total_fields == 1 {
        "element"
    } else {
        "elements"
    };
    assert_invalid_arguments(
        state,
        command,
        under,
        &format!(
            "Invalid arguments: invalid length {under_len}, expected struct {concrete_name} with {total_fields} {element_word}"
        ),
    )
    .await;

    let max = max
        .as_array_mut()
        .expect("maximum-length fixture should be an array");
    max.push(json!("extra"));
    let over_len = max.len();
    assert_invalid_arguments(
        state,
        command,
        Value::Array(max.clone()),
        &format!("Invalid arguments: invalid length {over_len}, expected fewer elements in array"),
    )
    .await;
}
