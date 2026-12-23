use crate::client::ClientManager;
use crate::error::{CoreError, PasswordResetError, Result};
use matrix_sdk::ruma::{
    ClientSecret, SessionId, UInt,
    api::client::{
        account::{change_password, request_password_change_token_via_email},
        uiaa::AuthData,
    },
    serde::JsonObject,
};
use serde::Serialize;
use serde_json::Value as JsonValue;
use tungstn_ipc_types::PasswordResetEmailResult;

use super::{
    client_factory::AuthenticationClientBuildRequest, homeserver::validate_homeserver_url,
};

fn send_attempt_uint(value: u32) -> Result<UInt> {
    UInt::new(u64::from(value)).ok_or_else(|| PasswordResetError::InvalidSendAttempt.into())
}

fn email_identity_auth(
    sid: &str,
    client_secret: &str,
    uiaa_session: Option<String>,
) -> Result<AuthData> {
    let sid = SessionId::parse(sid)?;
    let client_secret = ClientSecret::parse(client_secret)?;

    let mut threepid_creds = JsonObject::new();
    threepid_creds.insert("sid".to_owned(), sid.to_string().into());
    threepid_creds.insert("client_secret".to_owned(), client_secret.to_string().into());

    let mut data = JsonObject::new();
    data.insert(
        "threepid_creds".to_owned(),
        JsonValue::Object(threepid_creds),
    );

    Ok(AuthData::new("m.login.email.identity", uiaa_session, data)?)
}

fn password_reset_request(
    new_password: &str,
    sid: &str,
    client_secret: &str,
    uiaa_session: Option<String>,
) -> Result<change_password::v3::Request> {
    let mut request = change_password::v3::Request::new(new_password.to_owned());
    request.auth = Some(email_identity_auth(sid, client_secret, uiaa_session)?);
    Ok(request)
}

fn password_reset_auth_error(error: matrix_sdk::HttpError) -> CoreError {
    let Some(uiaa_info) = error.as_uiaa_response() else {
        return error.into();
    };
    let message = uiaa_info
        .auth_error
        .as_ref()
        .map(|auth_error| auth_error.message.clone())
        .unwrap_or_else(|| "Confirm the recovery email before resetting your password.".to_owned());
    PasswordResetError::Authentication {
        message,
        source: error,
    }
    .into()
}

#[derive(Serialize)]
struct SubmitTokenRequest<'a> {
    sid: &'a str,
    client_secret: &'a str,
    token: &'a str,
}

impl ClientManager {
    pub async fn request_password_reset_email(
        &self,
        homeserver_url: &str,
        email: &str,
        client_secret: &str,
        send_attempt: u32,
    ) -> Result<PasswordResetEmailResult> {
        let url = validate_homeserver_url(homeserver_url)?;
        let client_secret = ClientSecret::parse(client_secret)?;
        let client = self
            .authentication_client_factory
            .build(AuthenticationClientBuildRequest::in_memory(url))
            .await?;

        let request = request_password_change_token_via_email::v3::Request::new(
            client_secret,
            email.to_owned(),
            send_attempt_uint(send_attempt)?,
        );
        let response = client.send(request).await?;

        Ok(PasswordResetEmailResult {
            sid: response.sid.to_string(),
            submit_url: response.submit_url,
        })
    }

    pub async fn reset_password_with_email_token(
        &self,
        homeserver_url: &str,
        new_password: &str,
        client_secret: &str,
        sid: &str,
    ) -> Result<()> {
        let url = validate_homeserver_url(homeserver_url)?;
        let client = self
            .authentication_client_factory
            .build(AuthenticationClientBuildRequest::in_memory(url))
            .await?;

        let request = password_reset_request(new_password, sid, client_secret, None)?;
        match client.send(request).await {
            Ok(_) => Ok(()),
            Err(error) => {
                let Some(uiaa_info) = error.as_uiaa_response() else {
                    return Err(error.into());
                };
                let Some(session) = uiaa_info.session.clone() else {
                    return Err(error.into());
                };
                if uiaa_info.auth_error.is_some() {
                    return Err(password_reset_auth_error(error));
                }

                let request =
                    password_reset_request(new_password, sid, client_secret, Some(session))?;
                match client.send(request).await {
                    Ok(_) => Ok(()),
                    Err(error) => Err(password_reset_auth_error(error)),
                }
            }
        }
    }

    pub async fn submit_password_reset_token(
        &self,
        submit_url: &str,
        client_secret: &str,
        sid: &str,
        token: &str,
    ) -> Result<()> {
        let url = validate_homeserver_url(submit_url)?;
        let _client_secret = ClientSecret::parse(client_secret)?;
        let _sid = SessionId::parse(sid)?;

        let response = crate::net::ssrf::public_client()?
            .post(url)
            .json(&SubmitTokenRequest {
                sid,
                client_secret,
                token,
            })
            .send()
            .await?;

        if !response.status().is_success() {
            let status = response.status();
            let bytes = crate::net::ssrf::read_limited(response, 16 * 1024).await?;
            let body = String::from_utf8_lossy(&bytes).into_owned();
            return Err(PasswordResetError::TokenValidation { status, body }.into());
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{email_identity_auth, send_attempt_uint};

    #[test]
    fn validates_client_secret_and_session_id() {
        assert!(email_identity_auth("sid_1", "secret_1", None).is_ok());
        assert!(email_identity_auth("sid/1", "secret_1", None).is_err());
        assert!(email_identity_auth("sid_1", "secret/1", None).is_err());
    }

    #[test]
    fn accepts_u32_send_attempts() {
        assert_eq!(
            send_attempt_uint(0).expect("zero is a valid UIAA attempt count"),
            matrix_sdk::ruma::uint!(0)
        );
        assert_eq!(
            send_attempt_uint(3).expect("three is a valid UIAA attempt count"),
            matrix_sdk::ruma::uint!(3)
        );
    }
}
