use crate::emoticons::{TungstnEmojiMeta, TungstnEmojiRepairRequest};
use crate::error::Result;
use crate::room::TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE;

use super::super::state::{can_repair_emoticons, get_emoticon_state};
use super::{RoomEmoticons, send_state_event_raw};

const REPAIR_REQUEST_COOLDOWN_MS: i64 = 15 * 60 * 1000;
const REPAIR_REQUEST_CLAIM_LEASE_MS: i64 = 2 * 60 * 1000;

fn next_repair_request(
    existing: Option<&TungstnEmojiRepairRequest>,
    meta: &TungstnEmojiMeta,
    requested_by: &str,
    last_known_url: Option<String>,
    now: i64,
) -> Result<TungstnEmojiRepairRequest> {
    if let Some(existing) = existing {
        let elapsed = now.saturating_sub(existing.requested_at);
        if elapsed < REPAIR_REQUEST_COOLDOWN_MS {
            let remaining = (REPAIR_REQUEST_COOLDOWN_MS - elapsed + 999) / 1000;
            return Err(crate::error::CoreError::msg(format!(
                "Repair already requested for {}. Try again in {}s",
                meta.shortcode, remaining
            )));
        }
    }

    Ok(TungstnEmojiRepairRequest {
        emoji_id: meta.emoji_id.clone(),
        sha256: meta.sha256.clone(),
        requested_by: requested_by.to_string(),
        requested_at: now,
        last_known_url,
        attempts: existing
            .map(|existing| existing.attempts.saturating_add(1))
            .unwrap_or(1),
        claimed_by: None,
        claimed_until: None,
        last_error: None,
    })
}

fn has_active_claim(request: &TungstnEmojiRepairRequest, now: i64) -> bool {
    matches!(
        (request.claimed_by.as_deref(), request.claimed_until),
        (Some(_), Some(claimed_until)) if claimed_until > now
    )
}

fn claim_repair_request(
    request: &TungstnEmojiRepairRequest,
    claimed_by: &str,
    now: i64,
) -> Result<TungstnEmojiRepairRequest> {
    if has_active_claim(request, now) && request.claimed_by.as_deref() != Some(claimed_by) {
        return Err(crate::error::CoreError::msg(format!(
            "Repair request for {} is already claimed by {}",
            request.emoji_id,
            request.claimed_by.as_deref().unwrap_or("another client"),
        )));
    }

    let mut next = request.clone();
    next.claimed_by = Some(claimed_by.to_string());
    next.claimed_until = Some(now.saturating_add(REPAIR_REQUEST_CLAIM_LEASE_MS));
    next.last_error = None;
    Ok(next)
}

pub(crate) fn sanitize_repair_request_error_code(raw: &str) -> &'static str {
    match raw {
        "upload_failed" => "upload_failed",
        "image_preparation_failed" => "image_preparation_failed",
        "publish_failed" => "publish_failed",
        "rate_limited" => "rate_limited",
        "permission_denied" => "permission_denied",
        "repair_failed" => "repair_failed",
        _ => "repair_failed",
    }
}

fn set_repair_request_error(
    request: &TungstnEmojiRepairRequest,
    actor: &str,
    error: String,
    now: i64,
) -> Result<TungstnEmojiRepairRequest> {
    if request.claimed_by.as_deref() != Some(actor) || !has_active_claim(request, now) {
        return Err(crate::error::CoreError::msg(format!(
            "Repair request is not actively claimed by {actor}"
        )));
    }

    let mut next = request.clone();
    next.last_error = Some(sanitize_repair_request_error_code(&error).to_owned());
    Ok(next)
}

pub(super) fn ensure_request_claimed_by(
    request: &TungstnEmojiRepairRequest,
    actor: &str,
    now: i64,
) -> Result<()> {
    if request.claimed_by.as_deref() != Some(actor) || !has_active_claim(request, now) {
        return Err(crate::error::CoreError::msg(format!(
            "Repair request is not actively claimed by {actor}"
        )));
    }
    Ok(())
}

