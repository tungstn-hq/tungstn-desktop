//! Typed wire contract and static router for sync status commands.

use std::sync::Arc;

use tungstn_ipc_types::ClientSyncStatus;

use crate::error::Result;
use crate::state::AppState;

// The concrete DTO identifier stays `A` so Serde preserves both the legacy anonymous-struct
// wording and its positional `with N elements` suffix. The alias keeps routing readable.
mod get_client_sync_status_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
    }
}
use get_client_sync_status_request::A as GetClientSyncStatusRequest;

fn handle_get_client_sync_status(
    state: &Arc<AppState>,
    request: GetClientSyncStatusRequest,
) -> Result<ClientSyncStatus> {
    super::get_client_sync_status(state, request.client_id)
}

crate::command_registry::declare_sync_commands! {
    GET_CLIENT_SYNC_STATUS {
        visibility: Public,
        id: "get_client_sync_status",
        request: GetClientSyncStatusRequest,
        response: ClientSyncStatus,
        handler: handle_get_client_sync_status
    },
}
