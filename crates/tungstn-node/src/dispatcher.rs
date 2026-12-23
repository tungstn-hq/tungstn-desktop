//! Command dispatcher: routes a command name + args JSON to the right handler.
//!
//! Args objects use camelCase keys to match the existing TypeScript call sites.

use std::sync::Arc;

use serde_json::Value;

use crate::command_catalog::{CORE_COMMAND_IDS, PRIVATE_COMMAND_IDS};
use crate::commands::{
    auth, desktop_integration, ignored_users, media, notifications, preferences, profile, rooms,
    search, spaces, sync, verification, voip,
};
use crate::error::{CommandError, Result};
use crate::state::AppState;

pub async fn dispatch(state: &Arc<AppState>, command: &str, args: Value) -> Result<Value> {
    if !CORE_COMMAND_IDS.contains(&command) && !PRIVATE_COMMAND_IDS.contains(&command) {
        return Err(CommandError::invalid_arguments(format!(
            "Unknown command: {command}"
        )));
    }
    if auth::routing::owns(command) {
        return auth::routing::dispatch(state, command, args).await;
    }
    if preferences::routing::owns(command) {
        return preferences::routing::dispatch(state.app.preferences().as_ref(), command, args);
    }
    if sync::routing::owns(command) {
        return sync::routing::dispatch(state, command, args);
    }
    if notifications::routing::owns(command) {
        return notifications::routing::dispatch(state, command, args).await;
    }
    if ignored_users::routing::owns(command) {
        return ignored_users::routing::dispatch(state, command, args).await;
    }
    if search::routing::owns(command) {
        return search::routing::dispatch(state, command, args).await;
    }
    if media::routing::owns(command) {
        return media::routing::dispatch(state, command, args).await;
    }
    if desktop_integration::routing::owns(command) {
        return desktop_integration::routing::dispatch(state, command, args).await;
    }
    if voip::routing::owns(command) {
        return voip::routing::dispatch(state, command, args).await;
    }
    if spaces::routing::owns(command) {
        return spaces::routing::dispatch(state, command, args).await;
    }
    if profile::routing::owns(command) {
        return profile::routing::dispatch(state, command, args).await;
    }
    if verification::routing::owns(command) {
        return verification::routing::dispatch(state, command, args).await;
    }
    if rooms::routing::owns(command) {
        return rooms::routing::dispatch(state, command, args).await;
    }

    Err(CommandError::invalid_arguments(format!(
        "Unknown command: {command}"
    )))
}

#[cfg(test)]
mod dispatcher_tests;
