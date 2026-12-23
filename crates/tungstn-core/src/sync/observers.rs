use std::{sync::Arc, time::Duration};

use matrix_sdk::{Client as MatrixClient, SessionChange, ruma::api::error::ErrorKind};
use matrix_sdk_ui::{
    encryption_sync_service, room_list_service,
    sync_service::{
        Error as NativeSyncError, State as NativeSyncState, SyncService as NativeSyncService,
    },
};
use tokio::{sync::watch, task::JoinHandle};

use super::{
    SyncLifecycle, SyncState, invalidation::SessionInvalidationFinalizer,
    room_list::RoomListObserver,
};
use crate::error::CoreError;

const OBSERVER_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const SYNC_ERROR_RESTART_DELAY: Duration = Duration::from_millis(250);
const SEND_QUEUE_RETRY_DELAY: Duration = Duration::from_secs(1);
const OFFLINE_ERROR_MESSAGE: &str = "Matrix sync is offline";

pub(super) struct SyncObserverRuntime {
    shutdown: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
}

impl SyncObserverRuntime {
    pub(super) fn spawn(
        native: Arc<NativeSyncService>,
        room_list: Arc<RoomListObserver>,
        state: watch::Sender<SyncState>,
        finalizer: SessionInvalidationFinalizer,
    ) -> Self {
        let (shutdown, _) = watch::channel(false);
        let state_task = tokio::spawn(observe_native_state(
            native.clone(),
            room_list.clone(),
            state.clone(),
            shutdown.subscribe(),
        ));
        let room_list_task = tokio::spawn(room_list.clone().observe(shutdown.subscribe()));
        let send_queue_task = tokio::spawn(observe_send_queue_errors(
            room_list.session.client.clone(),
            state.subscribe(),
            shutdown.subscribe(),
        ));
        let session_task = tokio::spawn(observe_session_changes(
            native,
            room_list,
            finalizer,
            shutdown.clone(),
            shutdown.subscribe(),
        ));

        Self {
            shutdown,
            tasks: vec![state_task, room_list_task, send_queue_task, session_task],
        }
    }

    pub(super) async fn shutdown(self, native: Arc<NativeSyncService>) {
        self.shutdown.send_replace(true);
        native.stop().await;

        for task in self.tasks {
            join_observer_task(task).await;
        }
    }
}

async fn observe_native_state(
    native: Arc<NativeSyncService>,
    room_list: Arc<RoomListObserver>,
    state: watch::Sender<SyncState>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut native_state = native.state();
    loop {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            next = native_state.next() => {
                let Some(next) = next else {
                    break;
                };
                if let NativeSyncState::Error(ref error) = next
                    && is_unknown_token_sync_error(error)
                {
                    // `observe_session_changes` owns the authoritative
                    // `SessionInvalidated -> Error -> Terminated` ordering and
                    // must not race with a premature `Error` or sync restart.
                    room_list.suspend_product_observers().await;
                    continue;
                }
                apply_native_state(&next, &room_list, &state, &shutdown).await;
                if *shutdown.borrow() {
                    break;
                }
                match next {
                    NativeSyncState::Running => {
                        room_list
                            .session
                            .client
                            .send_queue()
                            .set_enabled(true)
                            .await;
                    }
                    NativeSyncState::Error(_) => {
                        if wait_or_shutdown(SYNC_ERROR_RESTART_DELAY, &mut shutdown).await {
                            tracing::warn!("Restarting Matrix sync after terminal SDK error");
                            native.start().await;
                        } else {
                            break;
                        }
                    }
                    NativeSyncState::Idle
                    | NativeSyncState::Offline
                    | NativeSyncState::Terminated => {}
                }
            }
        }
    }
}

