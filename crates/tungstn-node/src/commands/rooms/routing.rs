//! Typed wire contracts and static router for room commands.

mod access;
mod discovery;
mod emoticons;
mod handlers;
mod integrations;
mod lifecycle;
mod messaging;
mod moderation;
mod overview;
mod requests;
mod soundboard;
mod timeline;

#[cfg(test)]
pub(crate) use lifecycle::SET_ROOM_AVATAR_FILE;

use std::sync::Arc;

use serde_json::Value;

use crate::command_registry::{CommandSpec, CommandSpecSlice, collect_command_specs};
use crate::error::{CommandError, Result};
use crate::state::AppState;

const COMMAND_COUNT: usize = overview::COMMAND_SPECS.len()
    + messaging::COMMAND_SPECS.len()
    + moderation::COMMAND_SPECS.len()
    + lifecycle::COMMAND_SPECS.len()
    + access::COMMAND_SPECS.len()
    + integrations::COMMAND_SPECS.len()
    + discovery::COMMAND_SPECS.len()
    + timeline::COMMAND_SPECS.len()
    + emoticons::COMMAND_SPECS.len()
    + soundboard::COMMAND_SPECS.len();
const COMMAND_SPEC_ARRAY: [CommandSpec; COMMAND_COUNT] = collect_command_specs(&[
    CommandSpecSlice::all(overview::COMMAND_SPECS),
    CommandSpecSlice::all(messaging::COMMAND_SPECS),
    CommandSpecSlice::all(moderation::COMMAND_SPECS),
    CommandSpecSlice::all(lifecycle::COMMAND_SPECS),
    CommandSpecSlice::all(access::COMMAND_SPECS),
    CommandSpecSlice::all(integrations::COMMAND_SPECS),
    CommandSpecSlice::all(discovery::COMMAND_SPECS),
    CommandSpecSlice::all(timeline::COMMAND_SPECS),
    CommandSpecSlice::all(emoticons::COMMAND_SPECS),
    CommandSpecSlice::all(soundboard::COMMAND_SPECS),
]);

pub(crate) const COMMAND_SPECS: &[CommandSpec] = &COMMAND_SPEC_ARRAY;

pub(crate) fn owns(command: &str) -> bool {
    COMMAND_SPECS.iter().any(|spec| spec.id == command)
}

pub(crate) async fn dispatch(state: &Arc<AppState>, command: &str, args: Value) -> Result<Value> {
    if overview::owns(command) {
        return overview::dispatch(state, command, args).await;
    }
    if messaging::owns(command) {
        return messaging::dispatch(state, command, args).await;
    }
    if moderation::owns(command) {
        return moderation::dispatch(state, command, args).await;
    }
    if lifecycle::owns(command) {
        return lifecycle::dispatch(state, command, args).await;
    }
    if access::owns(command) {
        return access::dispatch(state, command, args).await;
    }
    if integrations::owns(command) {
        return integrations::dispatch(state, command, args).await;
    }
    if discovery::owns(command) {
        return discovery::dispatch(state, command, args).await;
    }
    if timeline::owns(command) {
        return timeline::dispatch(state, command, args).await;
    }
    if emoticons::owns(command) {
        return emoticons::dispatch(state, command, args).await;
    }
    if soundboard::owns(command) {
        return soundboard::dispatch(state, command, args).await;
    }

    Err(CommandError::invalid_arguments(format!(
        "Unknown command: {command}"
    )))
}
