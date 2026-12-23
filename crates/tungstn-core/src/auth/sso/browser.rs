//! SDK-owned SSO URLs with Tungstn's explicit browser registration intent.

use matrix_sdk::ruma::api::client::session::get_login_types::v3::LoginType;

use super::super::{
    client_factory::AuthenticationClientBuildRequest, homeserver::validate_homeserver_base_url,
};
use crate::{
    client::ClientManager,
    error::{CoreError, Result},
};

impl ClientManager {
    /// Prepare one browser handoff, bound to its resolved provider. Capability
    /// checks are fresh; renderer discovery results never authorize registration.
    pub async fn prepare_sso_login(
        &self,
        attempt_id: &str,
        homeserver_url: &str,
        redirect_url: &str,
        idp_id: Option<&str>,
        registration: bool,
    ) -> Result<String> {
        let homeserver = validate_homeserver_base_url(homeserver_url)?;
        validate_redirect(redirect_url)?;
        if !self.sso_logins.can_prepare(attempt_id) {
            return Err(expired_attempt());
        }
        let client = self
            .authentication_client_factory
            .build(AuthenticationClientBuildRequest::in_memory(
                homeserver.clone(),
            ))
            .await?;
        let flows = client.matrix_auth().get_login_types().await?;
        let supported = flows.flows.iter().any(|flow| matches!(flow,
            LoginType::Sso(sso) if (!registration || sso.oauth_aware_preferred)
                && idp_id.is_none_or(|id| sso.identity_providers.iter().any(|provider| provider.id == id))
        ));
        if !supported {
            return Err(CoreError::msg(if registration {
                "This provider does not advertise browser signup that returns to Tungstn. Check its website, then return to sign in."
            } else {
                "This provider no longer offers the selected browser sign-in method. Please try again."
            }));
        }
        let sdk_url = client
            .matrix_auth()
            .get_sso_login_url(redirect_url, idp_id)
            .await?;
        let mut url = url::Url::parse(&sdk_url)
            .map_err(|_| CoreError::msg("Unable to prepare browser sign-in."))?;
        if registration {
            // SDK 0.20 constructs the Ruma endpoint but does not expose its
            // SsoRedirectAction field. Add only the stable product intent; do
            // not change the SDK URL or Tungstn's protected redirect target.
            url.query_pairs_mut().append_pair("action", "register");
        }
        // Cancellation or a concurrent preparation may win while the SDK awaits.
        if !self.sso_logins.bind_homeserver(attempt_id, homeserver) {
            return Err(expired_attempt());
        }
        Ok(url.into())
    }
}

fn expired_attempt() -> CoreError {
    CoreError::msg("This browser sign-in is no longer pending. Please try again.")
}

fn validate_redirect(raw: &str) -> Result<()> {
    let invalid = || CoreError::msg("Invalid browser sign-in callback.");
    let url = url::Url::parse(raw).map_err(|_| invalid())?;
    let native = url.scheme() == "tungstn"
        && url.host_str() == Some("sso")
        && url.port().is_none()
        && url.path() == "/callback";
    let loopback = url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some_and(|port| port != 0)
        && url.path() == "/sso/callback";
    let mut params = url.query_pairs();
    let valid_state = params
        .next()
        .is_some_and(|(key, value)| key == "state" && !value.is_empty())
        && params.next().is_none();
    if !(native || loopback)
        || !valid_state
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