async fn observe_send_queue_errors(
    client: MatrixClient,
    mut sync_state: watch::Receiver<SyncState>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut errors = client.send_queue().subscribe_errors();

    loop {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            error = errors.recv() => {
                match error {
                    Ok(error) => {
                        tracing::warn!(
                            room_id = %error.room_id,
                            error = %error.error,
                            is_recoverable = error.is_recoverable,
                            "Matrix SDK send queue stopped for a room"
                        );
                        if error.is_recoverable {
                            if !wait_or_shutdown(SEND_QUEUE_RETRY_DELAY, &mut shutdown).await {
                                break;
                            }
                            if matches!(&*sync_state.borrow(), SyncState::Running) {
                                client.send_queue().set_enabled(true).await;
                            }
                        } else if let Some(room) = client.get_room(&error.room_id) {
                            // The SDK has already persisted the individual wedge before
                            // publishing this error. Re-enable only this room queue so the
                            // SDK can skip that parked request and send later entries.
                            room.send_queue().set_enabled(true);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(count)) => {
                        tracing::warn!(
                            "Matrix send-queue error observer lagged by {count} event(s)"
                        );
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            changed = sync_state.changed() => {
                if changed.is_err() {
                    break;
                }
            }
        }
    }
}

async fn wait_or_shutdown(delay: Duration, shutdown: &mut watch::Receiver<bool>) -> bool {
    if *shutdown.borrow() {
        return false;
    }

    tokio::select! {
        _ = tokio::time::sleep(delay) => true,
        changed = shutdown.changed() => changed.is_ok() && !*shutdown.borrow(),
    }
}

fn is_unknown_token_sync_error(error: &NativeSyncError) -> bool {
    match error {
        NativeSyncError::RoomList(room_list_service::Error::SlidingSync(err))
        | NativeSyncError::EncryptionSync(encryption_sync_service::Error::SlidingSync(err)) => {
            matches!(
                err.client_api_error_kind(),
                Some(ErrorKind::UnknownToken(_))
            )
        }
        _ => false,
    }
}

async fn apply_native_state(
    native: &NativeSyncState,
    room_list: &RoomListObserver,
    state: &watch::Sender<SyncState>,
    shutdown: &watch::Receiver<bool>,
) {
    match native {
        NativeSyncState::Idle => {
            state.send_replace(SyncState::Idle);
        }
        NativeSyncState::Running => {
            if matches!(&*state.borrow(), SyncState::Offline) {
                room_list.set_sync_lifecycle(SyncLifecycle::Recovering, None);
            }
            state.send_replace(SyncState::Running);
            room_list.set_sync_lifecycle(SyncLifecycle::Running, None);
        }
        NativeSyncState::Offline => {
            room_list.suspend_product_observers().await;
            if *shutdown.borrow() {
                return;
            }
            room_list
                .set_sync_lifecycle(SyncLifecycle::Error, Some(OFFLINE_ERROR_MESSAGE.to_owned()));
            state.send_replace(SyncState::Offline);
        }
        NativeSyncState::Terminated => {
            room_list.suspend_product_observers().await;
            if *shutdown.borrow() {
                return;
            }
            room_list.set_sync_lifecycle(SyncLifecycle::Terminated, None);
            state.send_replace(SyncState::Terminated);
        }
        NativeSyncState::Error(error) => {
            room_list.suspend_product_observers().await;
            if *shutdown.borrow() {
                return;
            }
            let message = error.to_string();
            room_list.set_sync_lifecycle(SyncLifecycle::Error, Some(message.clone()));
            state.send_replace(SyncState::Error(Arc::new(CoreError::msg(message))));
        }
    }
}

async fn observe_session_changes(
    native: Arc<NativeSyncService>,
    room_list: Arc<RoomListObserver>,
    finalizer: SessionInvalidationFinalizer,
    shutdown_sender: watch::Sender<bool>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut changes = room_list.session.client.subscribe_to_session_changes();

    loop {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            change = changes.recv() => {
                match change {
                    Ok(SessionChange::UnknownToken(data)) => {
                        let message = if data.soft_logout {
                            "Your Matrix session expired. Sign in again to continue."
                        } else {
                            "Your Matrix session was invalidated. Sign in again to continue."
                        };
                        shutdown_sender.send_replace(true);
                        native.stop().await;
                        room_list.stop_observing().await;
                        finalizer
                            .finish(
                                data.soft_logout,
                                message.to_owned(),
                                CoreError::session_invalidated(data.soft_logout, message),
                            )
                            .await;
                        break;
                    }
                    Ok(SessionChange::TokensRefreshed) => {
                        tracing::debug!("Matrix session tokens refreshed");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(count)) => {
                        tracing::warn!(
                            "Matrix session change observer lagged by {count} event(s)"
                        );
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn join_observer_task(mut task: JoinHandle<()>) {
    tokio::select! {
        result = &mut task => {
            if let Err(error) = result {
                tracing::warn!("Sync observer stopped unexpectedly: {error}");
            }
        }
        _ = tokio::time::sleep(OBSERVER_SHUTDOWN_TIMEOUT) => {
            tracing::warn!("Sync observer did not stop cleanly; aborting");
            task.abort();
            let _ = task.await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_state_kinds_cover_the_public_lifecycle() {
        let cases = [
            (NativeSyncState::Idle, "idle"),
            (NativeSyncState::Running, "running"),
            (NativeSyncState::Offline, "offline"),
            (NativeSyncState::Terminated, "terminated"),
            (
                NativeSyncState::Error(Arc::new(matrix_sdk_ui::sync_service::Error::Supervisor)),
                "error",
            ),
        ];

        for (state, expected) in cases {
            let actual = match state {
                NativeSyncState::Idle => "idle",
                NativeSyncState::Running => "running",
                NativeSyncState::Offline => "offline",
                NativeSyncState::Terminated => "terminated",
                NativeSyncState::Error(_) => "error",
            };
            assert_eq!(actual, expected);
        }
    }

    #[tokio::test]
    async fn wait_or_shutdown_finishes_early_when_shutdown_is_requested() {
        let (shutdown, mut receiver) = watch::channel(false);
        shutdown.send_replace(true);

        assert!(!wait_or_shutdown(Duration::from_secs(60), &mut receiver).await);
    }
}
