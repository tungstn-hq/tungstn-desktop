//! Authentication commands.

mod qr;
pub(crate) mod routing;

use std::time::Duration;

use tungstn_ipc_types::{
    HomeserverInfo, LoginResult, LogoutOutcome, PasswordResetEmailResult, RoomListStatus,
    SessionRestoreReport, SyncLifecycle,
};

use super::error_projection::{log_command_warn, sanitize_err};
use crate::error::{Result, project_core_error};
use crate::state::AppState;

const VOICE_MAINTENANCE_SYNC_TIMEOUT: Duration = Duration::from_secs(30);
const VOICE_MAINTENANCE_SYNC_POLL: Duration = Duration::from_millis(100);

fn schedule_voice_maintenance(state: &AppState, client_id: &str) {
    let app = state.app.clone();
    let client_id = client_id.to_owned();
    tokio::spawn(async move {
        let wait_started = tokio::time::Instant::now();
        loop {
            match app.clients().client_sync_status(&client_id) {
                Ok(status) if matches!(status.room_list, RoomListStatus::Loaded { .. }) => break,
                Ok(status) if status.lifecycle == SyncLifecycle::Terminated => return,
                Ok(_) => {}
                Err(error) => {
                    tracing::debug!(
                        client_id,
                        error = %error,
                        "voice maintenance stopped while waiting for client sync"
                    );
                    return;
                }
            }

            if wait_started.elapsed() >= VOICE_MAINTENANCE_SYNC_TIMEOUT {
                tracing::info!(
                    client_id,
                    "voice maintenance sync wait timed out; join path retains cleanup fallback"
                );
                return;
            }
            tokio::time::sleep(VOICE_MAINTENANCE_SYNC_POLL).await;
        }

        if let Err(error) = app
            .voip()
            .prepare_client_voice(app.clients(), &client_id)
            .await
        {
            log_command_warn(
                "voice maintenance failed; join path retains cleanup fallback",
                &error,
            );
        }
    });
}

async fn probe_homeserver(state: &AppState, url: String) -> Result<HomeserverInfo> {
    state
        .app
        .clients()
        .probe_homeserver(&url)
        .await
        .map_err(sanitize_err("Failed to probe homeserver"))
}

async fn login_password(
    state: &AppState,
    homeserver_url: String,
    username: String,
    password: zeroize::Zeroizing<String>,
) -> Result<LoginResult> {
    let result = state
        .app
        .clients()
        .login_password(&homeserver_url, &username, &password)
        .await
        .map_err(sanitize_err("Login failed"))?;

    if let LoginResult::Success { ref client_id } = result {
        state
            .app
            .clients()
            .start_sync(client_id)
            .await
            .map_err(sanitize_err("Failed to start sync"))?;
        schedule_voice_maintenance(state, client_id);
    }

    Ok(result)
}

async fn login_sso_token(
    state: &AppState,
    attempt_id: String,
    homeserver_url: String,
    login_token: zeroize::Zeroizing<String>,
) -> Result<LoginResult> {
    let result = state
        .app
        .clients()
        .complete_sso_login(&attempt_id, &homeserver_url, &login_token)
        .await
        .map_err(sanitize_err("Login failed"))?;

    start_login_sync(state, &result).await?;
    Ok(result)
}

async fn start_login_sync(state: &AppState, result: &LoginResult) -> Result<()> {
    if let LoginResult::Success { client_id } = result {
        state
            .app
            .clients()
            .start_sync(client_id)
            .await
            .map_err(sanitize_err("Failed to start sync"))?;
        schedule_voice_maintenance(state, client_id);
    }
    Ok(())
}

async fn request_password_reset_email(
    state: &AppState,
    homeserver_url: String,
    email: String,
    client_secret: zeroize::Zeroizing<String>,
    send_attempt: u32,
) -> Result<PasswordResetEmailResult> {
    state
        .app
        .clients()
        .request_password_reset_email(&homeserver_url, &email, &client_secret, send_attempt)
        .await
        .map_err(sanitize_err("Failed to send password reset email"))
}

async fn reset_password_with_email_token(
    state: &AppState,
    homeserver_url: String,
    new_password: zeroize::Zeroizing<String>,
    client_secret: zeroize::Zeroizing<String>,
    sid: zeroize::Zeroizing<String>,
) -> Result<()> {
    state
        .app
        .clients()
        .reset_password_with_email_token(&homeserver_url, &new_password, &client_secret, &sid)
        .await
        .map_err(sanitize_err("Failed to reset password"))
}

async fn submit_password_reset_token(
    state: &AppState,
    submit_url: String,
    client_secret: zeroize::Zeroizing<String>,
    sid: zeroize::Zeroizing<String>,
    token: zeroize::Zeroizing<String>,
) -> Result<()> {
    state
        .app
        .clients()
        .submit_password_reset_token(&submit_url, &client_secret, &sid, &token)
        .await
        .map_err(sanitize_err("Failed to validate password reset token"))
}

async fn change_password(
    state: &AppState,
    client_id: String,
    current_password: zeroize::Zeroizing<String>,
    new_password: zeroize::Zeroizing<String>,
) -> Result<()> {
    state
        .app
        .clients()
        .change_password(&client_id, &current_password, &new_password)
        .await
        .map_err(|error| {
            let projected = project_core_error(error);
            tracing::error!(error_kind = ?projected.kind, "Failed to change password");
            projected
        })
}

async fn logout(state: &AppState, client_id: String) -> Result<LogoutOutcome> {
    let outcome = state
        .app
        .clients()
        .logout(&client_id)
        .await
        .map_err(sanitize_err("Logout failed"))?;
    if state.download_staging_dir.is_some() {
        if let Err(error) = super::media::purge_client_download_partials(state, &client_id).await {
            tracing::warn!(
                error_kind = ?error.kind,
                "Failed to purge staged media download partials during logout"
            );
        }
    } else {
        let _ = state.cancel_downloads_for_client(&client_id);
    }
    Ok(outcome)
}

fn is_logged_in(state: &AppState) -> bool {
    state.app.clients().is_logged_in()
}

async fn restore_sessions(state: &AppState) -> SessionRestoreReport {
    let restored = state.app.clients().restore_sessions_with_status().await;
    for client_id in &restored.client_ids {
        schedule_voice_maintenance(state, client_id);
    }
    restored
}
