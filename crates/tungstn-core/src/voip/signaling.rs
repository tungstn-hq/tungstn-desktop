//! MatrixRTC call-notification helpers for room and DM voice sessions.

use std::time::Duration;

use crate::error::Result;
use anyhow::Context;
use matrix_sdk::RoomState;
use matrix_sdk::ruma::events::Mentions;
use matrix_sdk::ruma::events::relation::Reference;
use matrix_sdk::ruma::events::rtc::{
    decline::RtcDeclineEventContent,
    notification::{
        CallIntent as MatrixCallIntent, NotificationType as RtcNotificationType,
        RtcNotificationEventContent,
    },
};
use matrix_sdk::ruma::{MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId, OwnedUserId};
use tungstn_ipc_types::{DirectCallEligibility, RtcCallIntent};

use crate::client::ClientManager;
use crate::event_bus::RtcCallNotificationKind;

mod handlers;

pub(crate) use handlers::register_owned_call_handlers;

/// MatrixRTC notification lifetime: 30 seconds.
pub const RTC_NOTIFICATION_LIFETIME_MS: u64 = 30_000;

/// Register permanent MatrixRTC call-notification handlers on a matrix-sdk client.
///
/// Call once per client before starting sync. Tungstn's managed sync lifecycle uses
/// an internal guard-owning variant so repeated sync generations can unregister.
pub fn register_call_handlers(
    client: &matrix_sdk::Client,
    client_id: String,
    events: std::sync::Arc<crate::event_bus::EventBus>,
) {
    drop(handlers::register_call_handler_handles(
        client, client_id, events,
    ));
}

#[expect(
    deprecated,
    reason = "the legacy Matrix call notification remains part of the compatibility protocol"
)]
type LegacyCallNotifyEventContent = matrix_sdk::ruma::events::call::notify::CallNotifyEventContent;

fn get_room(clients: &ClientManager, client_id: &str, room_id: &str) -> Result<matrix_sdk::Room> {
    let session = clients.get_client(client_id).context("client not found")?;
    let room_id: OwnedRoomId = room_id.parse().context("invalid room_id")?;
    Ok(session
        .client
        .get_room(&room_id)
        .context("room not found")?)
}

#[expect(
    clippy::too_many_arguments,
    reason = "the explicit fields mirror the stable direct-call eligibility contract"
)]
fn direct_call_eligibility_from_parts(
    client_id: String,
    room_id: String,
    is_joined: bool,
    is_default_room_type: bool,
    is_direct: bool,
    own_user_id: String,
    direct_target_user_ids: Vec<String>,
    joined_member_user_ids: Vec<String>,
) -> DirectCallEligibility {
    let mut sorted_direct_target_user_ids = direct_target_user_ids;
    sorted_direct_target_user_ids.sort();
    sorted_direct_target_user_ids.dedup();

    let mut sorted_joined_member_user_ids = joined_member_user_ids;
    sorted_joined_member_user_ids.sort();
    sorted_joined_member_user_ids.dedup();

    let reason = if !is_joined {
        Some("not_joined")
    } else if !is_default_room_type {
        Some("non_default_room_type")
    } else if !is_direct {
        Some("not_direct")
    } else if sorted_direct_target_user_ids.len() != 1 {
        Some("direct_target_count")
    } else if sorted_direct_target_user_ids[0] == own_user_id {
        Some("direct_target_is_self")
    } else if sorted_joined_member_user_ids.len() != 2 {
        Some("joined_member_count")
    } else if !sorted_joined_member_user_ids.contains(&own_user_id) {
        Some("local_user_not_joined")
    } else if !sorted_joined_member_user_ids.contains(&sorted_direct_target_user_ids[0]) {
        Some("direct_target_not_joined")
    } else {
        None
    };

    DirectCallEligibility {
        client_id,
        room_id,
        is_direct,
        direct_target_user_ids: sorted_direct_target_user_ids,
        joined_member_user_ids: sorted_joined_member_user_ids,
        eligible: reason.is_none(),
        ineligible_reason: reason.map(str::to_owned),
    }
}

