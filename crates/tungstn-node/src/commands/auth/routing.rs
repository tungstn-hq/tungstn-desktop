//! Typed wire contracts and static router for authentication commands.

use std::sync::Arc;

use super::qr;
use tungstn_ipc_types::{
    HomeserverInfo, LoginResult, LogoutOutcome, OAuthAuthorization, PasswordResetEmailResult,
    QrLoginAttempt, QrLoginContinuation, QrLoginProgress, SessionRestoreReport,
    TokenRegistrationResult,
};

use crate::command_registry::AcceptAnyArgs;
use crate::error::Result;
use crate::state::AppState;

// Concrete DTO identifiers stay `A` so Serde preserves the legacy anonymous-struct diagnostics.
mod probe_homeserver_request {
    #[derive(serde::Deserialize)]
    pub(super) struct A {
        pub(super) url: String,
    }
}
use probe_homeserver_request::A as ProbeHomeserverRequest;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterWithTokenRequest {
    homeserver_url: String,
    username: String,
    password: zeroize::Zeroizing<String>,
    registration_token: zeroize::Zeroizing<String>,
    session: Option<String>,
}

mod login_password_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) homeserver_url: String,
        pub(super) username: String,
        pub(super) password: zeroize::Zeroizing<String>,
    }
}
use login_password_request::A as LoginPasswordRequest;

mod login_sso_token_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) attempt_id: String,
        pub(super) homeserver_url: String,
        pub(super) login_token: zeroize::Zeroizing<String>,
    }
}
use login_sso_token_request::A as LoginSsoTokenRequest;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrepareSsoLoginRequest {
    attempt_id: String,
    homeserver_url: String,
    redirect_url: String,
    idp_id: Option<String>,
    #[serde(default)]
    registration: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelSsoLoginRequest {
    attempt_id: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrepareOAuthLoginRequest {
    attempt_id: String,
    homeserver_url: String,
    redirect_url: String,
    #[serde(default)]
    registration: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompleteOAuthLoginRequest {
    attempt_id: String,
    callback_url: zeroize::Zeroizing<String>,
}

fn handle_begin_oauth_login(state: &Arc<AppState>, _request: AcceptAnyArgs) -> Result<String> {
    Ok(state.app.clients().begin_oauth_login())
}

async fn handle_prepare_oauth_login(
    state: &Arc<AppState>,
    request: PrepareOAuthLoginRequest,
) -> Result<OAuthAuthorization> {
    state
        .app
        .clients()
        .prepare_oauth_login(
            &request.attempt_id,
            &request.homeserver_url,
            &request.redirect_url,
            request.registration,
        )
        .await
        .map_err(super::sanitize_err("Unable to prepare browser sign-in"))
}

async fn handle_cancel_oauth_login(
    state: &Arc<AppState>,
    request: CancelSsoLoginRequest,
) -> Result<()> {
    state
        .app
        .clients()
        .cancel_oauth_login(&request.attempt_id)
        .await;
    Ok(())
}

async fn handle_complete_oauth_login(
    state: &Arc<AppState>,
    request: CompleteOAuthLoginRequest,
) -> Result<LoginResult> {
    let result = state
        .app
        .clients()
        .complete_oauth_login(&request.attempt_id, &request.callback_url)
        .await
        .map_err(super::sanitize_err("Browser sign-in failed"))?;
    super::start_login_sync(state, &result).await?;
    Ok(result)
}

mod request_password_reset_email_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) homeserver_url: String,
        pub(super) email: String,
        pub(super) client_secret: zeroize::Zeroizing<String>,
        pub(super) send_attempt: u32,
    }
}
use request_password_reset_email_request::A as RequestPasswordResetEmailRequest;

mod reset_password_with_email_token_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) homeserver_url: String,
        pub(super) new_password: zeroize::Zeroizing<String>,
        pub(super) client_secret: zeroize::Zeroizing<String>,
        pub(super) sid: zeroize::Zeroizing<String>,
    }
}
use reset_password_with_email_token_request::A as ResetPasswordWithEmailTokenRequest;

mod submit_password_reset_token_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) submit_url: String,
        pub(super) client_secret: zeroize::Zeroizing<String>,
        pub(super) sid: zeroize::Zeroizing<String>,
        pub(super) token: zeroize::Zeroizing<String>,
    }
}
use submit_password_reset_token_request::A as SubmitPasswordResetTokenRequest;

mod change_password_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) current_password: zeroize::Zeroizing<String>,
        pub(super) new_password: zeroize::Zeroizing<String>,
    }
}
use change_password_request::A as ChangePasswordRequest;

mod logout_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
    }
}
use logout_request::A as LogoutRequest;

async fn handle_probe_homeserver(
    state: &Arc<AppState>,
    request: ProbeHomeserverRequest,
) -> Result<HomeserverInfo> {
    super::probe_homeserver(state, request.url).await
}

async fn handle_probe_token_registration(
    state: &Arc<AppState>,
    request: ProbeHomeserverRequest,
) -> Result<bool> {
    state
        .app
        .clients()
        .probe_token_registration(&request.url)
        .await
        .map_err(super::sanitize_err("Unable to check token registration"))
}

