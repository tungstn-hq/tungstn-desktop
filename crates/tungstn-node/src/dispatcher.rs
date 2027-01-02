//! Command dispatcher: routes a command name + args JSON to the right handler.
//!
//! Args objects use camelCase keys to match the existing TypeScript call sites.

use std::sync::Arc;

use serde_json::Value;

use crate::command_catalog::{CORE_COMMAND_IDS, PRIVATE_COMMAND_IDS};
use crate::command_registry::{DispatchFuture, unknown_command};
use crate::commands::{
    auth, desktop_integration, ignored_users, media, notifications, preferences, profile, rooms,
    search, spaces, sync, verification, voip,
};
use crate::state::AppState;

pub(crate) fn dispatch<'a>(
    state: &'a Arc<AppState>,
    command: &'a str,
    args: Value,
) -> DispatchFuture<'a> {
    if !CORE_COMMAND_IDS.contains(&command) && !PRIVATE_COMMAND_IDS.contains(&command) {
        return unknown_command(command);
    }
    if auth::routing::owns(command) {
        return auth::routing::dispatch(state, command, args);
    }
    if preferences::routing::owns(command) {
        return Box::pin(async move {
            preferences::routing::dispatch(state.app.preferences().as_ref(), command, args)
        });
    }
    if sync::routing::owns(command) {
        return Box::pin(async move { sync::routing::dispatch(state, command, args) });
    }
    if notifications::routing::owns(command) {
        return notifications::routing::dispatch(state, command, args);
    }
    if ignored_users::routing::owns(command) {
        return ignored_users::routing::dispatch(state, command, args);
    }
    if search::routing::owns(command) {
        return search::routing::dispatch(state, command, args);
    }
    if media::routing::owns(command) {
        return media::routing::dispatch(state, command, args);
    }
    if desktop_integration::routing::owns(command) {
        return desktop_integration::routing::dispatch(state, command, args);
    }
    if voip::routing::owns(command) {
        return voip::routing::dispatch(state, command, args);
    }
    if spaces::routing::owns(command) {
        return spaces::routing::dispatch(state, command, args);
    }
    if profile::routing::owns(command) {
        return profile::routing::dispatch(state, command, args);
    }
    if verification::routing::owns(command) {
        return verification::routing::dispatch(state, command, args);
    }
    if rooms::routing::owns(command) {
        return rooms::routing::dispatch(state, command, args);
    }

    unknown_command(command)
}

#[cfg(test)]
mod dispatcher_tests;
