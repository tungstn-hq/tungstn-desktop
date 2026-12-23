use base64::Engine as _;

/// Decode the JWT payload and log key claims for debugging.
pub(super) fn log_jwt_claims(token: &str) {
    let Some(payload_b64) = token.split('.').nth(1) else {
        return;
    };
    let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload_b64) else {
        tracing::warn!("SFU JWT payload is not valid base64url");
        return;
    };
    let Ok(claims) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        tracing::warn!("SFU JWT payload is not valid JSON");
        return;
    };
    let video = claims.get("video");
    tracing::info!(
        lk_room = %video.and_then(|v| v.get("room")).and_then(|v| v.as_str()).unwrap_or("<missing>"),
        room_join = %video.and_then(|v| v.get("roomJoin")).and_then(|v| v.as_bool()).unwrap_or(false),
        identity = %claims.get("sub").and_then(|v| v.as_str()).unwrap_or("<missing>"),
        "SFU JWT claims"
    );
}

pub(super) fn extract_jwt_identity(token: &str) -> Option<String> {
    let payload_b64 = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload_b64)
        .ok()?;
    let claims = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
    claims
        .get("sub")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
}
