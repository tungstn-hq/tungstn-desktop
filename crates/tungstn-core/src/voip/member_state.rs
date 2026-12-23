//! Typed MatrixRTC call-member state projection.
//!
//! Ruma owns membership format, expiry, tombstone, application, and scope
//! semantics. Only sender-owned state for current joined members can authorize a call device.

use std::time::Duration;

use matrix_sdk::Room;
use matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState;
use matrix_sdk::ruma::events::StateEventType;
use matrix_sdk::ruma::events::call::member::{
    ActiveFocus, CallMemberEventContent, CallMemberStateKey, Focus, MembershipData,
};
use matrix_sdk::ruma::events::room::member::MembershipState;
use matrix_sdk::ruma::{MilliSecondsSinceUnixEpoch, OwnedUserId, UserId};
use serde::Deserialize;

/// MatrixRTC / Element Call renews `org.matrix.msc3401.call.member` roughly once
/// per hour with a 4-hour `expires` window. Cap accepted `origin_server_ts` age
/// at 4 hours + clock/federation skew tolerance so forged unbounded `expires`
/// cannot keep memberships alive while allowing hourly renewals plus federation
/// jitter without dropping active peers.
const MAX_MEMBERSHIP_AGE_MS: u64 = 4 * 60 * 60 * 1000 + super::e2ee::MAX_FUTURE_SKEW_MS;
const LAZY_MEMBER_SYNC_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ActiveCallMembership {
    pub user_id: String,
    pub device_id: String,
    pub member_id: String,
    pub created_ts: Option<u64>,
    pub origin_server_ts: u64,
    pub livekit_service_url: Option<String>,
    pub livekit_alias: Option<String>,
    pub focus_selection: Option<String>,
    pub supports_msc4577_soundboard: bool,
}

/// Returns true when at least one active call membership belonging to a remote
/// `(user_id, device_id)` does not advertise MSC4577 soundboard support.
#[cfg(test)]
pub(crate) fn has_non_msc4577_remote_peers(
    memberships: &[ActiveCallMembership],
    local_user_id: &str,
    local_device_id: &str,
) -> bool {
    memberships.iter().any(|membership| {
        (membership.user_id != local_user_id || membership.device_id != local_device_id)
            && !membership.supports_msc4577_soundboard
    })
}

/// Returns true when at least one currently connected remote LiveKit participant
/// does not correspond to a MatrixRTC `call.member` entry advertising MSC4577
/// soundboard support.
///
/// Intersecting Matrix `call.member` capability flags with the connected LiveKit
/// participant set prevents stale/offline Matrix memberships (up to the 4-hour
/// expiry window) from keeping legacy compatibility audio active when only
/// MSC4577-capable peers are actually connected.
pub(crate) fn has_non_msc4577_connected_remote_peers<'a>(
    memberships: &[ActiveCallMembership],
    connected_remote_identities: impl IntoIterator<Item = &'a str>,
    local_user_id: &str,
    local_device_id: &str,
    local_participant_identity: &str,
) -> bool {
    use std::collections::HashSet;

    let mut local_identities = HashSet::new();
    for hint in super::participants::participant_identity_hints(
        local_user_id,
        local_device_id,
        local_participant_identity,
    ) {
        local_identities.insert(hint);
    }
    if !local_participant_identity.is_empty() {
        local_identities.insert(local_participant_identity.to_owned());
    }

    let mut msc4577_capable_identities = HashSet::new();
    for membership in memberships {
        let is_local =
            membership.user_id == local_user_id && membership.device_id == local_device_id;
        let hints = super::participants::participant_identity_hints(
            &membership.user_id,
            &membership.device_id,
            &membership.member_id,
        );
        if is_local {
            for hint in hints {
                local_identities.insert(hint);
            }
        } else if membership.supports_msc4577_soundboard {
            for hint in hints {
                msc4577_capable_identities.insert(hint);
            }
        }
    }

    connected_remote_identities.into_iter().any(|identity| {
        !identity.is_empty()
            && !local_identities.contains(identity)
            && !msc4577_capable_identities.contains(identity)
    })
}

#[derive(Deserialize)]
struct CallMemberEventEnvelope {
    sender: OwnedUserId,
    content: CallMemberEventContent,
    state_key: CallMemberStateKey,
    origin_server_ts: MilliSecondsSinceUnixEpoch,
}

