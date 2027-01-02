use std::fmt;

use matrix_sdk::ruma::{
    api::{
        Metadata, OutgoingBodyJson, OutgoingRequest,
        client::{account::register::v3::Request as MatrixRegister, uiaa::AuthType},
        error::IntoHttpError,
        path_builder::PathBuilder,
    },
    exports::http,
};
use serde::Serialize;

// The SDK's typed registration-token and dummy bodies serialize a missing UIA session as
// JSON null. Sessionless homeservers may require the field to be omitted entirely.
#[derive(Clone, Serialize, OutgoingBodyJson)]
pub(super) struct RegistrationRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<RegistrationAuth>,
    inhibit_login: bool,
}

impl RegistrationRequest {
    pub(super) fn new() -> Self {
        Self {
            username: None,
            password: None,
            auth: None,
            inhibit_login: true,
        }
    }
}

impl fmt::Debug for RegistrationRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RegistrationRequest")
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Serialize)]
pub(super) struct RegistrationAuth {
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    auth_type: Option<AuthType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<String>,
}

impl RegistrationAuth {
    pub(super) fn resume(session: String) -> Self {
        Self {
            auth_type: None,
            session: Some(session),
            token: None,
        }
    }

    pub(super) fn stage(
        stage: AuthType,
        session: Option<String>,
        registration_token: &str,
    ) -> Self {
        let token = (stage == AuthType::RegistrationToken).then(|| registration_token.to_owned());
        Self {
            auth_type: Some(stage),
            session,
            token,
        }
    }
}

// Keep Ruma's versioned registration path, authentication scheme, and UIA response decoder.
impl Metadata for RegistrationRequest {
    const METHOD: http::Method = MatrixRegister::METHOD;
    const RATE_LIMITED: bool = MatrixRegister::RATE_LIMITED;
    type Authentication = <MatrixRegister as Metadata>::Authentication;
    type PathBuilder = <MatrixRegister as Metadata>::PathBuilder;
    const PATH_BUILDER: Self::PathBuilder = MatrixRegister::PATH_BUILDER;
}

impl OutgoingRequest for RegistrationRequest {
    type Body = Self;
    type EndpointError = <MatrixRegister as OutgoingRequest>::EndpointError;
    type IncomingResponse = <MatrixRegister as OutgoingRequest>::IncomingResponse;

    fn try_into_http_request_inner(
        self,
        base_url: &str,
        input: <Self::PathBuilder as PathBuilder>::Input<'_>,
    ) -> Result<http::Request<Self>, IntoHttpError> {
        Ok(MatrixRegister::new()
            .try_into_http_request_inner(base_url, input)?
            .map(|_| self))
    }
}
