use std::{future::Future, pin::Pin, sync::Arc};

use tokio::sync::{OwnedMutexGuard, watch};
use uuid::Uuid;

use super::{SyncLifecycle, SyncState, status::ClientSyncStatusStore};
use crate::{
    error::CoreError,
    event_bus::{AppEvent, EventBus},
};

type HandlerFuture = Pin<Box<dyn Future<Output = SessionInvalidationDecision> + Send + 'static>>;
type HandlerCallback = dyn Fn(SessionInvalidation) -> HandlerFuture + Send + Sync;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SyncRuntimeId(Uuid);

impl SyncRuntimeId {
    pub(crate) fn new() -> Self {
        Self(Uuid::new_v4())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SessionInvalidation {
    pub(crate) client_id: String,
    pub(crate) soft_logout: bool,
    pub(crate) runtime_id: SyncRuntimeId,
}

pub(crate) enum SessionInvalidationDecision {
    Applied(SessionInvalidationPermit),
    Stale,
}

pub(crate) struct SessionInvalidationPermit {
    _transition: OwnedMutexGuard<()>,
    retirement: Option<tungstn_ipc_types::events::AccountRetirementProof>,
}

impl SessionInvalidationPermit {
    pub(crate) fn new(
        transition: OwnedMutexGuard<()>,
        retirement: Option<tungstn_ipc_types::events::AccountRetirementProof>,
    ) -> Self {
        Self {
            _transition: transition,
            retirement,
        }
    }

    fn complete(
        self,
        emit: impl FnOnce(Option<tungstn_ipc_types::events::AccountRetirementProof>),
    ) {
        emit(self.retirement);
    }
}

/// Core callback used by sync supervision to hand session ownership back to
/// the client manager without coupling sync to a transport or concrete owner.
#[derive(Clone)]
pub(crate) struct SessionInvalidationHandler {
    callback: Arc<HandlerCallback>,
}

impl SessionInvalidationHandler {
    pub(crate) fn new<F, Fut>(callback: F) -> Self
    where
        F: Fn(SessionInvalidation) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = SessionInvalidationDecision> + Send + 'static,
    {
        Self {
            callback: Arc::new(move |invalidation| Box::pin(callback(invalidation))),
        }
    }

    pub(crate) async fn handle(
        &self,
        invalidation: SessionInvalidation,
    ) -> SessionInvalidationDecision {
        (self.callback)(invalidation).await
    }
}

pub(super) struct SessionInvalidationFinalizer {
    client_id: String,
    events: Arc<EventBus>,
    status: ClientSyncStatusStore,
    state: watch::Sender<SyncState>,
    handler: SessionInvalidationHandler,
    runtime_id: SyncRuntimeId,
}

impl SessionInvalidationFinalizer {
    pub(super) fn new(
        client_id: String,
        events: Arc<EventBus>,
        status: ClientSyncStatusStore,
        state: watch::Sender<SyncState>,
        handler: SessionInvalidationHandler,
        runtime_id: SyncRuntimeId,
    ) -> Self {
        Self {
            client_id,
            events,
            status,
            state,
            handler,
            runtime_id,
        }
    }

    pub(super) async fn finish(self, soft_logout: bool, message: String, error: CoreError) {
        let SessionInvalidationDecision::Applied(permit) = self
            .handler
            .handle(SessionInvalidation {
                client_id: self.client_id.clone(),
                soft_logout,
                runtime_id: self.runtime_id,
            })
            .await
        else {
            self.state.send_replace(SyncState::Idle);
            return;
        };

        permit.complete(|retirement| {
            self.events.emit(AppEvent::SessionInvalidated {
                client_id: self.client_id.clone(),
                soft_logout,
                message,
                retirement,
            });
            self.set_lifecycle(SyncLifecycle::Error, Some(format!("{error:#}")));
            self.state.send_replace(SyncState::Error(Arc::new(error)));
            self.set_lifecycle(SyncLifecycle::Terminated, None);
        });
    }

    fn set_lifecycle(&self, lifecycle: SyncLifecycle, last_error: Option<String>) {
        if let Some(status) = self.status.set_lifecycle(lifecycle, last_error) {
            self.events
                .emit(AppEvent::ClientSyncStatusChanged { status });
        }
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::broadcast;

    use super::*;

    const CLIENT_ID: &str = "alice@example.org";

    fn finalizer(
        accepted: bool,
    ) -> (
        SessionInvalidationFinalizer,
        broadcast::Receiver<AppEvent>,
        watch::Sender<SyncState>,
    ) {
        let events = Arc::new(EventBus::new());
        let receiver = events.subscribe();
        let (state, _) = watch::channel(SyncState::Running);
        let state_probe = state.clone();
        let transition = Arc::new(tokio::sync::Mutex::new(()));
        let handler = SessionInvalidationHandler::new(move |_| {
            let transition = transition.clone();
            async move {
                if accepted {
                    SessionInvalidationDecision::Applied(SessionInvalidationPermit::new(
                        transition.lock_owned().await,
                        None,
                    ))
                } else {
                    SessionInvalidationDecision::Stale
                }
            }
        });
        (
            SessionInvalidationFinalizer {
                client_id: CLIENT_ID.to_owned(),
                events,
                status: ClientSyncStatusStore::new(CLIENT_ID.to_owned()),
                state,
                handler,
                runtime_id: SyncRuntimeId::new(),
            },
            receiver,
            state_probe,
        )
    }

    #[tokio::test]
    async fn accepted_invalidation_preserves_event_and_watch_order() {
        let (finalizer, mut events, state) = finalizer(true);
        finalizer
            .finish(
                true,
                "expired".to_owned(),
                CoreError::session_invalidated(true, "expired"),
            )
            .await;

        assert!(matches!(
            events.try_recv(),
            Ok(AppEvent::SessionInvalidated {
                client_id,
                soft_logout: true,
                ..
            }) if client_id == CLIENT_ID
        ));
        assert!(matches!(
            events.try_recv(),
            Ok(AppEvent::ClientSyncStatusChanged { status })
                if status.lifecycle == SyncLifecycle::Error
        ));
        assert!(matches!(
            events.try_recv(),
            Ok(AppEvent::ClientSyncStatusChanged { status })
                if status.lifecycle == SyncLifecycle::Terminated
        ));
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty | broadcast::error::TryRecvError::Closed)
        ));
        assert!(matches!(*state.subscribe().borrow(), SyncState::Error(_)));
    }

    #[tokio::test]
    async fn stale_invalidation_emits_no_public_events() {
        let (finalizer, mut events, state) = finalizer(false);
        finalizer
            .finish(
                false,
                "stale".to_owned(),
                CoreError::session_invalidated(false, "stale"),
            )
            .await;

        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty | broadcast::error::TryRecvError::Closed)
        ));
        assert!(matches!(*state.subscribe().borrow(), SyncState::Idle));
    }

    #[tokio::test]
    async fn accepted_permit_holds_transition_through_completion() {
        let transition = Arc::new(tokio::sync::Mutex::new(()));
        let permit = SessionInvalidationPermit::new(transition.clone().lock_owned().await, None);

        permit.complete(|_| {
            assert!(transition.clone().try_lock_owned().is_err());
        });

        assert!(transition.try_lock_owned().is_ok());
    }
}
