//! Typed wire contracts and static router for ignored-user commands.

use std::sync::Arc;

use tungstn_ipc_types::IgnoredUsersState;

use crate::error::Result;
use crate::state::AppState;

// The concrete DTO identifiers stay `A` so Serde preserves both the legacy anonymous-struct
// wording and its positional `with N elements` suffix. Meaningful aliases keep routing readable.
mod get_ignored_users_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
    }
}
use get_ignored_users_request::A as GetIgnoredUsersRequest;

mod ignored_user_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) user_id: String,
    }
}
use ignored_user_request::A as IgnoredUserRequest;

async fn handle_get_ignored_users(
    state: &Arc<AppState>,
    request: GetIgnoredUsersRequest,
) -> Result<IgnoredUsersState> {
    super::get_ignored_users(state, request.client_id).await
}

async fn handle_ignore_user(
    state: &Arc<AppState>,
    request: IgnoredUserRequest,
) -> Result<IgnoredUsersState> {
    super::ignore_user(state, request.client_id, request.user_id).await
}

async fn handle_unignore_user(
    state: &Arc<AppState>,
    request: IgnoredUserRequest,
) -> Result<IgnoredUsersState> {
    super::unignore_user(state, request.client_id, request.user_id).await
}

async fn handle_is_user_ignored(
    state: &Arc<AppState>,
    request: IgnoredUserRequest,
) -> Result<bool> {
    super::is_user_ignored(state, request.client_id, request.user_id).await
}

crate::command_registry::declare_async_commands! {
    GET_IGNORED_USERS {
        visibility: Public,
        id: "get_ignored_users",
        request: GetIgnoredUsersRequest,
        response: IgnoredUsersState,
        handler: handle_get_ignored_users
    },
    IGNORE_USER {
        visibility: Public,
        id: "ignore_user",
        request: IgnoredUserRequest,
        response: IgnoredUsersState,
        handler: handle_ignore_user
    },
    UNIGNORE_USER {
        visibility: Public,
        id: "unignore_user",
        request: IgnoredUserRequest,
        response: IgnoredUsersState,
        handler: handle_unignore_user
    },
    IS_USER_IGNORED {
        visibility: Public,
        id: "is_user_ignored",
        request: IgnoredUserRequest,
        response: bool,
        handler: handle_is_user_ignored
    },
}