pub(crate) async fn request_emoticon_repair(
    handle: &RoomEmoticons,
    emoji_id: &str,
) -> Result<TungstnEmojiRepairRequest> {
    if !can_repair_emoticons(handle).await {
        return Err(crate::error::CoreError::msg(
            "You do not have repair authority in this room".to_string(),
        ));
    }

    let state = get_emoticon_state(handle).await?;
    let meta = state
        .emoji_meta
        .iter()
        .find(|meta| meta.emoji_id == emoji_id && !meta.deleted)
        .ok_or_else(|| anyhow::anyhow!("Emoji metadata not found for {emoji_id}"))?
        .clone();

    let last_known_url = state
        .emoji_repairs
        .iter()
        .find(|repair| repair.emoji_id == emoji_id)
        .map(|repair| repair.mxc_url.clone())
        .or_else(|| {
            state
                .packs
                .iter()
                .flat_map(|pack| pack.emoticons.iter())
                .find(|emoticon| emoticon.emoji_id.as_deref() == Some(emoji_id))
                .map(|emoticon| emoticon.image.url.clone())
        });

    let now = chrono::Utc::now().timestamp_millis();
    let request = next_repair_request(
        state
            .repair_requests
            .iter()
            .find(|request| request.emoji_id == emoji_id),
        &meta,
        handle.room.own_user_id().as_str(),
        last_known_url,
        now,
    )?;

    send_state_event_raw(
        handle,
        TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
        emoji_id,
        serde_json::to_value(&request)?,
    )
    .await?;

    Ok(request)
}

pub(crate) async fn delete_emoticon_repair_request(
    handle: &RoomEmoticons,
    emoji_id: &str,
) -> Result<()> {
    send_state_event_raw(
        handle,
        TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
        emoji_id,
        serde_json::json!({}),
    )
    .await
}

pub(crate) async fn claim_emoticon_repair_request(
    handle: &RoomEmoticons,
    emoji_id: &str,
) -> Result<TungstnEmojiRepairRequest> {
    if !can_repair_emoticons(handle).await {
        return Err(crate::error::CoreError::msg(
            "You do not have repair authority in this room".to_string(),
        ));
    }

    let state = get_emoticon_state(handle).await?;
    let request = state
        .repair_requests
        .iter()
        .find(|request| request.emoji_id == emoji_id)
        .ok_or_else(|| anyhow::anyhow!("Repair request not found for {emoji_id}"))?;
    let now = chrono::Utc::now().timestamp_millis();
    let claimed = claim_repair_request(request, handle.room.own_user_id().as_str(), now)?;

    send_state_event_raw(
        handle,
        TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
        emoji_id,
        serde_json::to_value(&claimed)?,
    )
    .await?;

    Ok(claimed)
}

pub(crate) async fn mark_emoticon_repair_request_error(
    handle: &RoomEmoticons,
    emoji_id: &str,
    error: String,
) -> Result<TungstnEmojiRepairRequest> {
    let state = get_emoticon_state(handle).await?;
    let request = state
        .repair_requests
        .iter()
        .find(|request| request.emoji_id == emoji_id)
        .ok_or_else(|| anyhow::anyhow!("Repair request not found for {emoji_id}"))?;
    let now = chrono::Utc::now().timestamp_millis();
    let updated =
        set_repair_request_error(request, handle.room.own_user_id().as_str(), error, now)?;

    send_state_event_raw(
        handle,
        TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
        emoji_id,
        serde_json::to_value(&updated)?,
    )
    .await?;

    Ok(updated)
}

#[cfg(test)]
mod repair_requests_tests {
    use crate::emoticons::{EmoticonPackRef, TungstnEmojiMeta, TungstnEmojiRepairRequest};

    use super::{
        REPAIR_REQUEST_CLAIM_LEASE_MS, REPAIR_REQUEST_COOLDOWN_MS, claim_repair_request,
        next_repair_request, set_repair_request_error,
    };

    #[test]
    fn next_repair_request_rejects_requests_within_cooldown() {
        let meta = TungstnEmojiMeta {
            emoji_id: "te_123".to_string(),
            pack_ref: EmoticonPackRef {
                room_id: "!room:example.org".to_string(),
                pack_state_key: "DNB".to_string(),
                image_key: "guy".to_string(),
            },
            shortcode: "guy".to_string(),
            sha256: "base64:test".to_string(),
            mime: "image/webp".to_string(),
            width: None,
            height: None,
            deleted: false,
        };
        let existing = TungstnEmojiRepairRequest {
            emoji_id: "te_123".to_string(),
            sha256: "base64:test".to_string(),
            requested_by: "@alice:example.org".to_string(),
            requested_at: 10_000,
            last_known_url: Some("mxc://example.org/guy".to_string()),
            attempts: 1,
            claimed_by: None,
            claimed_until: None,
            last_error: None,
        };

        let error = next_repair_request(
            Some(&existing),
            &meta,
            "@bob:example.org",
            Some("mxc://example.org/guy".to_string()),
            10_000 + REPAIR_REQUEST_COOLDOWN_MS - 1,
        )
        .expect_err("cooldown should reject");

        assert!(error.to_string().contains("Repair already requested"));
    }

