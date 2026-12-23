use std::time::Instant;

use matrix_sdk::{
    authentication::oauth::registration::{
        ApplicationType, ClientMetadata, Localized, OAuthGrantType,
    },
    ruma::api::client::discovery::get_authorization_server_metadata::v1::Prompt,
};
use tungstn_ipc_types::OAuthAuthorization;

use super::{ATTEMPT_LIFETIME, PreparedLogin, callback};
use crate::{
    auth::{
        client_factory::AuthenticationClientBuildRequest, homeserver::validate_homeserver_base_url,
    },
    client::ClientManager,
    error::{CoreError, Result},
};

// Product information URL supplied by the project owner for native registration.
const CLIENT_INFORMATION_URL: &str = "https://tungstn.io/";

impl ClientManager {
    pub async fn prepare_oauth_login(
        &self,
        attempt_id: &str,
        homeserver_url: &str,
        redirect_url: &str,
        registration: bool,
    ) -> Result<OAuthAuthorization> {
        let client_uri = url::Url::parse(CLIENT_INFORMATION_URL)?;
        self.prepare_oauth_with_client_uri(
            attempt_id,
            homeserver_url,
            redirect_url,
            registration,
            client_uri,
        )
        .await
    }

    pub(super) async fn prepare_oauth_with_client_uri(
        &self,
        attempt_id: &str,
        homeserver_url: &str,
        redirect_url: &str,
        registration: bool,
        client_uri: url::Url,
    ) -> Result<OAuthAuthorization> {
        let homeserver = validate_homeserver_base_url(homeserver_url)?;
        let redirect = callback::redirect(redirect_url)?;
        let attempt = self
            .sso_logins
            .claim_oauth(attempt_id)
            .ok_or_else(expired)?;
        let expires = Instant::now() + ATTEMPT_LIFETIME;
        let candidate = self
            .authentication_client_factory
            .build(AuthenticationClientBuildRequest::in_memory(homeserver))
            .await?;
        let oauth = candidate.oauth();
        let metadata = oauth.server_metadata().await.map_err(|_| {
            CoreError::msg(
                "Unable to check browser sign-in. Please retry or use another sign-in method.",
            )
        })?;
        if metadata.registration_endpoint.is_none()
            || (registration && !metadata.prompt_values_supported.contains(&Prompt::Create))
        {
            return Err(CoreError::msg(
                "This provider does not support the requested browser sign-in. Please use another sign-in method.",
            ));
        }
        if attempt.cancelled.is_cancelled() {
            return Err(expired());
        }
        let mut registered_redirect = redirect.clone();
        // Matrix requires omitting the loopback port in registration, while
        // RFC 8252 uses the actual allocated port in the authorization request.
        registered_redirect.set_port(None).map_err(|_| expired())?;
        let mut client_metadata = ClientMetadata::new(
            ApplicationType::Native,
            vec![OAuthGrantType::AuthorizationCode {
                redirect_uris: vec![registered_redirect],
            }],
            Localized::new(client_uri, []),
        );
        client_metadata.client_name = Some(Localized::new("Tungstn Desktop".to_owned(), []));
        let mut builder = oauth.login(
            redirect.clone(),
            None,
            Some(matrix_sdk::ruma::serde::Raw::new(&client_metadata)?.into()),
            None,
        );
        if registration {
            builder = builder.prompt(vec![Prompt::Create]);
        }
        let authorization = builder.build().await.map_err(|_| {
            CoreError::msg(
                "Unable to prepare browser sign-in. Please retry or use another sign-in method.",
            )
        })?;
        // build fetches fresh metadata. Bind the callback to that snapshot,
        // including a recheck of signup support before publishing the URL.
        let metadata = oauth
            .cached_server_metadata()
            .await
            .map_err(|_| expired())?;
        if attempt.cancelled.is_cancelled()
            || Instant::now() >= expires
            || (registration && !metadata.prompt_values_supported.contains(&Prompt::Create))
        {
            oauth.abort_login(&authorization.state).await;
            return Err(expired());
        }
        let response = OAuthAuthorization {
            authorization_url: authorization.url.into(),
            state: authorization.state.secret().clone(),
            issuer: metadata.issuer.to_string(),
        };
        let mut pending = self.oauth_logins.pending.lock();
        pending.retain(|_, login| {
            !login.attempt.cancelled.is_cancelled() && Instant::now() < login.expires
        });
        if attempt.cancelled.is_cancelled() {
            return Err(expired());
        }
        pending.insert(
            attempt_id.to_owned(),
            PreparedLogin {
                candidate,
                attempt,
                state: authorization.state,
                redirect,
                issuer: response.issuer.clone(),
                expires,
            },
        );
        Ok(response)
    }
}

fn expired() -> CoreError {
    CoreError::msg("This browser sign-in is no longer pending. Please try again.")
}