async fn handle_register_with_token(
    state: &Arc<AppState>,
    request: RegisterWithTokenRequest,
) -> Result<TokenRegistrationResult> {
    state
        .app
        .clients()
        .register_with_token(
            &request.homeserver_url,
            &request.username,
            &request.password,
            &request.registration_token,
            request.session,
        )
        .await
        .map_err(super::sanitize_err("Unable to create account"))
}

async fn handle_login_password(
    state: &Arc<AppState>,
    request: LoginPasswordRequest,
) -> Result<LoginResult> {
    super::login_password(
        state,
        request.homeserver_url,
        request.username,
        request.password,
    )
    .await
}

async fn handle_login_sso_token(
    state: &Arc<AppState>,
    request: LoginSsoTokenRequest,
) -> Result<LoginResult> {
    super::login_sso_token(
        state,
        request.attempt_id,
        request.homeserver_url,
        request.login_token,
    )
    .await
}

fn handle_begin_sso_login(state: &Arc<AppState>, _request: AcceptAnyArgs) -> Result<String> {
    Ok(state.app.clients().begin_sso_login())
}

async fn handle_prepare_sso_login(
    state: &Arc<AppState>,
    request: PrepareSsoLoginRequest,
) -> Result<String> {
    state
        .app
        .clients()
        .prepare_sso_login(
            &request.attempt_id,
            &request.homeserver_url,
            &request.redirect_url,
            request.idp_id.as_deref(),
            request.registration,
        )
        .await
        .map_err(super::sanitize_err("Unable to prepare browser sign-in"))
}

fn handle_cancel_sso_login(state: &Arc<AppState>, request: CancelSsoLoginRequest) -> Result<()> {
    state.app.clients().cancel_sso_login(&request.attempt_id);
    Ok(())
}

async fn handle_request_password_reset_email(
    state: &Arc<AppState>,
    request: RequestPasswordResetEmailRequest,
) -> Result<PasswordResetEmailResult> {
    super::request_password_reset_email(
        state,
        request.homeserver_url,
        request.email,
        request.client_secret,
        request.send_attempt,
    )
    .await
}

async fn handle_reset_password_with_email_token(
    state: &Arc<AppState>,
    request: ResetPasswordWithEmailTokenRequest,
) -> Result<()> {
    super::reset_password_with_email_token(
        state,
        request.homeserver_url,
        request.new_password,
        request.client_secret,
        request.sid,
    )
    .await
}

async fn handle_submit_password_reset_token(
    state: &Arc<AppState>,
    request: SubmitPasswordResetTokenRequest,
) -> Result<()> {
    super::submit_password_reset_token(
        state,
        request.submit_url,
        request.client_secret,
        request.sid,
        request.token,
    )
    .await
}

async fn handle_change_password(
    state: &Arc<AppState>,
    request: ChangePasswordRequest,
) -> Result<()> {
    super::change_password(
        state,
        request.client_id,
        request.current_password,
        request.new_password,
    )
    .await
}

async fn handle_logout(state: &Arc<AppState>, request: LogoutRequest) -> Result<LogoutOutcome> {
    super::logout(state, request.client_id).await
}

fn handle_is_logged_in(state: &Arc<AppState>, _request: AcceptAnyArgs) -> Result<bool> {
    Ok(super::is_logged_in(state))
}

#[derive(serde::Serialize)]
#[serde(untagged)]
enum RestoreSessionsResponse {
    Report(SessionRestoreReport),
    Legacy(Vec<String>),
}

async fn handle_restore_sessions(
    state: &Arc<AppState>,
    request: serde_json::Value,
) -> Result<RestoreSessionsResponse> {
    let report = super::restore_sessions(state).await;
    // This legacy command accepts arbitrary JSON. Only the explicit status flag changes its reply.
    if request
        .get("includeStatus")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
    {
        return Ok(RestoreSessionsResponse::Report(report));
    }
    if report.needs_retry && report.client_ids.is_empty() {
        return Err(crate::error::CommandError::new(
            crate::error::ErrorKind::Storage,
            "Could not restore saved accounts",
        ));
    }
    Ok(RestoreSessionsResponse::Legacy(report.client_ids))
}