    #[test]
    fn next_repair_request_increments_attempts_after_cooldown() {
        let meta = TungstnEmojiMeta {
            emoji_id: "te_123".to_string(),
            pack_ref: EmoticonPackRef {
                room_id: "!room:example.org".to_string(),
                pack_state_key: "DNB".to_string(),
                image_key: "guy".to_string(),
            },
            shortcode: "guy".to_string(),
            sha256: "base64:test".to_string(),
            mime: "image/webp".to_string(),
            width: None,
            height: None,
            deleted: false,
        };
        let existing = TungstnEmojiRepairRequest {
            emoji_id: "te_123".to_string(),
            sha256: "base64:test".to_string(),
            requested_by: "@alice:example.org".to_string(),
            requested_at: 10_000,
            last_known_url: Some("mxc://example.org/guy".to_string()),
            attempts: 1,
            claimed_by: None,
            claimed_until: None,
            last_error: None,
        };

        let next = next_repair_request(
            Some(&existing),
            &meta,
            "@bob:example.org",
            Some("mxc://example.org/guy".to_string()),
            10_000 + REPAIR_REQUEST_COOLDOWN_MS,
        )
        .expect("request should renew");

        assert_eq!(next.attempts, 2);
        assert_eq!(next.requested_by, "@bob:example.org");
        assert!(next.claimed_by.is_none());
    }

    #[test]
    fn claim_repair_request_sets_claimant_and_lease() {
        let existing = TungstnEmojiRepairRequest {
            emoji_id: "te_123".to_string(),
            sha256: "base64:test".to_string(),
            requested_by: "@alice:example.org".to_string(),
            requested_at: 10_000,
            last_known_url: Some("mxc://example.org/guy".to_string()),
            attempts: 1,
            claimed_by: None,
            claimed_until: None,
            last_error: Some("old error".to_string()),
        };

        let claimed = claim_repair_request(&existing, "@bob:example.org", 20_000)
            .expect("request should be claimable");

        assert_eq!(claimed.claimed_by.as_deref(), Some("@bob:example.org"));
        assert_eq!(
            claimed.claimed_until,
            Some(20_000 + REPAIR_REQUEST_CLAIM_LEASE_MS)
        );
        assert!(claimed.last_error.is_none());
    }

    #[test]
    fn claim_repair_request_rejects_active_foreign_claim() {
        let existing = TungstnEmojiRepairRequest {
            emoji_id: "te_123".to_string(),
            sha256: "base64:test".to_string(),
            requested_by: "@alice:example.org".to_string(),
            requested_at: 10_000,
            last_known_url: Some("mxc://example.org/guy".to_string()),
            attempts: 1,
            claimed_by: Some("@alice:example.org".to_string()),
            claimed_until: Some(20_000),
            last_error: None,
        };

        let error = claim_repair_request(&existing, "@bob:example.org", 15_000)
            .expect_err("foreign active claim should reject");
        assert!(error.to_string().contains("already claimed"));
    }

    #[test]
    fn set_repair_request_error_requires_active_claim_owner() {
        let existing = TungstnEmojiRepairRequest {
            emoji_id: "te_123".to_string(),
            sha256: "base64:test".to_string(),
            requested_by: "@alice:example.org".to_string(),
            requested_at: 10_000,
            last_known_url: Some("mxc://example.org/guy".to_string()),
            attempts: 1,
            claimed_by: Some("@alice:example.org".to_string()),
            claimed_until: Some(20_000),
            last_error: None,
        };

        let updated = set_repair_request_error(
            &existing,
            "@alice:example.org",
            "upload_failed".to_string(),
            15_000,
        )
        .expect("claim owner should be able to store error");
        assert_eq!(updated.last_error.as_deref(), Some("upload_failed"));

        for allowed in [
            "upload_failed",
            "image_preparation_failed",
            "publish_failed",
            "rate_limited",
            "permission_denied",
            "repair_failed",
        ] {
            let stored = set_repair_request_error(
                &existing,
                "@alice:example.org",
                allowed.to_string(),
                15_000,
            )
            .expect("allowlisted code");
            assert_eq!(stored.last_error.as_deref(), Some(allowed));
        }

        let leaked = set_repair_request_error(
            &existing,
            "@alice:example.org",
            "https://hs.internal/_matrix/media/v3/upload: dns error".to_string(),
            15_000,
        )
        .expect("unrecognized string maps safely");
        assert_eq!(leaked.last_error.as_deref(), Some("repair_failed"));
    }
}
