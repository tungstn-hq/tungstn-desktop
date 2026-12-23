//! Typed request policy and static router for desktop integration commands.

use std::sync::Arc;

use tungstn_core::event_bus::GlobalShortcutsStatus;

use crate::command_registry::AcceptAnyArgs;
use crate::error::Result;
use crate::state::AppState;

fn handle_get_global_shortcuts_status(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<GlobalShortcutsStatus> {
    Ok(super::get_global_shortcuts_status(state))
}

async fn handle_configure_global_shortcuts(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<()> {
    super::configure_global_shortcuts(state).await
}

async fn handle_reset_global_shortcuts(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<()> {
    super::reset_global_shortcuts(state).await
}

async fn handle_reload_global_shortcuts(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<()> {
    super::reload_global_shortcuts(state).await
}

async fn handle_record_native_shortcut(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<Option<String>> {
    super::record_native_shortcut(state).await
}

async fn handle_record_global_mouse_shortcut(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<Option<String>> {
    super::record_global_mouse_shortcut(state).await
}

crate::command_registry::declare_mixed_commands! {
    GET_GLOBAL_SHORTCUTS_STATUS {
        visibility: Public,
        id: "get_global_shortcuts_status",
        request: AcceptAnyArgs,
        response: GlobalShortcutsStatus,
        handler: Sync(handle_get_global_shortcuts_status)
    },
    CONFIGURE_GLOBAL_SHORTCUTS {
        visibility: Public,
        id: "configure_global_shortcuts",
        request: AcceptAnyArgs,
        response: (),
        handler: Async(handle_configure_global_shortcuts)
    },
    RESET_GLOBAL_SHORTCUTS {
        visibility: Public,
        id: "reset_global_shortcuts",
        request: AcceptAnyArgs,
        response: (),
        handler: Async(handle_reset_global_shortcuts)
    },
    RELOAD_GLOBAL_SHORTCUTS {
        visibility: Public,
        id: "reload_global_shortcuts",
        request: AcceptAnyArgs,
        response: (),
        handler: Async(handle_reload_global_shortcuts)
    },
    RECORD_NATIVE_SHORTCUT {
        visibility: Public,
        id: "record_native_shortcut",
        request: AcceptAnyArgs,
        response: Option<String>,
        handler: Async(handle_record_native_shortcut)
    },
    RECORD_GLOBAL_MOUSE_SHORTCUT {
        visibility: Public,
        id: "record_global_mouse_shortcut",
        request: AcceptAnyArgs,
        response: Option<String>,
        handler: Async(handle_record_global_mouse_shortcut)
    },
}
