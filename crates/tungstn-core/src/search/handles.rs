use std::{collections::HashMap, sync::Arc};

use parking_lot::RwLock;
use tokio::sync::{Mutex, OwnedMutexGuard};

use super::{SearchScope, combined::CombinedCursor, now_ms};
use crate::error::{Result, SearchHandleError};

pub(super) type SearchHandleMap = RwLock<HashMap<String, SearchHandleState>>;

#[derive(Debug, Clone)]
pub(super) enum SearchHandleKind {
    Local {
        offset: usize,
    },
    Server {
        next_batch: String,
        rooms: Vec<String>,
    },
    Combined(CombinedCursor),
}

#[derive(Debug, Clone)]
pub(super) struct SearchHandleState {
    pub(super) client_id: String,
    pub(super) query: String,
    pub(super) scope: SearchScope,
    pub(super) limit: usize,
    pub(super) kind: SearchHandleKind,
    pub(super) created_at_ms: u64,
    continuation_gate: Arc<Mutex<()>>,
}

impl SearchHandleState {
    pub(super) fn new(
        client_id: String,
        query: String,
        scope: SearchScope,
        limit: usize,
        kind: SearchHandleKind,
    ) -> Self {
        Self {
            client_id,
            query,
            scope,
            limit,
            kind,
            created_at_ms: now_ms(),
            continuation_gate: Arc::new(Mutex::new(())),
        }
    }

    pub(super) fn continuation_gate(&self) -> Arc<Mutex<()>> {
        Arc::clone(&self.continuation_gate)
    }

    pub(super) fn is_continuation_reserved(&self) -> bool {
        self.continuation_gate.try_lock().is_err()
    }
}

pub(super) async fn lock_continuation(
    handles: &SearchHandleMap,
    handle: &str,
    client_id: &str,
) -> Result<(SearchHandleState, OwnedMutexGuard<()>)> {
    let gate = gate_for_client(handles, handle, client_id)?;
    let guard = gate.lock_owned().await;
    let state = state_for_client(handles, handle, client_id)?;
    Ok((state, guard))
}

fn gate_for_client(
    handles: &SearchHandleMap,
    handle: &str,
    client_id: &str,
) -> Result<Arc<Mutex<()>>> {
    let states = handles.read();
    let state = states.get(handle).ok_or(SearchHandleError::Expired)?;
    validate_client(state, client_id)?;
    Ok(state.continuation_gate())
}

fn state_for_client(
    handles: &SearchHandleMap,
    handle: &str,
    client_id: &str,
) -> Result<SearchHandleState> {
    let state = handles
        .read()
        .get(handle)
        .cloned()
        .ok_or(SearchHandleError::Expired)?;
    validate_client(&state, client_id)?;
    Ok(state)
}

fn validate_client(state: &SearchHandleState, client_id: &str) -> Result<()> {
    if state.client_id != client_id {
        return Err(SearchHandleError::ClientMismatch.into());
    }
    Ok(())
}

#[cfg(test)]
mod handles_tests;