/// Return whether a room is eligible for phone-style direct call ringing.
pub async fn get_direct_call_eligibility(
    clients: &ClientManager,
    client_id: &str,
    room_id: &str,
) -> Result<DirectCallEligibility> {
    let room = get_room(clients, client_id, room_id)?;
    let own_user_id = room.own_user_id().to_string();
    let is_joined = room.state() == RoomState::Joined;
    let is_default_room_type = room.room_type().is_none();
    let is_direct = room.is_direct().await.unwrap_or(false);
    let direct_target_user_ids = room
        .direct_targets()
        .into_iter()
        .filter_map(|target| target.into_user_id().map(|user_id| user_id.to_string()))
        .collect::<Vec<_>>();
    let mut distinct_direct_targets = direct_target_user_ids.clone();
    distinct_direct_targets.sort();
    distinct_direct_targets.dedup();
    let should_read_members = is_joined
        && is_default_room_type
        && is_direct
        && distinct_direct_targets.len() == 1
        && distinct_direct_targets[0] != own_user_id;
    let joined_member_user_ids = if should_read_members {
        match room.members(matrix_sdk::RoomMemberships::JOIN).await {
            Ok(members) => members
                .into_iter()
                .map(|member| member.user_id().to_string())
                .collect(),
            Err(error) => {
                tracing::debug!(
                    client_id,
                    room_id,
                    "Direct call eligibility could not read joined members: {error}"
                );
                Vec::new()
            }
        }
    } else {
        Vec::new()
    };

    let result = direct_call_eligibility_from_parts(
        client_id.to_owned(),
        room_id.to_owned(),
        is_joined,
        is_default_room_type,
        is_direct,
        own_user_id,
        direct_target_user_ids,
        joined_member_user_ids,
    );

    if result.is_direct && !result.eligible {
        tracing::debug!(
            client_id,
            room_id,
            reason = result.ineligible_reason.as_deref().unwrap_or("unknown"),
            direct_targets = ?result.direct_target_user_ids,
            joined_members = ?result.joined_member_user_ids,
            "Direct room is not eligible for call ringing"
        );
    }

    Ok(result)
}

fn matrix_call_intent(intent: RtcCallIntent) -> MatrixCallIntent {
    match intent {
        RtcCallIntent::Audio => MatrixCallIntent::Audio,
        RtcCallIntent::Video => MatrixCallIntent::Video,
    }
}

fn build_rtc_call_notification_content(
    direct_target_user_id: OwnedUserId,
    call_intent: RtcCallIntent,
    call_member_event_id: OwnedEventId,
    lifetime_ms: u64,
) -> RtcNotificationEventContent {
    let mut content = RtcNotificationEventContent::new(
        MilliSecondsSinceUnixEpoch::now(),
        Duration::from_millis(lifetime_ms),
        RtcNotificationType::Ring,
    );
    content.mentions = Some(Mentions::with_user_ids([direct_target_user_id]));
    content.call_intent = Some(matrix_call_intent(call_intent));
    content.relates_to = Some(Reference::new(call_member_event_id));
    content
}

/// Send `m.rtc.notification` to ring the direct-call target for a MatrixRTC call.
pub async fn send_rtc_call_notification(
    clients: &ClientManager,
    client_id: &str,
    room_id: &str,
    direct_target_user_id: String,
    call_intent: RtcCallIntent,
    call_member_event_id: String,
    lifetime_ms: u64,
) -> Result<String> {
    let room = get_room(clients, client_id, room_id)?;
    let direct_target_user_id: OwnedUserId = direct_target_user_id
        .parse()
        .context("invalid direct target user id")?;
    let call_member_event_id: OwnedEventId = call_member_event_id
        .parse()
        .context("invalid call member event id")?;
    let content = build_rtc_call_notification_content(
        direct_target_user_id,
        call_intent,
        call_member_event_id,
        lifetime_ms,
    );
    let response = room
        .send(content)
        .await
        .context("send m.rtc.notification")?;
    Ok(response.response.event_id.to_string())
}

