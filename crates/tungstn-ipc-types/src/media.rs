use serde::{Deserialize, Serialize};

fn default_gif_search_limit() -> u32 {
    24
}

#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MediaUploadConfig {
    pub max_upload_bytes: u64,
}

/// A URL preview result.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct UrlPreview {
    pub url: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub image_url: Option<String>,
    pub site_name: Option<String>,
    pub author_name: Option<String>,
    pub embed_url: Option<String>,
}

/// Strictly typed endpoint selector for public and authenticated GIF search requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GifSearchEndpointKind {
    Categories,
    Search {
        query: String,
        #[serde(default = "default_gif_search_limit")]
        limit: u32,
        #[serde(default)]
        pos: Option<String>,
    },
}

/// Effective authentication mode used for a GIF search request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GifSearchAuthMode {
    None,
    ApiKey,
    #[serde(rename = "matrix_openid")]
    MatrixOpenId,
}

/// Non-secret authentication status for GIF search on a Matrix account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GifSearchAuthStatus {
    pub configured_mode: GifSearchAuthMode,
    pub effective_auth: GifSearchAuthMode,
    pub api_key_configured: bool,
    pub api_key_bound_base_url: Option<String>,
    pub api_key_matches_saved_url: bool,
}

/// Outcome of a public or authenticated GIF search or featured-categories request executed inside Rust.
///
/// Neither Matrix OpenID tokens, exchanged Bearer tokens, nor saved API keys ever cross the IPC boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum AuthenticatedGifSearchResponse {
    /// Upstream GET response. `body` is populated only for 2xx responses so raw upstream error
    /// payloads are never forwarded to the renderer.
    Response {
        status: u16,
        body: Option<String>,
        #[serde(rename = "authMode")]
        auth_mode: GifSearchAuthMode,
    },
    /// The OpenID token exchange endpoint returned a non-2xx HTTP status code.
    AuthExchangeRejected { status: u16 },
}

/// Metadata summary for a resumable partial media download retained in staging.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResumableMediaDownloadInfo {
    pub resume_key: String,
    pub bytes_received: u64,
    pub total_bytes: Option<u64>,
    pub updated_at_ms: u64,
}