pub(crate) async fn active_room_call_memberships(room: &Room) -> Vec<ActiveCallMembership> {
    let Ok(events) = room.get_state_events(StateEventType::CallMember).await else {
        return Vec::new();
    };

    let mut active = Vec::new();
    for event in &events {
        let memberships = active_room_call_memberships_from_raw(event);
        if let Some(first) = memberships.first()
            && let Ok(user_id) = UserId::parse(&first.user_id)
        {
            if is_joined(room, &user_id).await {
                active.extend(memberships);
            } else {
                tracing::debug!(
                    room_id = %room.room_id(),
                    user_id = %first.user_id,
                    "skipping call.member for non-joined room user"
                );
            }
        }
    }
    active
}

pub(super) async fn is_joined(room: &Room, user_id: &UserId) -> bool {
    if room.state() != matrix_sdk::RoomState::Joined {
        return false;
    }
    match room.get_member_no_sync(user_id).await {
        Ok(Some(member)) => member.membership() == &MembershipState::Join,
        Ok(None) if !room.are_members_synced() => {
            matches!(
                tokio::time::timeout(LAZY_MEMBER_SYNC_TIMEOUT, room.get_member(user_id)).await,
                Ok(Ok(Some(member))) if member.membership() == &MembershipState::Join
            )
        }
        Ok(None) | Err(_) => false,
    }
}

fn active_room_call_memberships_from_raw(
    raw: &RawAnySyncOrStrippedState,
) -> Vec<ActiveCallMembership> {
    let value = match raw {
        RawAnySyncOrStrippedState::Sync(event) => event.deserialize_as::<serde_json::Value>(),
        RawAnySyncOrStrippedState::Stripped(event) => event.deserialize_as::<serde_json::Value>(),
    };

    value
        .ok()
        .map(active_room_call_memberships_from_value)
        .unwrap_or_default()
}

