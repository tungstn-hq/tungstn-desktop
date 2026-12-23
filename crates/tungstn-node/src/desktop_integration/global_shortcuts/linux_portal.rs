use std::sync::Arc;

use tokio::sync::broadcast;
use tungstn_core::event_bus::{GlobalShortcutsPortalState, GlobalShortcutsStatus};

use super::runtime::{
    GlobalShortcutCancellation, GlobalShortcutRuntime, ReloadSignal, try_recv_reload_signal,
    wait_for_reload_or_retry_or_shutdown, wait_for_reload_or_shutdown,
};
use super::{RELOAD_CHANNEL_CAPACITY, shortcut_commands};
use crate::state::AppState;

mod bindings;
mod configuration;
mod mouse_backend;
mod portal;
mod session;

use bindings::status_from_bindings;
use mouse_backend::LinuxMouseShortcutBackendStatus;
use session::{SessionExit, run_portal_session};

pub(super) fn start(state: Arc<AppState>) -> GlobalShortcutRuntime {
    GlobalShortcutRuntime::spawn(move |cancellation| run(state, cancellation))
}

async fn run(state: Arc<AppState>, cancellation: GlobalShortcutCancellation) {
    if cancellation.is_cancelled() {
        return;
    }

    let controller = state.global_shortcuts();
    let (reload_tx, _) = broadcast::channel::<()>(RELOAD_CHANNEL_CAPACITY);
    controller.set_reload_sender(Some(reload_tx));
    loop {
        if cancellation.is_cancelled() {
            break;
        }
        let mut reload_rx = controller
            .subscribe_reload()
            .expect("global shortcut reload tx should be installed");
        let commands = match shortcut_commands(&state) {
            Ok(commands) => commands,
            Err(error) => {
                controller.publish_status(GlobalShortcutsStatus {
                    state: GlobalShortcutsPortalState::Error,
                    message: Some(format!("Invalid system shortcut settings: {error}")),
                    version: None,
                    can_configure: false,
                    pending_apply: false,
                    desktop_environment: super::desktop_environment(),
                    shortcuts: Vec::new(),
                });
                if !wait_for_reload_or_shutdown(&mut reload_rx, &cancellation).await {
                    break;
                }
                continue;
            }
        };

        let session_result =
            run_portal_session(state.clone(), commands.clone(), cancellation.clone()).await;
        if cancellation.is_cancelled() {
            controller.set_configure_sender(None);
            break;
        }
        let pending_reload = try_recv_reload_signal(&mut reload_rx);
        match (session_result, pending_reload) {
            (Ok(SessionExit::ShutdownRequested), _) => {
                controller.set_configure_sender(None);
                break;
            }
            (Ok(SessionExit::ReloadRequested), _) => controller.set_configure_sender(None),
            (Ok(SessionExit::Ended) | Err(_), Some(ReloadSignal::Requested)) => {
                controller.set_configure_sender(None);
            }
            (Ok(SessionExit::Ended) | Err(_), Some(ReloadSignal::Closed)) => {
                controller.set_configure_sender(None);
                break;
            }
            (Ok(SessionExit::Ended), None) => {
                controller.set_configure_sender(None);
                controller.publish_status(status_from_bindings(
                    GlobalShortcutsPortalState::Error,
                    Some("Global shortcuts session ended unexpectedly.".to_owned()),
                    None,
                    false,
                    &commands,
                    &[],
                    &LinuxMouseShortcutBackendStatus::default(),
                ));
                if !wait_for_reload_or_retry_or_shutdown(&mut reload_rx, &cancellation).await {
                    break;
                }
            }
            (Err(error), None) => {
                controller.set_configure_sender(None);
                let current = controller.status();
                if !matches!(
                    current.state,
                    GlobalShortcutsPortalState::Unavailable
                        | GlobalShortcutsPortalState::Unsupported
                ) {
                    controller.publish_status(status_from_bindings(
                        GlobalShortcutsPortalState::Error,
                        Some(error.to_string()),
                        None,
                        false,
                        &commands,
                        &[],
                        &LinuxMouseShortcutBackendStatus::default(),
                    ));
                }
                if !wait_for_reload_or_retry_or_shutdown(&mut reload_rx, &cancellation).await {
                    break;
                }
            }
        }
    }
    controller.set_configure_sender(None);
    controller.set_record_sender(None);
    controller.set_reload_sender(None);
}

#[cfg(test)]
mod linux_portal_tests;
