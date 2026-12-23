//! Optional/default, nested DTO, byte/string, and enum wire contracts.

use std::sync::Arc;

use serde_json::Value;

use super::{assert_outcome, command_cases};
use crate::state::AppState;

mod enums;
mod messaging;
mod nested;
mod optional_fields;

pub(super) async fn assert_decodes_to_fixture_outcome(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
) {
    let case = command_cases()
        .into_iter()
        .find(|case| case.command == command)
        .unwrap_or_else(|| panic!("missing Base Rooms fixture for {command}"));
    assert_outcome(state, command, args, &case.outcome).await;
}
