use anyhow::Context;
use matrix_sdk::Client as MatrixClient;
use matrix_sdk::ruma::OwnedUserId;
use matrix_sdk::ruma::api::client::account::request_openid_token;
use serde_json::json;

use crate::error::Result;
use url::Url;

use crate::net::ssrf::{public_client, read_limited, validate_public_dns};
use crate::voip::focus::{MAX_FOCUS_RESPONSE_BYTES, rtc_url};
use crate::voip::jwt::{extract_jwt_identity, log_jwt_claims};

pub(super) struct JoinCredentials {
    pub focus_url: String,
    pub lk_url: String,
    pub lk_token: String,
    pub local_participant_identity: String,
}

fn sfu_endpoint(focus: &str) -> Result<Url> {
    let mut url = rtc_url(focus, "https")?;
    url.path_segments_mut()
        .map_err(|_| crate::error::CoreError::msg("invalid RTC service path"))?
        .pop_if_empty()
        .extend(["sfu", "get"]);
    Ok(url)
}

/// Mint an OpenID token and exchange it at a previously authorized LiveKit focus.
///
/// Focus discovery and consent authorization MUST complete before calling this
/// function so an OpenID token is never minted for an unapproved external focus.
#[allow(
    clippy::too_many_arguments,
    reason = "handshake takes validated room, alias, focus URL, and Matrix client identifiers"
)]
pub(super) async fn fetch_join_credentials(
    matrix_client: &MatrixClient,
    user_id: &OwnedUserId,
    device_id: &str,
    client_id: &str,
    room_id: &str,
    livekit_alias: &str,
    focus_url: String,
) -> Result<JoinCredentials> {
    let sfu_url = sfu_endpoint(&focus_url)?;
    let openid_started = std::time::Instant::now();
    let openid_resp = matrix_client
        .send(request_openid_token::v3::Request::new(user_id.clone()))
        .await
        .context("failed to obtain OpenID token")?;
    tracing::info!(
        client_id,
        room_id,
        elapsed_ms = openid_started.elapsed().as_millis() as u64,
        "voice join OpenID request completed"
    );
    let sfu_body = json!({
        "device_id": device_id,
        "room": livekit_alias,
        "openid_token": {
            "matrix_server_name": openid_resp.matrix_server_name,
            "access_token": openid_resp.access_token,
            "token_type": "Bearer",
            "expires_in": openid_resp.expires_in.as_secs(),
        }
    });

    let sfu_started = std::time::Instant::now();
    let http_resp = public_client()?.post(sfu_url).json(&sfu_body).send().await;
    let http_resp = http_resp.context("SFU POST failed")?;
    let status = http_resp.status();
    tracing::info!(
        client_id,
        room_id,
        elapsed_ms = sfu_started.elapsed().as_millis() as u64,
        "voice join SFU exchange completed"
    );

    if !status.is_success() {
        return Err(crate::error::CoreError::msg(format!(
            "SFU returned {status}"
        )));
    }
    let body = read_limited(http_resp, MAX_FOCUS_RESPONSE_BYTES).await?;
    let sfu_resp: serde_json::Value =
        serde_json::from_slice(&body).context("invalid SFU response")?;
    let lk_url = rtc_url(
        sfu_resp["url"]
            .as_str()
            .or_else(|| sfu_resp["lk_url"].as_str())
            .context("SFU response missing LiveKit URL")?,
        "wss",
    )?;
    validate_public_dns(&lk_url).await?;
    let lk_token = sfu_resp["jwt"]
        .as_str()
        .or_else(|| sfu_resp["lk_token"].as_str())
        .context("SFU response missing 'jwt' or 'lk_token'")?
        .to_string();
    let local_participant_identity =
        extract_jwt_identity(&lk_token).context("SFU JWT missing participant identity")?;
    tracing::info!(
        client_id,
        room_id,
        livekit_alias,
        lk_host = %lk_url.host_str().unwrap_or("<missing>"),
        "SFU LiveKit endpoint resolved"
    );
    log_jwt_claims(&lk_token);

    Ok(JoinCredentials {
        focus_url,
        lk_url: lk_url.into(),
        lk_token,
        local_participant_identity,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_focus_requires_tls_and_an_unambiguous_path() {
        for url in [
            "http://example.org",
            "https://127.0.0.1",
            "https://[::ffff:127.0.0.1]",
            "https://user@example.org",
            "https://example.org/jwt#",
            "https://example.org/jwt?q=a",
        ] {
            assert!(sfu_endpoint(url).is_err(), "{url}");
        }
        assert_eq!(
            sfu_endpoint("https://example.org/services/jwt/")
                .expect("valid focus base")
                .as_str(),
            "https://example.org/services/jwt/sfu/get"
        );
        assert!(rtc_url("ws://example.org", "wss").is_err());
    }
}
