use crate::auth::client_factory::{AuthenticationClientBuildRequest, AuthenticationClientFactory};
use crate::client::ClientManager;
use crate::error::{CoreError, PasswordChangeError, Result};
use matrix_sdk::ruma::api::client::{account::change_password, uiaa};
use matrix_sdk::ruma::assign;

fn password_auth_data(
    user_id: String,
    current_password: &str,
    session: Option<String>,
) -> uiaa::AuthData {
    uiaa::AuthData::Password(assign!(
        uiaa::Password::new(
            uiaa::MatrixUserIdentifier::new(user_id).into(),
            current_password.to_owned()
        ),
        {
            session,
        }
    ))
}

fn password_change_request(
    new_password: &str,
    auth: Option<uiaa::AuthData>,
) -> change_password::v3::Request {
    let mut request = change_password::v3::Request::new(new_password.to_owned());
    request.logout_devices = false;
    request.auth = auth;
    request
}

async fn verify_new_password_login(
    authentication_client_factory: &dyn AuthenticationClientFactory,
    homeserver_url: &url::Url,
    user_id: &str,
    new_password: &str,
) -> Result<()> {
    let client = authentication_client_factory
        .build(AuthenticationClientBuildRequest::in_memory(
            homeserver_url.clone(),
        ))
        .await?;

    client
        .matrix_auth()
        .login_username(user_id, new_password)
        .initial_device_display_name("Tungstn Password Check")
        .send()
        .await
        .map_err(|source| PasswordChangeError::VerificationLogin { source })?;

    if let Err(error) = client.matrix_auth().logout().await {
        tracing::warn!("Failed to log out password-change verification session: {error}");
    }

    Ok(())
}