crate::command_registry::declare_mixed_commands! {
    PROBE_HOMESERVER {
        visibility: Public,
        id: "probe_homeserver",
        request: ProbeHomeserverRequest,
        response: HomeserverInfo,
        handler: Async(handle_probe_homeserver)
    },
    PROBE_TOKEN_REGISTRATION {
        visibility: Public,
        id: "probe_token_registration",
        request: ProbeHomeserverRequest,
        response: bool,
        handler: Async(handle_probe_token_registration)
    },
    REGISTER_WITH_TOKEN {
        visibility: Public,
        id: "register_with_token",
        request: RegisterWithTokenRequest,
        response: TokenRegistrationResult,
        handler: Async(handle_register_with_token)
    },
    LOGIN_PASSWORD {
        visibility: Public,
        id: "login_password",
        request: LoginPasswordRequest,
        response: LoginResult,
        handler: Async(handle_login_password)
    },
    LOGIN_SSO_TOKEN {
        visibility: Public,
        id: "login_sso_token",
        request: LoginSsoTokenRequest,
        response: LoginResult,
        handler: Async(handle_login_sso_token)
    },
    BEGIN_SSO_LOGIN {
        visibility: Public,
        id: "begin_sso_login",
        request: AcceptAnyArgs,
        response: String,
        handler: Sync(handle_begin_sso_login)
    },
    PREPARE_SSO_LOGIN {
        visibility: Public,
        id: "prepare_sso_login",
        request: PrepareSsoLoginRequest,
        response: String,
        handler: Async(handle_prepare_sso_login)
    },
    CANCEL_SSO_LOGIN {
        visibility: Public,
        id: "cancel_sso_login",
        request: CancelSsoLoginRequest,
        response: (),
        handler: Sync(handle_cancel_sso_login)
    },
    BEGIN_OAUTH_LOGIN {
        visibility: Public,
        id: "begin_oauth_login",
        request: AcceptAnyArgs,
        response: String,
        handler: Sync(handle_begin_oauth_login)
    },
    PREPARE_OAUTH_LOGIN {
        visibility: Public,
        id: "prepare_oauth_login",
        request: PrepareOAuthLoginRequest,
        response: OAuthAuthorization,
        handler: Async(handle_prepare_oauth_login)
    },
    COMPLETE_OAUTH_LOGIN {
        visibility: Public,
        id: "complete_oauth_login",
        request: CompleteOAuthLoginRequest,
        response: LoginResult,
        handler: Async(handle_complete_oauth_login)
    },
    CANCEL_OAUTH_LOGIN {
        visibility: Public,
        id: "cancel_oauth_login",
        request: CancelSsoLoginRequest,
        response: (),
        handler: Async(handle_cancel_oauth_login)
    },
    BEGIN_QR_LOGIN {
        visibility: Public,
        id: "begin_qr_login",
        request: qr::BeginRequest,
        response: String,
        handler: Sync(qr::begin)
    },
    QR_LOGIN_STATUS {
        visibility: Public,
        id: "qr_login_status",
        request: qr::AttemptRequest,
        response: QrLoginProgress,
        handler: Sync(qr::status)
    },
    LIST_QR_LOGINS {
        visibility: Public,
        id: "list_qr_logins",
        request: AcceptAnyArgs,
        response: Vec<QrLoginAttempt>,
        handler: Sync(qr::list)
    },
    CONTINUE_QR_LOGIN {
        visibility: Public,
        id: "continue_qr_login",
        request: qr::AttemptRequest,
        response: QrLoginContinuation,
        handler: Async(qr::continuation)
    },
    SUBMIT_QR_LOGIN_CODE {
        visibility: Public,
        id: "submit_qr_login_code",
        request: qr::CheckCodeRequest,
        response: (),
        handler: Async(qr::submit_code)
    },
    CANCEL_QR_LOGIN {
        visibility: Public,
        id: "cancel_qr_login",
        request: qr::AttemptRequest,
        response: (),
        handler: Sync(qr::cancel)
    },
    RELEASE_QR_LOGIN {
        visibility: Public,
        id: "release_qr_login",
        request: qr::AttemptRequest,
        response: (),
        handler: Sync(qr::release)
    },
    REQUEST_PASSWORD_RESET_EMAIL {
        visibility: Public,
        id: "request_password_reset_email",
        request: RequestPasswordResetEmailRequest,
        response: PasswordResetEmailResult,
        handler: Async(handle_request_password_reset_email)
    },
    RESET_PASSWORD_WITH_EMAIL_TOKEN {
        visibility: Public,
        id: "reset_password_with_email_token",
        request: ResetPasswordWithEmailTokenRequest,
        response: (),
        handler: Async(handle_reset_password_with_email_token)
    },
    SUBMIT_PASSWORD_RESET_TOKEN {
        visibility: Public,
        id: "submit_password_reset_token",
        request: SubmitPasswordResetTokenRequest,
        response: (),
        handler: Async(handle_submit_password_reset_token)
    },
    CHANGE_PASSWORD {
        visibility: Public,
        id: "change_password",
        request: ChangePasswordRequest,
        response: (),
        handler: Async(handle_change_password)
    },
    LOGOUT {
        visibility: Public,
        id: "logout",
        request: LogoutRequest,
        response: LogoutOutcome,
        handler: Async(handle_logout)
    },
    IS_LOGGED_IN {
        visibility: Public,
        id: "is_logged_in",
        request: AcceptAnyArgs,
        response: bool,
        handler: Sync(handle_is_logged_in)
    },
    RESTORE_SESSIONS {
        visibility: Public,
        id: "restore_sessions",
        request: serde_json::Value,
        response: RestoreSessionsResponse,
        handler: Async(handle_restore_sessions)
    },
}
