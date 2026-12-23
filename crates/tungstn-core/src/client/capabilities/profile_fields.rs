//! Read-only profile capability projection. Stable and MSC aliases may coexist.
use super::{MatrixCapabilitiesRequest, MatrixCapabilitiesResponse};
use matrix_sdk::ruma::{
    api::{
        IncomingResponse, Metadata, OutgoingRequest, error::DeserializationError,
        path_builder::PathBuilder,
    },
    exports::http,
};

#[derive(Clone, Debug)]
pub(crate) struct ProfileFieldsRequest;

impl Metadata for ProfileFieldsRequest {
    const METHOD: http::Method = MatrixCapabilitiesRequest::METHOD;
    const RATE_LIMITED: bool = MatrixCapabilitiesRequest::RATE_LIMITED;
    type Authentication = <MatrixCapabilitiesRequest as Metadata>::Authentication;
    type PathBuilder = <MatrixCapabilitiesRequest as Metadata>::PathBuilder;
    const PATH_BUILDER: Self::PathBuilder = MatrixCapabilitiesRequest::PATH_BUILDER;
}

impl OutgoingRequest for ProfileFieldsRequest {
    type Body = <MatrixCapabilitiesRequest as OutgoingRequest>::Body;
    type EndpointError = <MatrixCapabilitiesRequest as OutgoingRequest>::EndpointError;
    type IncomingResponse = ProfileFieldsResponse;

    fn try_into_http_request_inner(
        self,
        base_url: &str,
        input: <Self::PathBuilder as PathBuilder>::Input<'_>,
    ) -> Result<http::Request<Self::Body>, matrix_sdk::ruma::api::error::IntoHttpError> {
        MatrixCapabilitiesRequest::new().try_into_http_request_inner(base_url, input)
    }
}

#[derive(Debug, serde::Deserialize)]
pub(crate) struct ProfileFieldsResponse {
    pub(crate) capabilities: serde_json::Map<String, serde_json::Value>,
}

impl IncomingResponse for ProfileFieldsResponse {
    type EndpointError = <MatrixCapabilitiesResponse as IncomingResponse>::EndpointError;
    fn try_from_http_response_inner(
        response: http::Response<&[u8]>,
    ) -> Result<Self, DeserializationError> {
        serde_json::from_slice(response.body()).map_err(Into::into)
    }
}