impl ClientManager {
    /// Change the account password using Matrix UIA password auth.
    pub async fn change_password(
        &self,
        client_id: &str,
        current_password: &str,
        new_password: &str,
    ) -> Result<()> {
        if current_password.is_empty() {
            return Err(PasswordChangeError::CurrentPasswordRequired.into());
        }
        if new_password.is_empty() {
            return Err(PasswordChangeError::NewPasswordRequired.into());
        }

        let session = self
            .get_client(client_id)
            .ok_or_else(|| CoreError::ClientNotFound(client_id.to_owned()))?;
        let user_id = session
            .client
            .user_id()
            .ok_or(PasswordChangeError::NotLoggedIn)?
            .to_string();
        let homeserver_url = session.client.homeserver().clone();

        match session
            .client
            .send(password_change_request(new_password, None))
            .await
        {
            Ok(_) => {
                verify_new_password_login(
                    self.authentication_client_factory.as_ref(),
                    &homeserver_url,
                    &user_id,
                    new_password,
                )
                .await
            }
            Err(error) => {
                let Some(info) = error.as_uiaa_response() else {
                    return Err(error.into());
                };

                let auth_data =
                    password_auth_data(user_id.clone(), current_password, info.session.clone());
                session
                    .client
                    .send(password_change_request(new_password, Some(auth_data)))
                    .await?;
                verify_new_password_login(
                    self.authentication_client_factory.as_ref(),
                    &homeserver_url,
                    &user_id,
                    new_password,
                )
                .await
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{password_auth_data, password_change_request, verify_new_password_login};
    use crate::auth::{
        client_factory::AuthenticationClientBuildRequest,
        test_support::{RecordingAuthenticationClientFactory, accepted_local_url},
    };
    use crate::error::{CoreError, PasswordChangeError};
    use matrix_sdk::{
        ruma::api::client::uiaa::{AuthData, UserIdentifier},
        test_utils::mocks::MatrixMockServer,
    };
    use serde_json::{Value, json};
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{header, method, path},
    };

    #[test]
    fn password_auth_uses_full_user_id() {
        let auth = password_auth_data(
            "@alice:example.org".to_owned(),
            "current-password",
            Some("uiaa-session".to_owned()),
        );

        let AuthData::Password(password) = auth else {
            panic!("expected password auth data");
        };
        let UserIdentifier::Matrix(identifier) = password.identifier else {
            panic!("expected matrix user identifier");
        };

        assert_eq!(identifier.user, "@alice:example.org");
        assert_eq!(password.session.as_deref(), Some("uiaa-session"));
    }

    #[test]
    fn password_change_request_keeps_existing_sessions() {
        let request = password_change_request("new-password", None);

        assert!(!request.logout_devices);
        assert!(request.auth.is_none());
    }

    #[tokio::test]
    async fn password_verification_logs_in_with_new_credentials_then_logs_out() -> crate::Result<()>
    {
        const ACCESS_TOKEN: &str = "password-verification-access-token";
        const LOGIN_PATH: &str = "/_matrix/client/v3/login";
        const LOGOUT_PATH: &str = "/_matrix/client/v3/logout";

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().unlogged().build().await;
        Mock::given(method("POST"))
            .and(path(LOGIN_PATH))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "access_token": ACCESS_TOKEN,
                "device_id": "PASSWORD_CHECK_DEVICE",
                "home_server": "example.org",
                "user_id": "@alice:example.org"
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path(LOGOUT_PATH))
            .and(header(
                "authorization",
                format!("Bearer {ACCESS_TOKEN}").as_str(),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(1)
            .mount(&server)
            .await;

        let homeserver_url = url::Url::parse(&accepted_local_url(&server))?;
        let factory = RecordingAuthenticationClientFactory::returning(Ok(client));
        verify_new_password_login(
            &factory,
            &homeserver_url,
            "@alice:example.org",
            "new-password",
        )
        .await?;

        assert_eq!(
            factory.requests(),
            vec![AuthenticationClientBuildRequest::in_memory(
                homeserver_url.clone()
            )]
        );

        let requests = server
            .received_requests()
            .await
            .expect("request recording should be enabled");
        let login_request = requests
            .iter()
            .find(|request| request.url.path() == LOGIN_PATH)
            .expect("password verification should issue a login request");
        let login_body: Value = login_request
            .body_json()
            .expect("login request should contain JSON");
        assert_eq!(
            login_body,
            json!({
                "type": "m.login.password",
                "identifier": {
                    "type": "m.id.user",
                    "user": "@alice:example.org"
                },
                "password": "new-password",
                "initial_device_display_name": "Tungstn Password Check"
            })
        );

        let relevant_requests = requests
            .iter()
            .filter(|request| matches!(request.url.path(), LOGIN_PATH | LOGOUT_PATH))
            .map(|request| (request.method.as_str(), request.url.path()))
            .collect::<Vec<_>>();
        assert_eq!(
            relevant_requests,
            vec![("POST", LOGIN_PATH), ("POST", LOGOUT_PATH)]
        );

        Ok(())
    }

    #[tokio::test]
    async fn password_verification_failure_message_is_stable() -> crate::Result<()> {
        const LOGIN_PATH: &str = "/_matrix/client/v3/login";

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().unlogged().build().await;
        Mock::given(method("POST"))
            .and(path(LOGIN_PATH))
            .respond_with(ResponseTemplate::new(403).set_body_json(json!({
                "errcode": "M_FORBIDDEN",
                "error": "New password was rejected"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let homeserver_url = url::Url::parse(&accepted_local_url(&server))?;
        let factory = RecordingAuthenticationClientFactory::returning(Ok(client));
        let error = verify_new_password_login(
            &factory,
            &homeserver_url,
            "@alice:example.org",
            "rejected-password",
        )
        .await
        .expect_err("password verification should report the rejected login");

        assert_eq!(
            error.to_string(),
            "Password change was accepted by the homeserver, but Tungstn could not sign in with \
             the new password."
        );
        assert!(!error.to_string().contains("New password was rejected"));
        assert!(matches!(
            &error,
            CoreError::PasswordChange(PasswordChangeError::VerificationLogin { .. })
        ));
        let source = std::error::Error::source(&error).expect("password-change error source");
        assert!(
            source.source().is_some(),
            "the Matrix SDK login error remains in the causal chain"
        );

        Ok(())
    }

    #[tokio::test]
    async fn password_verification_propagates_factory_error_before_login() -> crate::Result<()> {
        let server = MatrixMockServer::new().await;
        let homeserver_url = url::Url::parse(&accepted_local_url(&server))?;
        let factory = RecordingAuthenticationClientFactory::returning(Err(CoreError::msg(
            "password verification client construction failed",
        )));

        let result = verify_new_password_login(
            &factory,
            &homeserver_url,
            "@alice:example.org",
            "new-password",
        )
        .await;

        let Err(error) = result else {
            panic!("factory failure must propagate");
        };
        assert_eq!(
            error.to_string(),
            "password verification client construction failed"
        );
        assert_eq!(
            factory.requests(),
            vec![AuthenticationClientBuildRequest::in_memory(
                homeserver_url.clone()
            )]
        );
        assert!(
            server
                .received_requests()
                .await
                .expect("request recording should be enabled")
                .is_empty()
        );

        Ok(())
    }
}
