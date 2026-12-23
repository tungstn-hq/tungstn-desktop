//! Typed wire contract and static router for notification commands.

use std::sync::Arc;

use tungstn_ipc_types::GlobalNotificationState;

use crate::error::Result;
use crate::state::AppState;

// The concrete DTO identifier stays `A` so Serde preserves both the legacy anonymous-struct
// wording and its positional `with N elements` suffix. The alias keeps routing readable.
mod get_notification_state_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
    }
}
use get_notification_state_request::A as GetNotificationStateRequest;

async fn handle_get_notification_state(
    state: &Arc<AppState>,
    request: GetNotificationStateRequest,
) -> Result<GlobalNotificationState> {
    super::get_notification_state(state, request.client_id).await
}

crate::command_registry::declare_async_commands! {
    GET_NOTIFICATION_STATE {
        visibility: Public,
        id: "get_notification_state",
        request: GetNotificationStateRequest,
        response: GlobalNotificationState,
        handler: handle_get_notification_state
    },
}
