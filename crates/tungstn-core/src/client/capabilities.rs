use std::sync::Arc;

pub(crate) mod profile_fields;

use matrix_sdk::ruma::{
    api::{
        IncomingResponse, Metadata, OutgoingRequest,
        client::discovery::get_capabilities::v3::{
            Request as MatrixCapabilitiesRequest, Response as MatrixCapabilitiesResponse,
            RoomVersionStability as MatrixRoomVersionStability,
            RoomVersionsCapability as MatrixRoomVersionsCapability,
        },
        error::DeserializationError,
        path_builder::PathBuilder,
    },
    exports::http,
};
use serde::Deserialize;
use tungstn_ipc_types::{RoomVersionCapabilityEntry, RoomVersionStability, RoomVersionsCapability};

use crate::client::ClientSession;
use crate::error::Result;

/// A Ruma capabilities request that projects only the room-version capability.
///
/// Ruma accepts the stable and unstable profile-field capability names as aliases for one field.
/// A homeserver advertising both names therefore makes the full response fail to deserialize even
/// though its room-version capability is valid. This adapter keeps Ruma's endpoint metadata,
/// authentication, request body, Matrix error handling, and room-version types while ignoring
/// unrelated capabilities.
#[derive(Clone, Debug, Default)]
struct RoomVersionsCapabilityRequest;

impl Metadata for RoomVersionsCapabilityRequest {
    const METHOD: http::Method = MatrixCapabilitiesRequest::METHOD;
    const RATE_LIMITED: bool = MatrixCapabilitiesRequest::RATE_LIMITED;
    type Authentication = <MatrixCapabilitiesRequest as Metadata>::Authentication;
    type PathBuilder = <MatrixCapabilitiesRequest as Metadata>::PathBuilder;
    const PATH_BUILDER: Self::PathBuilder = MatrixCapabilitiesRequest::PATH_BUILDER;
}

impl OutgoingRequest for RoomVersionsCapabilityRequest {
    type Body = <MatrixCapabilitiesRequest as OutgoingRequest>::Body;
    type EndpointError = <MatrixCapabilitiesRequest as OutgoingRequest>::EndpointError;
    type IncomingResponse = RoomVersionsCapabilityResponse;

    fn try_into_http_request_inner(
        self,
        base_url: &str,
        path_builder_input: <Self::PathBuilder as PathBuilder>::Input<'_>,
    ) -> std::result::Result<http::Request<Self::Body>, matrix_sdk::ruma::api::error::IntoHttpError>
    {
        MatrixCapabilitiesRequest::new().try_into_http_request_inner(base_url, path_builder_input)
    }
}

#[derive(Debug, Deserialize)]
struct RoomVersionsCapabilityResponse {
    capabilities: RoomVersionsOnly,
}

#[derive(Debug, Deserialize)]
struct RoomVersionsOnly {
    #[serde(rename = "m.room_versions")]
    room_versions: MatrixRoomVersionsCapability,
}

impl IncomingResponse for RoomVersionsCapabilityResponse {
    type EndpointError = <MatrixCapabilitiesResponse as IncomingResponse>::EndpointError;

    fn try_from_http_response_inner(
        response: http::Response<&[u8]>,
    ) -> std::result::Result<Self, DeserializationError> {
        serde_json::from_slice(response.body()).map_err(Into::into)
    }
}

/// Homeserver capability queries bound to one authenticated client generation.
#[derive(Clone)]
pub struct HomeserverCapabilitiesHandle {
    session: Arc<ClientSession>,
}

impl HomeserverCapabilitiesHandle {
    pub(super) fn new(session: Arc<ClientSession>) -> Self {
        Self { session }
    }

    /// Return the external ID of the bound client generation.
    pub fn client_id(&self) -> &str {
        &self.session.id
    }

    #[cfg(test)]
    pub(super) fn owns_session(&self, session: &Arc<ClientSession>) -> bool {
        Arc::ptr_eq(&self.session, session)
    }
}

fn room_version_stability_from_matrix(
    stability: MatrixRoomVersionStability,
) -> RoomVersionStability {
    match stability {
        MatrixRoomVersionStability::Stable => RoomVersionStability::Stable,
        MatrixRoomVersionStability::Unstable => RoomVersionStability::Unstable,
        MatrixRoomVersionStability::_Custom(_) => RoomVersionStability::Unknown,
        _ => RoomVersionStability::Unknown,
    }
}

impl HomeserverCapabilitiesHandle {
    /// Fetch the room-version capability advertised by the homeserver.
    pub async fn room_versions(&self) -> Result<RoomVersionsCapability> {
        let response = self
            .session
            .client
            .send(RoomVersionsCapabilityRequest)
            .await?;
        let capability = response.capabilities.room_versions;

        Ok(RoomVersionsCapability {
            default_version: capability.default.to_string(),
            available: capability
                .available
                .into_iter()
                .map(|(version, stability)| RoomVersionCapabilityEntry {
                    version: version.to_string(),
                    stability: room_version_stability_from_matrix(stability),
                })
                .collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::api::client::discovery::get_capabilities::v3::RoomVersionStability as MatrixRoomVersionStability;
    use matrix_sdk::ruma::{
        api::{IncomingResponseExt, error::FromHttpResponseError},
        exports::http,
    };
    use serde_json::json;

    use super::{RoomVersionsCapabilityResponse, room_version_stability_from_matrix};
    use crate::client::RoomVersionStability;

    #[test]
    fn room_version_stability_maps_known_matrix_values() {
        assert!(matches!(
            room_version_stability_from_matrix(MatrixRoomVersionStability::Stable),
            RoomVersionStability::Stable
        ));
        assert!(matches!(
            room_version_stability_from_matrix(MatrixRoomVersionStability::Unstable),
            RoomVersionStability::Unstable
        ));
    }

    #[test]
    fn room_versions_ignore_duplicate_stable_and_unstable_profile_capabilities() {
        let body = serde_json::to_vec(&json!({
            "capabilities": {
                "m.room_versions": {
                    "default": "11",
                    "available": {
                        "10": "stable",
                        "11": "stable",
                        "org.example.unstable": "unstable"
                    }
                },
                "m.profile_fields": {
                    "enabled": true
                },
                "uk.tcpip.msc4133.profile_fields": {
                    "enabled": true
                }
            }
        }))
        .expect("capabilities JSON serializes");
        let response = RoomVersionsCapabilityResponse::try_from_http_response(http::Response::new(
            body.as_slice(),
        ))
        .expect("unrelated capability aliases should not affect room versions");

        assert_eq!(response.capabilities.room_versions.default.as_str(), "11");
        assert_eq!(response.capabilities.room_versions.available.len(), 3);
    }

    #[test]
    fn room_versions_preserve_matrix_http_errors() {
        let response = http::Response::builder()
            .status(http::StatusCode::FORBIDDEN)
            .body(br#"{"errcode":"M_FORBIDDEN","error":"Room versions forbidden"}"#.as_slice())
            .expect("error response builds");
        let error = RoomVersionsCapabilityResponse::try_from_http_response(response)
            .expect_err("Matrix HTTP errors are handled by Ruma");

        assert!(matches!(error, FromHttpResponseError::Server(_)));
        assert!(error.to_string().contains("Room versions forbidden"));
    }
}
