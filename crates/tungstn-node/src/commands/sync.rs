//! Sync status commands.

pub(crate) mod routing;

use tungstn_ipc_types::ClientSyncStatus;

use super::error_projection::sanitize_err;
use crate::error::Result;
use crate::state::AppState;

fn get_client_sync_status(state: &AppState, client_id: String) -> Result<ClientSyncStatus> {
    state
        .app
        .clients()
        .client_sync_status(&client_id)
        .map_err(sanitize_err("Failed to get client sync status"))
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use tungstn_core::App;

    use super::*;

    fn unique_temp_dir(name: &str) -> std::path::PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("tungstn-{name}-{}-{nonce}", std::process::id()))
    }

    #[test]
    fn get_client_sync_status_returns_sanitized_unknown_client_error() {
        let data_dir = unique_temp_dir("sync-status-command");
        let app = App::new(data_dir.clone()).expect("create test app");
        let state = AppState::new_for_test(app);

        let error = get_client_sync_status(&state, "missing-client".to_owned())
            .expect_err("unknown client should fail");

        assert_eq!(error.message, "Failed to get client sync status");

        drop(state);
        let _ = std::fs::remove_dir_all(data_dir);
    }
}
