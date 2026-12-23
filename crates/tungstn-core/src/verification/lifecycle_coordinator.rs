mod ingestion;
#[cfg(test)]
mod lifecycle_coordinator_tests;
mod projection;

use std::{collections::HashMap, sync::Arc};

use futures_util::{StreamExt, pin_mut};
use matrix_sdk::{
    encryption::verification::{
        SasState, SasVerification, VerificationRequest, VerificationRequestState,
    },
    event_handler::EventHandlerDropGuard,
    ruma::events::key::verification::VerificationMethod,
};
use parking_lot::RwLock;
use tokio::task::AbortHandle;
use tungstn_ipc_types::verification::{
    SasEmoji, VerificationAction, VerificationDirection, VerificationFlowRef,
    VerificationFlowState, VerificationSession, VerificationSessionState,
};

use super::VerificationError;
use crate::{error::Result, event_bus::EventBus};
use projection::{
    apply_cancellation, emit_session, enrich_request_projection, ensure_not_terminal, flow_ref,
    project_request, supports_sas,
};

struct VerificationEntry {
    session: VerificationSession,
    request: Option<VerificationRequest>,
    sas: Option<SasVerification>,
    sas_starting: bool,
    sas_watching: bool,
    activation_pending: bool,
}

struct ActiveCoordinator {
    sessions: HashMap<VerificationFlowRef, VerificationEntry>,
    next_sequence: u64,
    tasks: Vec<AbortHandle>,
    handlers: Vec<EventHandlerDropGuard>,
    handlers_registered: bool,
}

enum LifecycleCoordinatorState {
    Active(ActiveCoordinator),
    Closed,
}

/// Runtime resources retired together with one authenticated client generation.
///
/// Dropping the value synchronously unregisters SDK event handlers and aborts
/// every request/SAS change-stream task owned by the generation.
#[derive(Default)]
pub(crate) struct RetiredVerificationLifecycle {
    tasks: Vec<AbortHandle>,
    _handlers: Vec<EventHandlerDropGuard>,
}