fn validate_legacy_call_notify_decline(raw: &serde_json::Value, own_user_id: &str) -> Result<()> {
    let is_legacy_notify = matches!(
        raw.get("type").and_then(serde_json::Value::as_str),
        Some("org.matrix.msc4075.call.notify" | "m.call.notify")
    );
    if !is_legacy_notify {
        return Err(anyhow::anyhow!("target event is not a MatrixRTC call notification").into());
    }
    let Some(sender) = raw.get("sender").and_then(serde_json::Value::as_str) else {
        return Err(anyhow::anyhow!("call notification event missing sender").into());
    };
    if sender == own_user_id {
        return Err(anyhow::anyhow!("cannot decline own MatrixRTC call notification").into());
    }
    Ok(())
}

/// Send `m.rtc.decline` referencing a remote party's `m.rtc.notification` or legacy `call.notify`.
///
/// Rejects declining the local user's own notification per MSC4310 (`CallError::DeclineOwnCall`).
pub async fn send_rtc_call_decline(
    clients: &ClientManager,
    client_id: &str,
    room_id: &str,
    notification_event_id: &str,
) -> Result<()> {
    let room = get_room(clients, client_id, room_id)?;
    let notification_event_id: OwnedEventId = notification_event_id
        .parse()
        .context("invalid notification_event_id")?;
    let content = match room.make_decline_call_event(&notification_event_id).await {
        Ok(content) => content,
        Err(matrix_sdk::room::calls::CallError::DeclineOwnCall) => {
            return Err(anyhow::anyhow!("cannot decline own MatrixRTC call notification").into());
        }
        Err(matrix_sdk::room::calls::CallError::BadEventType) => {
            let target = room
                .load_or_fetch_event(&notification_event_id, None)
                .await
                .context("fetch call notification event before decline")?;
            let raw: serde_json::Value = serde_json::from_str(target.raw().json().get())
                .context("parse call notification event JSON")?;
            validate_legacy_call_notify_decline(&raw, room.own_user_id().as_str())?;
            RtcDeclineEventContent::new(notification_event_id)
        }
        Err(error) => {
            return Err(error)
                .context("validate MatrixRTC call notification before decline")
                .map_err(Into::into);
        }
    };
    room.send(content).await.context("send m.rtc.decline")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::events::relation::Reference;
    use matrix_sdk::ruma::events::rtc::notification::CallIntent as MatrixCallIntent;
    use matrix_sdk::ruma::{event_id, owned_user_id};

    use super::{
        build_rtc_call_notification_content, direct_call_eligibility_from_parts,
        validate_legacy_call_notify_decline,
    };
    use tungstn_ipc_types::RtcCallIntent;

    #[test]
    fn direct_call_eligibility_accepts_exact_direct_target_and_joined_members() {
        let result = direct_call_eligibility_from_parts(
            "client-1".to_owned(),
            "!dm:example.org".to_owned(),
            true,
            true,
            true,
            "@me:example.org".to_owned(),
            vec!["@alice:example.org".to_owned()],
            vec![
                "@alice:example.org".to_owned(),
                "@me:example.org".to_owned(),
            ],
        );

        assert!(result.eligible);
        assert_eq!(result.ineligible_reason, None);
        assert_eq!(result.direct_target_user_ids, vec!["@alice:example.org"]);
    }

    #[test]
    fn direct_call_eligibility_rejects_two_member_room_without_direct_target() {
        let result = direct_call_eligibility_from_parts(
            "client-1".to_owned(),
            "!room:example.org".to_owned(),
            true,
            true,
            false,
            "@me:example.org".to_owned(),
            Vec::new(),
            vec![
                "@alice:example.org".to_owned(),
                "@me:example.org".to_owned(),
            ],
        );

        assert!(!result.eligible);
        assert_eq!(result.ineligible_reason.as_deref(), Some("not_direct"));
    }

    #[test]
    fn direct_call_eligibility_rejects_direct_target_that_is_not_joined() {
        let result = direct_call_eligibility_from_parts(
            "client-1".to_owned(),
            "!dm:example.org".to_owned(),
            true,
            true,
            true,
            "@me:example.org".to_owned(),
            vec!["@alice:example.org".to_owned()],
            vec!["@bob:example.org".to_owned(), "@me:example.org".to_owned()],
        );

        assert!(!result.eligible);
        assert_eq!(
            result.ineligible_reason.as_deref(),
            Some("direct_target_not_joined")
        );
    }

    #[test]
    fn direct_call_eligibility_rejects_more_than_two_joined_members() {
        let result = direct_call_eligibility_from_parts(
            "client-1".to_owned(),
            "!dm:example.org".to_owned(),
            true,
            true,
            true,
            "@me:example.org".to_owned(),
            vec!["@alice:example.org".to_owned()],
            vec![
                "@alice:example.org".to_owned(),
                "@bob:example.org".to_owned(),
                "@me:example.org".to_owned(),
            ],
        );

        assert!(!result.eligible);
        assert_eq!(
            result.ineligible_reason.as_deref(),
            Some("joined_member_count")
        );
    }

    #[test]
    fn direct_call_eligibility_rejects_non_default_room_types() {
        let result = direct_call_eligibility_from_parts(
            "client-1".to_owned(),
            "!call:example.org".to_owned(),
            true,
            false,
            true,
            "@me:example.org".to_owned(),
            vec!["@alice:example.org".to_owned()],
            vec![
                "@alice:example.org".to_owned(),
                "@me:example.org".to_owned(),
            ],
        );

        assert!(!result.eligible);
        assert_eq!(
            result.ineligible_reason.as_deref(),
            Some("non_default_room_type")
        );
    }

    #[test]
    fn rtc_call_notification_payload_mentions_user_and_references_call_member_event() {
        let content = build_rtc_call_notification_content(
            owned_user_id!("@alice:example.org"),
            RtcCallIntent::Audio,
            event_id!("$member:example.org").to_owned(),
            30_000,
        );

        let mentions = content.mentions.expect("mentions should be set");
        assert!(!mentions.room);
        assert!(
            mentions
                .user_ids
                .contains(&owned_user_id!("@alice:example.org"))
        );
        assert_eq!(content.call_intent, Some(MatrixCallIntent::Audio));
        let Some(Reference { event_id, .. }) = content.relates_to else {
            panic!("notification should reference call member event");
        };
        assert_eq!(event_id.as_str(), "$member:example.org");
    }

    #[test]
    fn legacy_call_notify_decline_rejects_own_and_unrelated_events() {
        let remote_legacy = serde_json::json!({
            "type": "org.matrix.msc4075.call.notify",
            "sender": "@alice:example.org",
        });
        assert!(validate_legacy_call_notify_decline(&remote_legacy, "@me:example.org").is_ok());

        let own_legacy = serde_json::json!({
            "type": "org.matrix.msc4075.call.notify",
            "sender": "@me:example.org",
        });
        assert!(validate_legacy_call_notify_decline(&own_legacy, "@me:example.org").is_err());

        let unrelated = serde_json::json!({
            "type": "m.room.message",
            "sender": "@alice:example.org",
        });
        assert!(validate_legacy_call_notify_decline(&unrelated, "@me:example.org").is_err());

        let missing_sender = serde_json::json!({
            "type": "org.matrix.msc4075.call.notify",
        });
        assert!(validate_legacy_call_notify_decline(&missing_sender, "@me:example.org").is_err());
    }
}
