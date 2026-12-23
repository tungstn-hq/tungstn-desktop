use std::sync::Arc;

use futures_util::{StreamExt, pin_mut};
use matrix_sdk::{
    Client,
    encryption::verification::{VerificationRequest, VerificationRequestState},
    ruma::events::{
        key::verification::request::ToDeviceKeyVerificationRequestEvent,
        room::message::{MessageType, OriginalSyncRoomMessageEvent},
    },
};
use tungstn_ipc_types::verification::VerificationFlowRef;

use super::{
    LifecycleCoordinatorState, VerificationEntry, VerificationLifecycleCoordinator,
    enrich_request_projection, flow_ref, project_request,
};
use crate::{error::Result, event_bus::EventBus, verification::VerificationError};

impl VerificationLifecycleCoordinator {
    pub(crate) fn register_event_handlers(
        self: &Arc<Self>,
        client: &Client,
        client_id: String,
        events: Arc<EventBus>,
    ) {
        {
            let mut state = self.state.write();
            let LifecycleCoordinatorState::Active(active) = &mut *state else {
                return;
            };
            if active.handlers_registered {
                return;
            }
            active.handlers_registered = true;
        }

        let coordinator = Arc::downgrade(self);
        let to_device_client_id = client_id.clone();
        let to_device_events = events.clone();
        let to_device = client.add_event_handler(
            move |event: ToDeviceKeyVerificationRequestEvent, client: Client| {
                let coordinator = coordinator.clone();
                let client_id = to_device_client_id.clone();
                let events = to_device_events.clone();
                async move {
                    let Some(coordinator) = coordinator.upgrade() else {
                        return;
                    };
                    let Some(request) = client
                        .encryption()
                        .get_verification_request(&event.sender, &event.content.transaction_id)
                        .await
                    else {
                        return;
                    };
                    let _ = coordinator.track_request(request, client_id, events);
                }
            },
        );

        let coordinator = Arc::downgrade(self);
        let in_room_events = events;
        let in_room =
            client.add_event_handler(move |event: OriginalSyncRoomMessageEvent, client: Client| {
                let coordinator = coordinator.clone();
                let client_id = client_id.clone();
                let events = in_room_events.clone();
                async move {
                    if !matches!(event.content.msgtype, MessageType::VerificationRequest(_)) {
                        return;
                    }
                    let Some(coordinator) = coordinator.upgrade() else {
                        return;
                    };
                    let Some(request) = client
                        .encryption()
                        .get_verification_request(&event.sender, &event.event_id)
                        .await
                    else {
                        return;
                    };
                    let _ = coordinator.track_request(request, client_id, events);
                }
            });

        let handlers = vec![
            client.event_handler_drop_guard(to_device),
            client.event_handler_drop_guard(in_room),
        ];
        let mut state = self.state.write();
        match &mut *state {
            LifecycleCoordinatorState::Active(active) => active.handlers.extend(handlers),
            LifecycleCoordinatorState::Closed => drop(handlers),
        }
    }

    pub(crate) fn track_request(
        self: &Arc<Self>,
        request: VerificationRequest,
        client_id: String,
        events: Arc<EventBus>,
    ) -> Result<VerificationFlowRef> {
        let flow = flow_ref(&request);
        let mut inserted = false;
        let projected = {
            let mut state = self.state.write();
            let LifecycleCoordinatorState::Active(active) = &mut *state else {
                return Err(VerificationError::VerificationCoordinatorClosed.into());
            };

            if let Some(entry) = active.sessions.get_mut(&flow) {
                enrich_request_projection(&mut entry.session, &request.state());
                entry.session.clone()
            } else {
                let sequence = active.next_sequence;
                active.next_sequence = active.next_sequence.saturating_add(1);
                let session = project_request(&client_id, &request, sequence);
                active.sessions.insert(
                    flow.clone(),
                    VerificationEntry {
                        session: session.clone(),
                        request: Some(request.clone()),
                        sas: None,
                        sas_starting: false,
                        sas_watching: false,
                        activation_pending: request.we_started(),
                    },
                );
                inserted = true;
                session
            }
        };
        super::emit_session(&events, projected);

        if inserted {
            let coordinator = Arc::clone(self);
            let request_for_task = request;
            let events_for_task = events;
            let flow_for_task = flow.clone();
            self.spawn_owned(async move {
                coordinator
                    .process_request_state(
                        &request_for_task,
                        request_for_task.state(),
                        &events_for_task,
                    )
                    .await;
                if coordinator.flow_is_terminal(&flow_for_task) {
                    return;
                }

                let changes = request_for_task.changes();
                pin_mut!(changes);
                while let Some(state) = changes.next().await {
                    let terminal = matches!(
                        state,
                        VerificationRequestState::Done | VerificationRequestState::Cancelled(_)
                    );
                    coordinator
                        .process_request_state(&request_for_task, state, &events_for_task)
                        .await;
                    if terminal || coordinator.flow_is_terminal(&flow_for_task) {
                        break;
                    }
                }
            });
        }

        Ok(flow)
    }

    fn flow_is_terminal(&self, flow: &VerificationFlowRef) -> bool {
        let state = self.state.read();
        let LifecycleCoordinatorState::Active(active) = &*state else {
            return true;
        };
        active
            .sessions
            .get(flow)
            .is_none_or(|entry| entry.session.is_terminal())
    }
}
