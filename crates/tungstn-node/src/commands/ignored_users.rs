pub(crate) mod routing;

use super::error_projection::sanitize_err;
use crate::error::{CommandError, ErrorKind, Result};
use crate::state::AppState;
use tungstn_ipc_types::IgnoredUsersState;

fn invalid_user_id(error: impl std::fmt::Display) -> CommandError {
    CommandError::new(ErrorKind::InvalidArguments, error.to_string())
}

async fn get_ignored_users(state: &AppState, client_id: String) -> Result<IgnoredUsersState> {
    state
        .app
        .clients()
        .get_ignored_users(&client_id)
        .await
        .map_err(sanitize_err("Failed to load ignored users"))
}

async fn ignore_user(
    state: &AppState,
    client_id: String,
    user_id: String,
) -> Result<IgnoredUsersState> {
    state
        .app
        .clients()
        .ignore_user(&client_id, &user_id)
        .await
        .map_err(|error| {
            let message = error.to_string();
            if message.starts_with("Invalid Matrix user ID")
                || message == "You cannot ignore yourself."
            {
                return invalid_user_id(message);
            }
            sanitize_err("Failed to ignore user")(error)
        })
}

async fn unignore_user(
    state: &AppState,
    client_id: String,
    user_id: String,
) -> Result<IgnoredUsersState> {
    state
        .app
        .clients()
        .unignore_user(&client_id, &user_id)
        .await
        .map_err(|error| {
            let message = error.to_string();
            if message.starts_with("Invalid Matrix user ID") {
                return invalid_user_id(message);
            }
            sanitize_err("Failed to unignore user")(error)
        })
}

async fn is_user_ignored(state: &AppState, client_id: String, user_id: String) -> Result<bool> {
    state
        .app
        .clients()
        .is_user_ignored(&client_id, &user_id)
        .await
        .map_err(|error| {
            let message = error.to_string();
            if message.starts_with("Invalid Matrix user ID") {
                return invalid_user_id(message);
            }
            sanitize_err("Failed to check ignored user")(error)
        })
}
