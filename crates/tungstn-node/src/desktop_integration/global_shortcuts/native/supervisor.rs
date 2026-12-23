use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{broadcast, mpsc};
use tungstn_core::event_bus::{GlobalShortcutsPortalState, GlobalShortcutsStatus};

use super::super::RELOAD_CHANNEL_CAPACITY;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use super::super::runtime::GlobalShortcutRuntime;
use super::super::runtime::{
    GlobalShortcutCancellation, ReloadSignal, recv_reload_signal,
    wait_for_reload_or_retry_or_shutdown, wait_for_reload_or_shutdown,
};
use super::{
    NativeShortcutBackend, NativeShortcutBackendHandle, NativeShortcutFinished,
    NativeShortcutRecordRequest, NativeShortcutRuntime, NativeShortcutStop,
    native_global_shortcuts_enabled, native_state, set_disabled_status, shortcut_commands,
    status_from_native_bindings,
};
use crate::state::AppState;

const RELOAD_STOP_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn start<B>(state: Arc<AppState>, backend: B) -> GlobalShortcutRuntime
where
    B: NativeShortcutBackend,
{
    GlobalShortcutRuntime::spawn(move |cancellation| run(state, backend, cancellation))
}

async fn run<B>(state: Arc<AppState>, mut backend: B, cancellation: GlobalShortcutCancellation)
where
    B: NativeShortcutBackend,
{
    if cancellation.is_cancelled() {
        return;
    }

    let (reload_tx, _) = broadcast::channel::<()>(RELOAD_CHANNEL_CAPACITY);
    state.global_shortcuts().set_reload_sender(Some(reload_tx));

    loop {
        if cancellation.is_cancelled() {
            break;
        }
        state.global_shortcuts().set_record_sender(None);
        let mut reload_rx = state
            .global_shortcuts()
            .subscribe_reload()
            .expect("global shortcut reload tx should be installed");
        let commands = match shortcut_commands(&state) {
            Ok(commands) => commands,
            Err(error) => {
                state
                    .global_shortcuts()
                    .publish_status(GlobalShortcutsStatus {
                        state: GlobalShortcutsPortalState::Error,
                        message: Some(format!("Invalid system shortcut settings: {error}")),
                        version: None,
                        can_configure: false,
                        pending_apply: false,
                        desktop_environment: None,
                        shortcuts: Vec::new(),
                    });
                if !wait_for_reload_or_shutdown(&mut reload_rx, &cancellation).await {
                    break;
                }
                continue;
            }
        };

        if !native_global_shortcuts_enabled(&state) {
            set_disabled_status(&state, &commands);
            if !wait_for_reload_or_shutdown(&mut reload_rx, &cancellation).await {
                break;
            }
            continue;
        }

        let shortcut_set = B::shortcut_set(&commands);
        let runtime = NativeShortcutRuntime::new(state.clone(), shortcut_set);
        let (record_tx, record_rx) = mpsc::channel::<NativeShortcutRecordRequest>(4);
        let handle = match backend.start(runtime, record_rx) {
            Ok(handle) => handle,
            Err(error) => {
                state.global_shortcuts().set_record_sender(None);
                tracing::warn!(
                    backend = B::backend_name(),
                    error = %error,
                    "native global shortcut backend failed to start"
                );
                state
                    .global_shortcuts()
                    .publish_status(status_from_native_bindings(
                        B::start_error_state(&error),
                        Some(format!("{} failed to start: {error}", B::backend_name())),
                        &commands,
                        &B::shortcut_set(&commands).statuses,
                    ));
                if !wait_for_reload_or_retry_or_shutdown(&mut reload_rx, &cancellation).await {
                    break;
                }
                continue;
            }
        };
        if cancellation.is_cancelled() {
            let (stop, finished_rx) = handle.into_parts();
            stop_backend(&state, stop, finished_rx).await;
            break;
        }
        let shortcut_set = B::shortcut_set(&commands);
        let status = native_state(&shortcut_set.statuses);
        state.global_shortcuts().set_record_sender(Some(record_tx));
        state
            .global_shortcuts()
            .publish_status(status_from_native_bindings(
                status,
                Some(format!(
                    "{} is listening for system shortcuts.",
                    B::backend_name()
                )),
                &commands,
                &shortcut_set.statuses,
            ));

        let NativeShortcutBackendHandle {
            stop,
            mut finished_rx,
        } = handle;
        tokio::select! {
            biased;
            () = cancellation.cancelled() => {
                stop_backend(&state, stop, finished_rx).await;
                break;
            }
            result = &mut finished_rx => {
                state.global_shortcuts().set_record_sender(None);
                let message = match result {
                    Ok(Ok(())) => format!("{} stopped.", B::backend_name()),
                    Ok(Err(error)) => format!("{} stopped with an error: {error}", B::backend_name()),
                    Err(_) => format!("{} stopped before reporting a result.", B::backend_name()),
                };
                state.global_shortcuts().publish_status(status_from_native_bindings(
                    GlobalShortcutsPortalState::Error,
                    Some(message),
                    &commands,
                    &B::shortcut_set(&commands).statuses,
                ));
                if !wait_for_reload_or_retry_or_shutdown(&mut reload_rx, &cancellation).await {
                    break;
                }
            }
            reload = recv_reload_signal(&mut reload_rx) => {
                stop_backend(&state, stop, finished_rx).await;
                if matches!(reload, ReloadSignal::Closed) {
                    break;
                }
            }
        }
    }

    state.global_shortcuts().set_record_sender(None);
    state.global_shortcuts().set_reload_sender(None);
}

async fn stop_backend(
    state: &AppState,
    stop: NativeShortcutStop,
    finished_rx: NativeShortcutFinished,
) {
    state.global_shortcuts().set_record_sender(None);
    if let Some(stop) = stop {
        stop();
    }
    let _ = tokio::time::timeout(RELOAD_STOP_TIMEOUT, finished_rx).await;
}

#[cfg(test)]
mod supervisor_tests;
