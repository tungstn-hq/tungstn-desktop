use std::time::Duration;

use matrix_sdk::{
    Client, HttpError,
    config::RequestConfig,
    ruma::api::{
        client::{
            account::register::v3::Response,
            uiaa::{AuthFlow, AuthType, UiaaInfo},
        },
        error::{ErrorCode, ErrorKind},
    },
};
use tracing::instrument::WithSubscriber;
use tungstn_ipc_types::{TokenRegistrationFailure as Failure, TokenRegistrationResult as Outcome};

use super::{
    client_factory::AuthenticationClientBuildRequest, homeserver::validate_homeserver_base_url,
};
use crate::{client::ClientManager, error::Result};

mod request;
use request::{RegistrationAuth, RegistrationRequest};

#[cfg(test)]
mod tests;

fn token_flow(challenge: &UiaaInfo) -> Option<&AuthFlow> {
    challenge
        .flows
        .iter()
        .filter(|flow| {
            flow.stages.contains(&AuthType::RegistrationToken)
                && flow
                    .stages
                    .iter()
                    .all(|stage| matches!(stage, AuthType::RegistrationToken | AuthType::Dummy))
        })
        .min_by_key(|flow| flow.stages.len())
}

async fn send_registration(
    client: &Client,
    request: RegistrationRequest,
) -> std::result::Result<Response, HttpError> {
    // The SDK logs raw UIA errors, which can echo a submitted token or password.
    async {
        client
            .send(request)
            .with_request_config(
                // A dropped response can follow a successful use of a single-use token.
                RequestConfig::new()
                    .disable_retry()
                    .timeout(Duration::from_secs(30)),
            )
            .await
    }
    .with_subscriber(tracing::Dispatch::none())
    .await
}

fn registration_failure(
    error: &HttpError,
    token_submitted: bool,
    session: Option<String>,
) -> Outcome {
    let code = error
        .as_uiaa_response()
        .and_then(|info| info.auth_error.as_ref())
        .map(|body| &body.kind)
        .or_else(|| error.client_api_error_kind())
        .map(ErrorKind::errcode);
    let reason = match code {
        Some(ErrorCode::UserInUse) => Failure::UsernameTaken,
        Some(ErrorCode::InvalidUsername | ErrorCode::Exclusive) => Failure::InvalidUsername,
        Some(ErrorCode::WeakPassword) => Failure::WeakPassword,
        Some(ErrorCode::LimitExceeded) => Failure::RateLimited,
        Some(ErrorCode::Forbidden | ErrorCode::Unauthorized) if token_submitted => {
            Failure::TokenRejected
        }
        Some(ErrorCode::Forbidden | ErrorCode::Unrecognized) => Failure::Unsupported,
        _ => Failure::Other,
    };
    // A 400 from a resumed session can mean that the homeserver expired it.
    let session = session.filter(|_| {
        !error
            .as_client_api_error()
            .is_some_and(|err| err.status_code.as_u16() == 400)
    });
    Outcome::Failed { reason, session }
}

impl ClientManager {
    async fn token_registration_client(&self, homeserver_url: &str) -> Result<Client> {
        let url = validate_homeserver_base_url(homeserver_url)?;
        self.authentication_client_factory
            .build(AuthenticationClientBuildRequest::in_memory(url))
            .await
    }

    /// Inspect registration only when the user opens account creation.
    pub async fn probe_token_registration(&self, homeserver_url: &str) -> Result<bool> {
        let client = self.token_registration_client(homeserver_url).await?;
        match send_registration(&client, RegistrationRequest::new()).await {
            Err(error) => {
                if let Some(info) = error.as_uiaa_response() {
                    return Ok(info.auth_error.is_none() && token_flow(info).is_some());
                }
                if error.is_endpoint_not_implemented()
                    || error.as_client_api_error().is_some_and(|err| {
                        matches!(err.status_code.as_u16(), 400 | 403 | 404 | 405)
                    })
                {
                    return Ok(false);
                }
                Err(error.into())
            }
            Ok(_) => Ok(false),
        }
    }

    pub async fn register_with_token(
        &self,
        homeserver_url: &str,
        username: &str,
        password: &str,
        token: &str,
        mut session: Option<String>,
    ) -> Result<Outcome> {
        let client = self.token_registration_client(homeserver_url).await?;
        let mut request = RegistrationRequest::new();
        request.username = Some(username.to_owned());
        request.password = Some(password.to_owned());
        // Recover the current stage before resubmitting a token after an interrupted request.
        request.auth = session.clone().map(RegistrationAuth::resume);
        let mut submitted = Vec::new();
        loop {
            let error = match send_registration(&client, request.clone()).await {
                Ok(response) => {
                    return Ok(Outcome::Created {
                        user_id: response.user_id.to_string(),
                    });
                }
                Err(error) => error,
            };
            let Some(info) = error
                .as_uiaa_response()
                .filter(|info| info.auth_error.is_none())
            else {
                return Ok(registration_failure(
                    &error,
                    submitted.last() == Some(&AuthType::RegistrationToken),
                    session,
                ));
            };
            if session.is_some() && session != info.session {
                return Ok(Outcome::Failed {
                    reason: Failure::Unsupported,
                    session: None,
                });
            }
            let next = token_flow(info).and_then(|flow| {
                flow.stages
                    .iter()
                    .find(|stage| !info.completed.contains(stage))
            });
            let Some(stage) = next.filter(|stage| !submitted.contains(stage)) else {
                return Ok(Outcome::Failed {
                    reason: Failure::Unsupported,
                    session: None,
                });
            };
            session.clone_from(&info.session);
            request.auth = Some(RegistrationAuth::stage(
                stage.clone(),
                session.clone(),
                token,
            ));
            submitted.push(stage.clone());
        }
    }
}
