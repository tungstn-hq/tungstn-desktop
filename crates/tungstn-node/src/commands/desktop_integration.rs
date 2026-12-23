//! Desktop shell integration commands.

pub(crate) mod routing;

use tokio::sync::oneshot;
use tungstn_core::event_bus::GlobalShortcutsStatus;

use crate::desktop_integration;
use crate::desktop_integration::{GlobalShortcutsConfigureAction, GlobalShortcutsConfigureRequest};
use crate::error::{CommandError, ErrorKind, Result};
use crate::state::AppState;

fn get_global_shortcuts_status(state: &AppState) -> GlobalShortcutsStatus {
    state.global_shortcuts().status()
}

async fn configure_global_shortcuts(state: &AppState) -> Result<()> {
    send_global_shortcuts_configure_request(state, GlobalShortcutsConfigureAction::Apply).await
}

async fn reset_global_shortcuts(state: &AppState) -> Result<()> {
    send_global_shortcuts_configure_request(state, GlobalShortcutsConfigureAction::Reset).await
}

async fn send_global_shortcuts_configure_request(
    state: &AppState,
    action: GlobalShortcutsConfigureAction,
) -> Result<()> {
    let Some(tx) = state.global_shortcuts().configure_sender() else {
        return Err(CommandError::new(
            ErrorKind::Other,
            "System-global shortcut configuration is not available.",
        ));
    };

    let (reply_tx, reply_rx) = oneshot::channel();
    tx.send(GlobalShortcutsConfigureRequest { action, reply_tx })
        .await
        .map_err(|_| CommandError::new(ErrorKind::Other, "Global shortcut integration stopped."))?;

    reply_rx
        .await
        .map_err(|_| CommandError::new(ErrorKind::Other, "Global shortcut integration stopped."))?
        .map_err(CommandError::from)
}

#[expect(
    clippy::unused_async,
    reason = "command handlers keep a uniform async signature for dispatcher registration"
)]
async fn reload_global_shortcuts(state: &AppState) -> Result<()> {
    let Some(tx) = state.global_shortcuts().reload_sender() else {
        if desktop_integration::refresh_global_shortcuts_status(state) {
            return Ok(());
        }
        return Ok(());
    };

    tx.send(())
        .map(|_| ())
        .map_err(|_| CommandError::new(ErrorKind::Other, "Global shortcut integration stopped."))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
async fn record_native_shortcut(state: &AppState) -> Result<Option<String>> {
    record_shortcut_with_native_helper(
        state,
        "Tungstn System Helper stopped before recording a shortcut.",
        "Native shortcut recorder failed",
    )
    .await
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
async fn record_global_mouse_shortcut(state: &AppState) -> Result<Option<String>> {
    record_shortcut_with_native_helper(
        state,
        "Tungstn System Helper stopped before recording a mouse shortcut.",
        "Mouse shortcut recorder failed",
    )
    .await
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
async fn record_shortcut_with_native_helper(
    state: &AppState,
    stopped_message: &'static str,
    failure_prefix: &'static str,
) -> Result<Option<String>> {
    let Some(tx) = state.global_shortcuts().record_sender() else {
        return Err(CommandError::new(
            ErrorKind::Other,
            "Tungstn System Helper is not running.",
        ));
    };
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    tx.try_send(reply_tx).map_err(|_| {
        CommandError::new(ErrorKind::Other, "Native shortcut recorder is unavailable.")
    })?;
    reply_rx
        .await
        .map_err(|_| CommandError::new(ErrorKind::Other, stopped_message))?
        .map_err(|error| CommandError::new(ErrorKind::Other, format!("{failure_prefix}: {error}")))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
#[expect(
    clippy::unused_async,
    reason = "the unsupported-platform stub must match the asynchronous native command contract"
)]
async fn record_native_shortcut(_state: &AppState) -> Result<Option<String>> {
    Err(CommandError::new(
        ErrorKind::Other,
        "Native shortcut recording is not available on this platform.",
    ))
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
#[expect(
    clippy::unused_async,
    reason = "the unsupported-platform stub must match the asynchronous mouse command contract"
)]
async fn record_global_mouse_shortcut(_state: &AppState) -> Result<Option<String>> {
    Ok(None)
}