impl Drop for RetiredVerificationLifecycle {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// SDK-owned interactive verification lifecycle for one client runtime.
pub(crate) struct VerificationLifecycleCoordinator {
    state: RwLock<LifecycleCoordinatorState>,
}

impl VerificationLifecycleCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            state: RwLock::new(LifecycleCoordinatorState::Active(ActiveCoordinator {
                sessions: HashMap::new(),
                next_sequence: 1,
                tasks: Vec::new(),
                handlers: Vec::new(),
                handlers_registered: false,
            })),
        }
    }

    pub(crate) fn ensure_can_start_outgoing(&self) -> Result<()> {
        let state = self.state.read();
        let LifecycleCoordinatorState::Active(active) = &*state else {
            return Err(VerificationError::VerificationCoordinatorClosed.into());
        };
        if let Some(entry) = active
            .sessions
            .values()
            .find(|entry| !entry.session.is_terminal())
        {
            return Err(VerificationError::VerificationFlowConflict {
                flow_id: entry.session.flow.flow_id.clone(),
            }
            .into());
        }
        Ok(())
    }

    pub(crate) fn snapshot(&self) -> Vec<VerificationSession> {
        let state = self.state.read();
        let LifecycleCoordinatorState::Active(active) = &*state else {
            return Vec::new();
        };
        let mut sessions: Vec<_> = active
            .sessions
            .values()
            .map(|entry| entry.session.clone())
            .collect();
        sessions.sort_by_key(|session| session.sequence);
        sessions
    }

    pub(crate) async fn accept(&self, flow: &VerificationFlowRef) -> Result<()> {
        let request = {
            let mut state = self.state.write();
            let LifecycleCoordinatorState::Active(active) = &mut *state else {
                return Err(VerificationError::VerificationCoordinatorClosed.into());
            };
            if let Some(entry) = active.sessions.values().find(|entry| {
                entry.activation_pending
                    && entry.session.flow != *flow
                    && !entry.session.is_terminal()
            }) {
                return Err(VerificationError::VerificationFlowConflict {
                    flow_id: entry.session.flow.flow_id.clone(),
                }
                .into());
            }
            let entry = active.sessions.get_mut(flow).ok_or_else(|| {
                VerificationError::VerificationFlowNotTracked {
                    flow_id: flow.flow_id.clone(),
                }
            })?;
            ensure_not_terminal(&entry.session)?;
            if !entry.session.allows(VerificationAction::Accept) {
                return Err(VerificationError::VerificationInvalidAction {
                    flow_id: flow.flow_id.clone(),
                    action: "accept",
                    state: entry.session.state.phase_name().to_owned(),
                }
                .into());
            }
            let request = entry.request.clone().ok_or_else(|| {
                VerificationError::VerificationFlowNotTracked {
                    flow_id: flow.flow_id.clone(),
                }
            })?;
            if !request
                .their_supported_methods()
                .as_deref()
                .is_some_and(supports_sas)
            {
                return Err(VerificationError::VerificationSasUnsupported {
                    flow_id: flow.flow_id.clone(),
                }
                .into());
            }
            entry.activation_pending = true;
            request
        };
        if let Err(error) = request
            .accept_with_methods(vec![VerificationMethod::SasV1])
            .await
        {
            if let LifecycleCoordinatorState::Active(active) = &mut *self.state.write()
                && let Some(entry) = active.sessions.get_mut(flow)
            {
                entry.activation_pending = false;
            }
            return Err(error.into());
        }
        Ok(())
    }

    pub(crate) async fn confirm(&self, flow: &VerificationFlowRef) -> Result<()> {
        let sas = self.sas_for_action(flow, VerificationAction::Confirm, "confirm")?;
        sas.confirm().await?;
        Ok(())
    }

    pub(crate) async fn mismatch(&self, flow: &VerificationFlowRef) -> Result<()> {
        let sas = self.sas_for_action(
            flow,
            VerificationAction::Mismatch,
            "report an emoji mismatch",
        )?;
        sas.mismatch().await?;
        Ok(())
    }

    pub(crate) async fn cancel(&self, flow: &VerificationFlowRef) -> Result<()> {
        let (request, sas) = {
            let state = self.state.read();
            let LifecycleCoordinatorState::Active(active) = &*state else {
                return Err(VerificationError::VerificationCoordinatorClosed.into());
            };
            let entry = active.sessions.get(flow).ok_or_else(|| {
                VerificationError::VerificationFlowNotTracked {
                    flow_id: flow.flow_id.clone(),
                }
            })?;
            ensure_not_terminal(&entry.session)?;
            if !entry.session.allows(VerificationAction::Cancel) {
                return Err(VerificationError::VerificationInvalidAction {
                    flow_id: flow.flow_id.clone(),
                    action: "cancel",
                    state: entry.session.state.phase_name().to_owned(),
                }
                .into());
            }
            (entry.request.clone(), entry.sas.clone())
        };

        if let Some(sas) = sas {
            sas.cancel().await?;
        } else if let Some(request) = request {
            request.cancel().await?;
        } else {
            return Err(VerificationError::VerificationFlowNotTracked {
                flow_id: flow.flow_id.clone(),
            }
            .into());
        }
        Ok(())
    }

    pub(crate) fn emojis(&self, flow: &VerificationFlowRef) -> Result<Vec<SasEmoji>> {
        let state = self.state.read();
        let LifecycleCoordinatorState::Active(active) = &*state else {
            return Err(VerificationError::VerificationCoordinatorClosed.into());
        };
        let entry = active.sessions.get(flow).ok_or_else(|| {
            VerificationError::VerificationFlowNotTracked {
                flow_id: flow.flow_id.clone(),
            }
        })?;
        match &entry.session.state {
            VerificationSessionState::ComparingEmojis { emojis, .. } if !emojis.is_empty() => {
                Ok(emojis.clone())
            }
            _ => Err(VerificationError::VerificationSasNotReady {
                flow_id: flow.flow_id.clone(),
            }
            .into()),
        }
    }

    pub(crate) fn flow_state(&self, flow: &VerificationFlowRef) -> VerificationFlowState {
        let state = self.state.read();
        let LifecycleCoordinatorState::Active(active) = &*state else {
            return VerificationFlowState::NotFound;
        };
        match active.sessions.get(flow).map(|entry| &entry.session.state) {
            Some(VerificationSessionState::Done) => VerificationFlowState::Done,
            Some(
                VerificationSessionState::Cancelled { .. }
                | VerificationSessionState::Expired { .. }
                | VerificationSessionState::Failed { .. },
            ) => VerificationFlowState::Cancelled,
            Some(
                VerificationSessionState::Requested { .. }
                | VerificationSessionState::Ready { .. }
                | VerificationSessionState::ComparingEmojis { .. },
            ) => VerificationFlowState::Pending,
            None => VerificationFlowState::NotFound,
        }
    }

    pub(crate) fn close_and_take(&self) -> RetiredVerificationLifecycle {
        let mut state = self.state.write();
        match std::mem::replace(&mut *state, LifecycleCoordinatorState::Closed) {
            LifecycleCoordinatorState::Active(active) => RetiredVerificationLifecycle {
                tasks: active.tasks,
                _handlers: active.handlers,
            },
            LifecycleCoordinatorState::Closed => RetiredVerificationLifecycle::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn is_closed_for_test(&self) -> bool {
        matches!(*self.state.read(), LifecycleCoordinatorState::Closed)
    }

    fn sas_for_action(
        &self,
        flow: &VerificationFlowRef,
        verification_action: VerificationAction,
        action: &'static str,
    ) -> Result<SasVerification> {
        let state = self.state.read();
        let LifecycleCoordinatorState::Active(active) = &*state else {
            return Err(VerificationError::VerificationCoordinatorClosed.into());
        };
        let entry = active.sessions.get(flow).ok_or_else(|| {
            VerificationError::VerificationFlowNotTracked {
                flow_id: flow.flow_id.clone(),
            }
        })?;
        ensure_not_terminal(&entry.session)?;
        if !entry.session.allows(verification_action) {
            return Err(VerificationError::VerificationInvalidAction {
                flow_id: flow.flow_id.clone(),
                action,
                state: entry.session.state.phase_name().to_owned(),
            }
            .into());
        }
        entry.sas.clone().ok_or_else(|| {
            VerificationError::VerificationSasNotReady {
                flow_id: flow.flow_id.clone(),
            }
            .into()
        })
    }

    fn spawn_owned(self: &Arc<Self>, future: impl Future<Output = ()> + Send + 'static) {
        let task = tokio::spawn(future);
        let abort = task.abort_handle();
        drop(task);

        let mut state = self.state.write();
        match &mut *state {
            LifecycleCoordinatorState::Active(active) => active.tasks.push(abort),
            LifecycleCoordinatorState::Closed => abort.abort(),
        }
    }

    async fn process_request_state(
        self: &Arc<Self>,
        request: &VerificationRequest,
        request_state: VerificationRequestState,
        events: &Arc<EventBus>,
    ) {
        let flow = flow_ref(request);
        let should_start_sas = {
            let mut state = self.state.write();
            let LifecycleCoordinatorState::Active(active) = &mut *state else {
                return;
            };
            let Some(entry) = active.sessions.get_mut(&flow) else {
                return;
            };
            enrich_request_projection(&mut entry.session, &request_state);
            if matches!(
                request_state,
                VerificationRequestState::Done | VerificationRequestState::Cancelled(_)
            ) {
                entry.activation_pending = false;
                entry.request = None;
                entry.sas = None;
            }
            let should_start = matches!(request_state, VerificationRequestState::Ready { .. })
                && entry.session.direction == VerificationDirection::Outgoing
                && !entry.sas_starting
                && entry.sas.is_none();
            if should_start {
                entry.sas_starting = true;
            }
            emit_session(events, entry.session.clone());
            should_start
        };

        match request_state {
            VerificationRequestState::Ready { .. } if should_start_sas => {
                match request.start_sas().await {
                    Ok(Some(sas)) => self.attach_sas(&flow, sas, events).await,
                    Ok(None) => {
                        self.fail_flow(
                            &flow,
                            "The verification request was no longer ready to start SAS",
                            events,
                        )
                        .await;
                    }
                    Err(error) => {
                        self.fail_flow(
                            &flow,
                            format!("Failed to start SAS verification: {error}"),
                            events,
                        )
                        .await;
                    }
                }
            }
            VerificationRequestState::Transitioned { verification } => {
                if let Some(sas) = verification.sas() {
                    self.attach_sas(&flow, sas, events).await;
                } else {
                    self.fail_flow(
                        &flow,
                        "The other client selected an unsupported verification method",
                        events,
                    )
                    .await;
                }
            }
            _ => {}
        }
    }

    async fn attach_sas(
        self: &Arc<Self>,
        flow: &VerificationFlowRef,
        sas: SasVerification,
        events: &Arc<EventBus>,
    ) {
        let (should_watch, should_accept) = {
            let mut state = self.state.write();
            let LifecycleCoordinatorState::Active(active) = &mut *state else {
                return;
            };
            let Some(entry) = active.sessions.get_mut(flow) else {
                return;
            };
            entry.sas_starting = false;
            let should_watch = !entry.sas_watching;
            if should_watch {
                entry.sas = Some(sas.clone());
                entry.sas_watching = true;
            }
            let should_accept =
                entry.session.direction == VerificationDirection::Incoming && !sas.we_started();
            (should_watch, should_accept)
        };

        if !should_watch {
            return;
        }

        self.process_sas_state(flow, &sas, sas.state(), events);

        if should_accept && let Err(error) = sas.accept().await {
            self.fail_flow(
                flow,
                format!("Failed to accept SAS verification: {error}"),
                events,
            )
            .await;
            return;
        }

        let coordinator = Arc::clone(self);
        let flow = flow.clone();
        let events = Arc::clone(events);
        self.spawn_owned(async move {
            let changes = sas.changes();
            pin_mut!(changes);
            while let Some(state) = changes.next().await {
                let terminal = matches!(state, SasState::Done { .. } | SasState::Cancelled(_));
                coordinator.process_sas_state(&flow, &sas, state, &events);
                if terminal {
                    break;
                }
            }
        });
    }

    fn process_sas_state(
        &self,
        flow: &VerificationFlowRef,
        sas: &SasVerification,
        sas_state: SasState,
        events: &Arc<EventBus>,
    ) {
        let mut state = self.state.write();
        let LifecycleCoordinatorState::Active(active) = &mut *state else {
            return;
        };
        let Some(entry) = active.sessions.get_mut(flow) else {
            return;
        };

        entry.session.other_device_id = Some(sas.other_device().device_id().to_string());
        match sas_state {
            SasState::Created { .. } | SasState::Started { .. } | SasState::Accepted { .. } => {
                entry.session.state = VerificationSessionState::Ready {
                    supported_methods: entry.session.state.supported_methods().to_vec(),
                    available_actions: vec![VerificationAction::Cancel],
                };
            }
            SasState::KeysExchanged { emojis, .. } => {
                let emojis: Vec<SasEmoji> = emojis
                    .map(|emojis| {
                        emojis
                            .emojis
                            .iter()
                            .map(|emoji| SasEmoji {
                                symbol: emoji.symbol.to_owned(),
                                description: emoji.description.to_owned(),
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let available_actions = if emojis.is_empty() {
                    vec![VerificationAction::Cancel]
                } else {
                    vec![
                        VerificationAction::Confirm,
                        VerificationAction::Mismatch,
                        VerificationAction::Cancel,
                    ]
                };
                entry.session.state = VerificationSessionState::ComparingEmojis {
                    emojis,
                    confirmed_by_us: false,
                    available_actions,
                };
            }
            SasState::Confirmed => {
                let emojis = match &entry.session.state {
                    VerificationSessionState::ComparingEmojis { emojis, .. } => emojis.clone(),
                    _ => Vec::new(),
                };
                entry.session.state = VerificationSessionState::ComparingEmojis {
                    emojis,
                    confirmed_by_us: true,
                    available_actions: vec![VerificationAction::Cancel],
                };
            }
            SasState::Done { .. } => {
                entry.session.state = VerificationSessionState::Done;
                entry.activation_pending = false;
                entry.request = None;
                entry.sas = None;
            }
            SasState::Cancelled(cancel) => {
                apply_cancellation(&mut entry.session, &cancel);
                entry.activation_pending = false;
                entry.request = None;
                entry.sas = None;
            }
        }
        emit_session(events, entry.session.clone());
    }

    async fn fail_flow(
        &self,
        flow: &VerificationFlowRef,
        error: impl Into<String>,
        events: &Arc<EventBus>,
    ) {
        let (request, sas, session) = {
            let mut state = self.state.write();
            let LifecycleCoordinatorState::Active(active) = &mut *state else {
                return;
            };
            let Some(entry) = active.sessions.get_mut(flow) else {
                return;
            };
            entry.activation_pending = false;
            entry.session.state = VerificationSessionState::Failed {
                error: error.into(),
            };
            (
                entry.request.take(),
                entry.sas.take(),
                entry.session.clone(),
            )
        };
        emit_session(events, session);

        if let Some(sas) = sas {
            let _ = sas.cancel().await;
        } else if let Some(request) = request {
            let _ = request.cancel().await;
        }
    }
}
