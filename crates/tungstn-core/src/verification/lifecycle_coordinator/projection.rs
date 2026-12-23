use matrix_sdk::{
    encryption::verification::{CancelInfo, VerificationRequest, VerificationRequestState},
    ruma::events::key::verification::{VerificationMethod, cancel::CancelCode},
};
use tungstn_ipc_types::verification::{
    VerificationAction, VerificationCancellation, VerificationDirection, VerificationFlowRef,
    VerificationSession, VerificationSessionState,
};

use crate::{
    error::Result,
    event_bus::{AppEvent, EventBus},
    verification::VerificationError,
};

fn cancellation_code(cancel: &CancelInfo) -> String {
    cancel.cancel_code().to_string()
}

pub(super) fn flow_ref(request: &VerificationRequest) -> VerificationFlowRef {
    VerificationFlowRef {
        other_user_id: request.other_user_id().to_string(),
        flow_id: request.flow_id().to_owned(),
    }
}

pub(super) fn project_request(
    client_id: &str,
    request: &VerificationRequest,
    sequence: u64,
) -> VerificationSession {
    let mut session = VerificationSession {
        client_id: client_id.to_owned(),
        flow: flow_ref(request),
        direction: if request.we_started() {
            VerificationDirection::Outgoing
        } else {
            VerificationDirection::Incoming
        },
        other_device_id: None,
        is_self_verification: request.is_self_verification(),
        room_id: request.room_id().map(ToString::to_string),
        event_id: request.room_id().map(|_| request.flow_id().to_owned()),
        state: VerificationSessionState::Requested {
            supported_methods: Vec::new(),
            available_actions: vec![VerificationAction::Cancel],
        },
        sequence,
    };
    enrich_request_projection(&mut session, &request.state());
    session
}

pub(super) fn enrich_request_projection(
    session: &mut VerificationSession,
    state: &VerificationRequestState,
) {
    match state {
        VerificationRequestState::Created { our_methods } => {
            session.state = VerificationSessionState::Requested {
                supported_methods: method_names(our_methods),
                available_actions: vec![VerificationAction::Cancel],
            };
        }
        VerificationRequestState::Requested {
            their_methods,
            other_device_data,
        } => {
            let mut available_actions = Vec::with_capacity(2);
            if session.direction == VerificationDirection::Incoming && supports_sas(their_methods) {
                available_actions.push(VerificationAction::Accept);
            }
            available_actions.push(VerificationAction::Cancel);
            session.state = VerificationSessionState::Requested {
                supported_methods: method_names(their_methods),
                available_actions,
            };
            session.other_device_id = Some(other_device_data.device_id().to_string());
        }
        VerificationRequestState::Ready {
            their_methods,
            other_device_data,
            ..
        } => {
            session.state = VerificationSessionState::Ready {
                supported_methods: method_names(their_methods),
                available_actions: vec![VerificationAction::Cancel],
            };
            session.other_device_id = Some(other_device_data.device_id().to_string());
        }
        VerificationRequestState::Transitioned { .. } => {
            session.state = VerificationSessionState::Ready {
                supported_methods: session.state.supported_methods().to_vec(),
                available_actions: vec![VerificationAction::Cancel],
            };
        }
        VerificationRequestState::Done => {
            session.state = VerificationSessionState::Done;
        }
        VerificationRequestState::Cancelled(cancel) => apply_cancellation(session, cancel),
    }
}

pub(super) fn apply_cancellation(session: &mut VerificationSession, cancel: &CancelInfo) {
    let cancellation = VerificationCancellation {
        code: cancellation_code(cancel),
        reason: cancel.reason().to_owned(),
        cancelled_by_us: cancel.cancelled_by_us(),
    };
    session.state = if cancel.cancel_code() == &CancelCode::Timeout {
        VerificationSessionState::Expired { cancellation }
    } else {
        VerificationSessionState::Cancelled { cancellation }
    };
}

pub(super) fn ensure_not_terminal(session: &VerificationSession) -> Result<()> {
    if session.is_terminal() {
        return Err(VerificationError::VerificationFlowTerminal {
            flow_id: session.flow.flow_id.clone(),
            state: session.state.phase_name().to_owned(),
        }
        .into());
    }
    Ok(())
}

pub(super) fn method_names(methods: &[VerificationMethod]) -> Vec<String> {
    methods.iter().map(ToString::to_string).collect()
}

pub(super) fn supports_sas(methods: &[VerificationMethod]) -> bool {
    methods.contains(&VerificationMethod::SasV1)
}

pub(super) fn emit_session(events: &EventBus, session: VerificationSession) {
    events.emit(AppEvent::VerificationSessionChanged { session });
}