fn parse_msc4577_soundboard_support(object: &serde_json::Value) -> bool {
    object
        .get("com.tungstn.soundboard")
        .and_then(|value| value.get("msc4577"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
}

/// Evaluate membership expiry in pure `u128` milliseconds without constructing
/// a platform `SystemTime`.
///
/// Ruma's `MembershipData::is_expired` adds `Duration` to `SystemTime`, which
/// panics on Windows when a remote peer advertises a large `expires` value
/// (such as `js_int::UInt::MAX`, `2^53 - 1` ms) that overflows Windows `FILETIME`.
fn is_membership_expired_safe(
    membership: &MembershipData<'_>,
    origin_server_ts: MilliSecondsSinceUnixEpoch,
    now_ms: u64,
) -> bool {
    let expires_ms: u128 = match membership {
        MembershipData::Legacy(data) => data.expires.as_millis(),
        MembershipData::Session(data) => data.expires.as_millis(),
        _ => return true,
    };
    let created_ts_ms: u64 = membership.created_ts().unwrap_or(origin_server_ts).0.into();
    u128::from(created_ts_ms).saturating_add(expires_ms) <= u128::from(now_ms)
}

pub(super) fn active_room_call_memberships_from_value(
    value: serde_json::Value,
) -> Vec<ActiveCallMembership> {
    let raw_content = value.get("content").cloned();
    let session_member_id = raw_content
        .as_ref()
        .and_then(|content| content.get("membershipID"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let top_level_msc4577 = raw_content
        .as_ref()
        .is_some_and(parse_msc4577_soundboard_support);
    let legacy_entries: Vec<serde_json::Value> = raw_content
        .as_ref()
        .and_then(|content| content.get("memberships"))
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let Ok(event) = serde_json::from_value::<CallMemberEventEnvelope>(value) else {
        tracing::debug!("skipping call.member event that failed envelope deserialization");
        return Vec::new();
    };

    let origin: u64 = event.origin_server_ts.0.into();
    let now: u64 = MilliSecondsSinceUnixEpoch::now().0.into();
    if event.sender != event.state_key.user_id()
        || now.saturating_sub(origin) >= MAX_MEMBERSHIP_AGE_MS
        || origin > now.saturating_add(super::e2ee::MAX_FUTURE_SKEW_MS)
    {
        tracing::debug!(
            sender = %event.sender,
            state_key_user = %event.state_key.user_id(),
            age_ms = now.saturating_sub(origin),
            "skipping call.member event due to sender mismatch or timestamp bounds"
        );
        return Vec::new();
    }
    let user_id = event.state_key.user_id().to_string();
    event
        .content
        .memberships()
        .into_iter()
        .filter(|membership| !is_membership_expired_safe(membership, event.origin_server_ts, now))
        .filter(MembershipData::is_room_call)
        .map(|membership| {
            let device_id = membership.device_id().to_string();
            let member_id = match &membership {
                MembershipData::Legacy(data) => data.membership_id.clone(),
                _ => session_member_id
                    .clone()
                    .unwrap_or_else(|| format!("{user_id}:{device_id}")),
            };
            let supports_msc4577_soundboard = match &membership {
                MembershipData::Legacy(_) => {
                    legacy_entries
                        .iter()
                        .find(|entry| {
                            entry.get("device_id").and_then(serde_json::Value::as_str)
                                == Some(device_id.as_str())
                                && entry
                                    .get("membershipID")
                                    .and_then(serde_json::Value::as_str)
                                    == Some(member_id.as_str())
                        })
                        .is_some_and(parse_msc4577_soundboard_support)
                        || top_level_msc4577
                }
                _ => top_level_msc4577,
            };
            let created_ts = membership
                .created_ts()
                .or(Some(event.origin_server_ts))
                .map(|timestamp| timestamp.0.into());
            let (livekit_service_url, livekit_alias, focus_selection) =
                livekit_focus_info(&membership);

            ActiveCallMembership {
                user_id: user_id.clone(),
                device_id,
                member_id,
                created_ts,
                origin_server_ts: origin,
                livekit_service_url,
                livekit_alias,
                focus_selection,
                supports_msc4577_soundboard,
            }
        })
        .collect()
}

fn livekit_focus_info(
    membership: &MembershipData<'_>,
) -> (Option<String>, Option<String>, Option<String>) {
    let (foci, focus_selection) = match membership {
        MembershipData::Legacy(data) => (
            data.foci_active.as_slice(),
            Some("oldest_membership".to_owned()),
        ),
        _ => match membership.focus_active() {
            ActiveFocus::Livekit(active) => (
                membership.foci_preferred().as_slice(),
                Some(active.focus_selection.as_str().to_owned()),
            ),
            _ => return (None, None, None),
        },
    };

    let Some((service_url, alias)) = foci.iter().find_map(|focus| {
        #[allow(
            deprecated,
            reason = "retain backwards compatibility with earlier MSC4195 LegacyLivekit foci and livekit_service_url/livekit_alias fields"
        )]
        match focus {
            Focus::Livekit(focus) | Focus::LegacyLivekit(focus) => {
                let service_url = focus.service_url.as_deref()?;
                super::focus::rtc_url(service_url, "https").ok()?;
                let alias = focus
                    .alias
                    .as_deref()
                    .filter(|alias| !alias.trim().is_empty())
                    .map(ToOwned::to_owned);
                Some((service_url.to_owned(), alias))
            }
            _ => None,
        }
    }) else {
        return (None, None, focus_selection);
    };

    (Some(service_url), alias, focus_selection)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now_ms() -> u64 {
        MilliSecondsSinceUnixEpoch::now().0.into()
    }

    fn session_event(created_ts: u64, expires: u64, origin_server_ts: u64) -> serde_json::Value {
        serde_json::json!({
            "sender": "@alice:example.org",
            "state_key": "_@alice:example.org_DEVICE1_m.call",
            "origin_server_ts": origin_server_ts,
            "content": {
                "application": "m.call",
                "call_id": "",
                "scope": "m.room",
                "device_id": "DEVICE1",
                "membershipID": "member-1",
                "expires": expires,
                "created_ts": created_ts,
                "focus_active": {
                    "focus_selection": "oldest_membership",
                    "type": "livekit"
                },
                "foci_preferred": [{
                    "type": "livekit",
                    "livekit_alias": "!room:example.org",
                    "livekit_service_url": "https://livekit.example.org"
                }]
            }
        })
    }

    #[tokio::test]
    async fn joined_membership_is_required_at_collection_and_submission() {
        use crate::voip::{
            key_transport::send_key_to_devices,
            participants::{CallParticipantDevice, collect_call_memberships},
        };
        use matrix_sdk::{
            ruma::{events::AnySyncStateEvent, room_id, serde::Raw, user_id},
            test_utils::mocks::MatrixMockServer,
        };
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!call:example.org");
        let alice = user_id!("@alice:example.org");
        let events = EventFactory::new().room(room_id).sender(alice);
        let now = now_ms();
        let mut event = session_event(now, 120_000, now);
        event["type"] = super::super::membership::CALL_MEMBER_EVENT_TYPE.into();
        event["event_id"] = "$call-state".into();
        let call_state: Raw<AnySyncStateEvent> = Raw::new(&event)
            .expect("serialize membership event")
            .cast_unchecked();
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id)
                    .add_state_event(events.member(alice))
                    .add_state_event(call_state),
            )
            .await;
        let mut joined = collect_call_memberships(&room).await;
        assert_eq!(joined.len(), 1);
        let recipient = CallParticipantDevice::from(&joined.pop().expect("one eligible recipient"));
        for membership in [MembershipState::Leave, MembershipState::Ban] {
            server
                .sync_room(
                    &client,
                    JoinedRoomBuilder::new(room_id)
                        .add_state_event(events.member(alice).membership(membership)),
                )
                .await;
            assert!(collect_call_memberships(&room).await.is_empty());
            let outcome = send_key_to_devices(
                &client,
                room_id.as_str(),
                "local",
                &super::super::e2ee::generate_sender_key(None).expect("generate key"),
                std::slice::from_ref(&recipient),
            )
            .await
            .expect("send skips inactive recipient");
            assert!(outcome.submitted.is_empty());
            assert!(outcome.blocked.is_empty());
        }
    }

    #[test]
    fn requires_matching_sender_and_recent_server_timestamp() {
        let now = now_ms();
        let mut event = session_event(now, 28_800_000, now);
        event["sender"] = serde_json::json!("@bob:example.org");
        assert!(active_room_call_memberships_from_value(event).is_empty());
        // Element Call renews roughly every hour + jitter with a 4-hour expiry window.
        assert_eq!(
            active_room_call_memberships_from_value(session_event(
                now.saturating_sub(3_600_500),
                14_400_000,
                now.saturating_sub(3_600_500),
            ))
            .len(),
            1
        );
        // Clock/federation jitter slightly past 4h remains tolerated up to 4h + MAX_FUTURE_SKEW_MS.
        assert_eq!(
            active_room_call_memberships_from_value(session_event(
                now.saturating_sub(4 * 60 * 60 * 1000 + 60_000),
                5 * 60 * 60 * 1000,
                now.saturating_sub(4 * 60 * 60 * 1000 + 60_000),
            ))
            .len(),
            1
        );
        // Forged unbounded `expires` cannot keep a membership alive beyond MAX_MEMBERSHIP_AGE_MS.
        assert!(
            active_room_call_memberships_from_value(session_event(
                now,
                28_800_000,
                now.saturating_sub(MAX_MEMBERSHIP_AGE_MS + 1),
            ))
            .is_empty()
        );
    }

    #[test]
    fn max_js_uint_expires_does_not_overflow_or_panic_on_windows() {
        let now = now_ms();
        let max_js_uint = 9_007_199_254_740_991_u64; // js_int::UInt::MAX (2^53 - 1)
        let memberships =
            active_room_call_memberships_from_value(session_event(now, max_js_uint, now));
        assert_eq!(memberships.len(), 1);
        assert_eq!(memberships[0].device_id, "DEVICE1");

        // Zero-duration expires is immediately expired.
        assert!(active_room_call_memberships_from_value(session_event(now, 0, now)).is_empty());
    }

    #[test]
    fn projects_active_session_membership_for_passive_viewing() {
        let now = now_ms();
        let memberships = active_room_call_memberships_from_value(session_event(now, 120_000, now));

        assert_eq!(
            memberships,
            vec![ActiveCallMembership {
                user_id: "@alice:example.org".into(),
                device_id: "DEVICE1".into(),
                member_id: "member-1".into(),
                created_ts: Some(now),
                origin_server_ts: now,
                livekit_service_url: Some("https://livekit.example.org".into()),
                livekit_alias: Some("!room:example.org".into()),
                focus_selection: Some("oldest_membership".into()),
                supports_msc4577_soundboard: false,
            }]
        );
    }

    #[test]
    fn detects_msc4577_soundboard_capability_and_non_msc4577_remote_peers() {
        let now = now_ms();
        let mut tungstn_event = session_event(now, 120_000, now);
        tungstn_event["content"]["com.tungstn.soundboard"] = serde_json::json!({ "msc4577": true });
        let tungstn_memberships = active_room_call_memberships_from_value(tungstn_event);
        assert_eq!(tungstn_memberships.len(), 1);
        assert!(tungstn_memberships[0].supports_msc4577_soundboard);

        let mut legacy_peer_event = session_event(now, 120_000, now);
        legacy_peer_event["sender"] = serde_json::json!("@bob:example.org");
        legacy_peer_event["state_key"] = serde_json::json!("_@bob:example.org_ELEM1_m.call");
        legacy_peer_event["content"]["device_id"] = serde_json::json!("ELEM1");
        let legacy_memberships = active_room_call_memberships_from_value(legacy_peer_event);
        assert_eq!(legacy_memberships.len(), 1);
        assert!(!legacy_memberships[0].supports_msc4577_soundboard);

        // Local device alone (even if not advertising) does not count as a remote non-MSC4577 peer.
        assert!(!has_non_msc4577_remote_peers(
            &tungstn_memberships,
            "@alice:example.org",
            "DEVICE1"
        ));
        assert!(!has_non_msc4577_remote_peers(
            &legacy_memberships,
            "@bob:example.org",
            "ELEM1"
        ));

        // Remote MSC4577-capable peer does not trigger compat mode.
        assert!(!has_non_msc4577_remote_peers(
            &tungstn_memberships,
            "@carol:example.org",
            "CAROL1"
        ));

        // Mixed call containing one remote non-MSC4577 peer triggers compat mode.
        let mut mixed = tungstn_memberships;
        mixed.extend(legacy_memberships);
        assert!(has_non_msc4577_remote_peers(
            &mixed,
            "@alice:example.org",
            "DEVICE1"
        ));

        // Same user on a different non-MSC4577 device counts as a remote non-MSC4577 peer.
        assert!(has_non_msc4577_remote_peers(
            &mixed,
            "@bob:example.org",
            "OTHER_DEV"
        ));
    }

    #[test]
    fn projects_multi_sfu_focus_selection_and_custom_livekit_alias() {
        let now = now_ms();
        let mut event = session_event(now, 14_400_000, now);
        event["content"]["focus_active"] = serde_json::json!({
            "focus_selection": "multi_sfu",
            "type": "livekit"
        });
        event["content"]["foci_preferred"] = serde_json::json!([{
            "type": "livekit",
            "livekit_alias": "!custom-alias:example.org",
            "livekit_service_url": "https://livekit-jwt.call.matrix.example"
        }]);

        let memberships = active_room_call_memberships_from_value(event);
        assert_eq!(memberships.len(), 1);
        assert_eq!(
            memberships[0].livekit_service_url.as_deref(),
            Some("https://livekit-jwt.call.matrix.example")
        );
        assert_eq!(
            memberships[0].livekit_alias.as_deref(),
            Some("!custom-alias:example.org")
        );
        assert_eq!(memberships[0].focus_selection.as_deref(), Some("multi_sfu"));
    }

    #[test]
    fn skips_invalid_peer_focus_urls_and_keeps_valid_public_https_focus() {
        let now = now_ms();
        let mut event = session_event(now, 120_000, now);
        event["content"]["foci_preferred"] = serde_json::json!([
            {
                "type": "livekit",
                "livekit_alias": "!room:example.org",
                "livekit_service_url": "http://127.0.0.1:8080/evil"
            },
            {
                "type": "livekit",
                "livekit_alias": "!room:example.org",
                "livekit_service_url": "https://evil.example.org/jwt?leak=1"
            },
            {
                "type": "livekit",
                "livekit_alias": "!room:example.org",
                "livekit_service_url": "https://livekit.example.org/jwt"
            }
        ]);
        let memberships = active_room_call_memberships_from_value(event);
        assert_eq!(memberships.len(), 1);
        assert_eq!(
            memberships[0].livekit_service_url.as_deref(),
            Some("https://livekit.example.org/jwt")
        );
    }

    #[test]
    fn ruma_uses_content_created_ts_before_origin_server_ts() {
        let now = now_ms();
        let expired_created_ts = now.saturating_sub(120_000);
        let memberships =
            active_room_call_memberships_from_value(session_event(expired_created_ts, 60_000, now));

        assert!(memberships.is_empty());
    }

    #[test]
    fn ruma_uses_origin_server_ts_when_created_ts_is_missing() {
        let now = now_ms();
        let origin_server_ts = now.saturating_sub(120_000);
        let mut event = session_event(origin_server_ts, 60_000, origin_server_ts);
        event["content"]
            .as_object_mut()
            .expect("content is an object")
            .remove("created_ts");
        let memberships = active_room_call_memberships_from_value(event);

        assert!(memberships.is_empty());
    }

    #[test]
    fn ruma_ignores_empty_membership_tombstones() {
        let memberships = active_room_call_memberships_from_value(serde_json::json!({
            "sender": "@alice:example.org",
            "state_key": "_@alice:example.org_DEVICE1_m.call",
            "origin_server_ts": now_ms(),
            "content": {}
        }));

        assert!(memberships.is_empty());
    }

    #[test]
    fn ignores_non_room_call_memberships() {
        let now = now_ms();
        let mut event = session_event(now, 120_000, now);
        event["content"]["scope"] = serde_json::json!("m.user");

        assert!(active_room_call_memberships_from_value(event).is_empty());
    }

    #[test]
    fn expands_active_legacy_membership_arrays() {
        let now = now_ms();
        let memberships = active_room_call_memberships_from_value(serde_json::json!({
            "sender": "@alice:example.org",
            "state_key": "@alice:example.org",
            "origin_server_ts": now,
            "content": {
                "memberships": [{
                    "application": "m.call",
                    "call_id": "",
                    "scope": "m.room",
                    "device_id": "DEVICE1",
                    "membershipID": "legacy-member-1",
                    "expires": 120_000_u64,
                    "created_ts": now,
                    "foci_active": [{
                        "type": "livekit",
                        "livekit_alias": "!room:example.org",
                        "livekit_service_url": "https://livekit.example.org"
                    }]
                }]
            }
        }));

        assert_eq!(memberships.len(), 1);
        assert_eq!(memberships[0].member_id, "legacy-member-1");
        assert_eq!(memberships[0].device_id, "DEVICE1");
        assert!(!memberships[0].supports_msc4577_soundboard);
        assert_eq!(
            memberships[0].livekit_service_url.as_deref(),
            Some("https://livekit.example.org")
        );
    }

    #[test]
    fn parses_msc4577_soundboard_capability_from_legacy_memberships_array() {
        let now = now_ms();
        let memberships = active_room_call_memberships_from_value(serde_json::json!({
            "sender": "@alice:example.org",
            "state_key": "@alice:example.org",
            "origin_server_ts": now,
            "content": {
                "memberships": [
                    {
                        "application": "m.call",
                        "call_id": "",
                        "scope": "m.room",
                        "device_id": "TUNGSTN1",
                        "membershipID": "legacy-member-msc4577",
                        "expires": 120_000_u64,
                        "created_ts": now,
                        "com.tungstn.soundboard": {
                            "msc4577": true
                        },
                        "foci_active": [{
                            "type": "livekit",
                            "livekit_alias": "!room:example.org",
                            "livekit_service_url": "https://livekit.example.org"
                        }]
                    },
                    {
                        "application": "m.call",
                        "call_id": "",
                        "scope": "m.room",
                        "device_id": "LEGACY2",
                        "membershipID": "legacy-member-plain",
                        "expires": 120_000_u64,
                        "created_ts": now,
                        "foci_active": [{
                            "type": "livekit",
                            "livekit_alias": "!room:example.org",
                            "livekit_service_url": "https://livekit.example.org"
                        }]
                    }
                ]
            }
        }));

        assert_eq!(memberships.len(), 2);
        let msc4577 = memberships
            .iter()
            .find(|m| m.device_id == "TUNGSTN1")
            .expect("msc4577 legacy entry");
        let plain = memberships
            .iter()
            .find(|m| m.device_id == "LEGACY2")
            .expect("plain legacy entry");
        assert!(msc4577.supports_msc4577_soundboard);
        assert!(!plain.supports_msc4577_soundboard);

        // From LEGACY2's perspective, only TUNGSTN1 is remote and it supports MSC4577 -> false.
        assert!(!has_non_msc4577_remote_peers(
            &memberships,
            "@alice:example.org",
            "LEGACY2"
        ));
        // From TUNGSTN1's perspective, LEGACY2 is a remote non-MSC4577 device -> true.
        assert!(has_non_msc4577_remote_peers(
            &memberships,
            "@alice:example.org",
            "TUNGSTN1"
        ));
    }

    #[test]
    fn non_msc4577_peer_detection_intersects_call_member_with_connected_livekit_peers() {
        let now = now_ms();
        let memberships = active_room_call_memberships_from_value(serde_json::json!({
            "sender": "@bob:example.org",
            "state_key": "@bob:example.org",
            "origin_server_ts": now,
            "content": {
                "memberships": [
                    {
                        "application": "m.call",
                        "call_id": "",
                        "scope": "m.room",
                        "device_id": "TUNGSTN_BOB",
                        "membershipID": "bob-tungstn-member",
                        "expires": 120_000_u64,
                        "created_ts": now,
                        "com.tungstn.soundboard": {
                            "msc4577": true
                        },
                        "foci_active": [{
                            "type": "livekit",
                            "livekit_alias": "!room:example.org",
                            "livekit_service_url": "https://livekit.example.org"
                        }]
                    },
                    {
                        "application": "m.call",
                        "call_id": "",
                        "scope": "m.room",
                        "device_id": "STALE_LEGACY",
                        "membershipID": "bob-legacy-member",
                        "expires": 120_000_u64,
                        "created_ts": now,
                        "foci_active": [{
                            "type": "livekit",
                            "livekit_alias": "!room:example.org",
                            "livekit_service_url": "https://livekit.example.org"
                        }]
                    }
                ]
            }
        }));

        let bob_tungstn_hints = super::super::participants::participant_identity_hints(
            "@bob:example.org",
            "TUNGSTN_BOB",
            "bob-tungstn-member",
        );
        let bob_legacy_hints = super::super::participants::participant_identity_hints(
            "@bob:example.org",
            "STALE_LEGACY",
            "bob-legacy-member",
        );

        // 1. Offline/stale non-MSC4577 call.member with zero connected remote LiveKit peers -> false.
        assert!(!has_non_msc4577_connected_remote_peers(
            &memberships,
            std::iter::empty::<&str>(),
            "@alice:example.org",
            "ALICE_DEV",
            "alice-local-member",
        ));

        // 2. Only MSC4577-capable remote peer connected (both legacy and hashed identity hints) -> false.
        for hint in &bob_tungstn_hints {
            assert!(
                !has_non_msc4577_connected_remote_peers(
                    &memberships,
                    [hint.as_str()],
                    "@alice:example.org",
                    "ALICE_DEV",
                    "alice-local-member",
                ),
                "stale offline legacy call.member must not activate compat mode when only MSC4577 peer is connected"
            );
        }

        // 3. Connected non-MSC4577 peer in LiveKit -> true.
        assert!(has_non_msc4577_connected_remote_peers(
            &memberships,
            [bob_tungstn_hints[0].as_str(), bob_legacy_hints[1].as_str()],
            "@alice:example.org",
            "ALICE_DEV",
            "alice-local-member",
        ));

        // 4. Connected unknown remote peer without call.member -> true (fail-safe for Element Call).
        assert!(has_non_msc4577_connected_remote_peers(
            &memberships,
            ["@element:example.org:EC1"],
            "@alice:example.org",
            "ALICE_DEV",
            "alice-local-member",
        ));

        // 5. Own local participant identity is never treated as a remote non-MSC4577 peer.
        assert!(!has_non_msc4577_connected_remote_peers(
            &memberships,
            ["alice-local-member", "@alice:example.org:ALICE_DEV"],
            "@alice:example.org",
            "ALICE_DEV",
            "alice-local-member",
        ));
    }
}
