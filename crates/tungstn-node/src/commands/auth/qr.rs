//! Exact-attempt transport adapters. No SDK or authentication policy lives here.

use std::sync::Arc;

use tungstn_ipc_types::{QrLoginAttempt, QrLoginContinuation, QrLoginProgress};
use uuid::Uuid;

use crate::{command_registry::AcceptAnyArgs, error::Result, state::AppState};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BeginRequest {
    rendezvous_url: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AttemptRequest {
    attempt_id: Uuid,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CheckCodeRequest {
    attempt_id: Uuid,
    #[serde(deserialize_with = "deserialize_check_code")]
    code: u8,
}

fn deserialize_check_code<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<u8, D::Error> {
    use serde::Deserialize;
    // Deserialization errors must not echo an accidentally pasted QR or OAuth code.
    let value = serde_json::Value::deserialize(deserializer)?;
    value
        .as_u64()
        .filter(|value| *value <= 99)
        .map(|value| value as u8)
        .ok_or_else(|| {
            serde::de::Error::custom("The check code must be a number from 0 through 99")
        })
}

pub(super) fn begin(state: &Arc<AppState>, request: BeginRequest) -> Result<String> {
    state.begin_qr_login(&request.rendezvous_url)
}

pub(super) fn status(state: &Arc<AppState>, request: AttemptRequest) -> Result<QrLoginProgress> {
    Ok(state
        .qr_login(request.attempt_id)?
        .subscribe()
        .borrow()
        .clone())
}

pub(super) fn list(state: &Arc<AppState>, _: AcceptAnyArgs) -> Result<Vec<QrLoginAttempt>> {
    Ok(state.qr_login_attempts())
}

pub(super) async fn continuation(
    state: &Arc<AppState>,
    request: AttemptRequest,
) -> Result<QrLoginContinuation> {
    Ok(state.qr_login(request.attempt_id)?.continuation().await)
}

pub(super) async fn submit_code(state: &Arc<AppState>, request: CheckCodeRequest) -> Result<()> {
    state
        .qr_login(request.attempt_id)?
        .submit_check_code(request.code)
        .await
        .map_err(super::sanitize_err("This check code cannot be submitted"))
}

pub(super) fn cancel(state: &Arc<AppState>, request: AttemptRequest) -> Result<()> {
    state.qr_login(request.attempt_id)?.cancel();
    Ok(())
}

/// Terminal-only acknowledgement; cancellation never discards its cleanup outcome.
pub(super) fn release(state: &Arc<AppState>, request: AttemptRequest) -> Result<()> {
    state.release_qr_login(request.attempt_id)
}
