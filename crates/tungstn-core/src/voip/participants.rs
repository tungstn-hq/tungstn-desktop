//! MatrixRTC participant discovery and LiveKit identity mapping.

use std::collections::HashMap;

use base64::{Engine as _, engine::general_purpose};
use matrix_sdk::Room;
use sha2::{Digest, Sha256};

use super::member_state::{ActiveCallMembership, active_room_call_memberships};

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct CallParticipantDevice {
    pub user_id: String,
    pub device_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RoomVoiceMembership {
    pub user_id: String,
    pub device_id: String,
    pub member_id: String,
    pub participant_identity_hints: Vec<String>,
    pub created_ts: u64,
}

pub(crate) fn legacy_participant_identity(user_id: &str, device_id: &str) -> String {
    format!("{user_id}:{device_id}")
}

fn modern_participant_identity(user_id: &str, device_id: &str, member_id: &str) -> String {
    let serialized = serde_json::to_vec(&[user_id, device_id, member_id])
        .expect("a fixed-size string array is always JSON serializable");
    let digest = Sha256::digest(serialized);
    general_purpose::STANDARD_NO_PAD.encode(digest)
}

/// The canonical Matrix user/device identity is always first.
pub(crate) fn participant_identity_hints(
    user_id: &str,
    device_id: &str,
    member_id: &str,
) -> Vec<String> {
    vec![
        legacy_participant_identity(user_id, device_id),
        modern_participant_identity(user_id, device_id, member_id),
    ]
}

/// Map every MatrixRTC LiveKit identity hint (legacy `@user:server:device` and
/// modern SHA-256 subject) for each active device membership to its canonical
/// `(user_id, device_id)` key so multi-SFU deduplication collapses cross-SFU
/// representations of the same device.
pub(crate) fn participant_identity_aliases_from_memberships(
    memberships: &[ActiveCallMembership],
) -> HashMap<String, String> {
    let mut aliases = HashMap::with_capacity(memberships.len() * 2);
    for membership in memberships {
        let canonical = legacy_participant_identity(&membership.user_id, &membership.device_id);
        for hint in participant_identity_hints(
            &membership.user_id,
            &membership.device_id,
            &membership.member_id,
        ) {
            aliases.insert(hint, canonical.clone());
        }
    }
    aliases
}

/// Map every MatrixRTC LiveKit identity hint (legacy `@user:server:device` and
/// modern SHA-256 subject) for each active device membership directly to its
/// bare Matrix user ID (`@user:server`) for user-scoped controls like local mute.
pub(crate) fn participant_user_ids_from_memberships(
    memberships: &[ActiveCallMembership],
) -> HashMap<String, String> {
    let mut user_ids = HashMap::with_capacity(memberships.len() * 2);
    for membership in memberships {
        for hint in participant_identity_hints(
            &membership.user_id,
            &membership.device_id,
            &membership.member_id,
        ) {
            user_ids.insert(hint, membership.user_id.clone());
        }
    }
    user_ids
}

/// Resolve a LiveKit participant identity to its canonical bare Matrix user ID.
/// Prefers explicit MatrixRTC membership hints (which handle hashed modern
/// subjects) and falls back to stripping `:DEVICE` suffixes from legacy MXIDs.
pub(crate) fn resolve_participant_user_id<'a>(
    participant_identity: &'a str,
    identity_user_ids: &'a HashMap<String, String>,
) -> Option<&'a str> {
    if let Some(user_id) = identity_user_ids.get(participant_identity) {
        return Some(user_id.as_str());
    }
    strip_device_suffix_from_matrix_identity(participant_identity)
}

fn is_valid_port(segment: &str) -> bool {
    !segment.is_empty()
        && !segment.starts_with('0')
        && segment.bytes().all(|b| b.is_ascii_digit())
        && segment.parse::<u16>().is_ok()
}

fn strip_device_suffix_from_matrix_identity(identity: &str) -> Option<&str> {
    if !identity.starts_with('@') {
        return None;
    }
    let local_end = identity.find(':')?;
    if local_end <= 1 {
        return None;
    }
    let rest_start = local_end + 1;
    let rest = &identity[rest_start..];
    if rest.is_empty() {
        return None;
    }
    if rest.starts_with('[') {
        let bracket_end = rest.find(']')?;
        let after_bracket = &rest[bracket_end + 1..];
        if after_bracket.is_empty() {
            return Some(identity);
        }
        let after_colon = after_bracket.strip_prefix(':')?;
        let mut segments = after_colon.split(':');
        let first = segments.next()?;
        let second = segments.next();
        let first_is_port = is_valid_port(first);
        if first_is_port {
            if second.is_some() {
                let end = rest_start + bracket_end + 1 + 1 + first.len();
                return Some(&identity[..end]);
            }
            return Some(identity);
        }
        let end = rest_start + bracket_end + 1;
        return Some(&identity[..end]);
    }
    let mut segments = rest.split(':');
    let host = segments.next()?;
    if host.is_empty() {
        return None;
    }
    let second = segments.next();
    let third = segments.next();
    let Some(second) = second else {
        return Some(identity);
    };
    let second_is_port = is_valid_port(second);
    if second_is_port {
        if third.is_some() {
            return Some(&identity[..rest_start + host.len() + 1 + second.len()]);
        }
        return Some(identity);
    }
    Some(&identity[..rest_start + host.len()])
}

impl From<&RoomVoiceMembership> for CallParticipantDevice {
    fn from(membership: &RoomVoiceMembership) -> Self {
        Self {
            user_id: membership.user_id.clone(),
            device_id: membership.device_id.clone(),
        }
    }
}

pub(crate) async fn collect_call_memberships(room: &Room) -> Vec<RoomVoiceMembership> {
    let mut memberships = active_room_call_memberships(room)
        .await
        .into_iter()
        .map(|membership| RoomVoiceMembership {
            participant_identity_hints: participant_identity_hints(
                &membership.user_id,
                &membership.device_id,
                &membership.member_id,
            ),
            user_id: membership.user_id,
            device_id: membership.device_id,
            member_id: membership.member_id,
            created_ts: membership.created_ts.unwrap_or_default(),
        })
        .collect::<Vec<_>>();

    memberships.sort_by(|a, b| {
        a.user_id
            .cmp(&b.user_id)
            .then(a.device_id.cmp(&b.device_id))
            .then(a.member_id.cmp(&b.member_id))
    });
    memberships.dedup_by(|a, b| {
        a.user_id == b.user_id && a.device_id == b.device_id && a.member_id == b.member_id
    });
    memberships
}

/// Older key events only identify the device. Resolve them if its current
/// membership is unambiguous. Explicit incarnations must always match.
pub(super) fn key_sender_membership(
    memberships: Vec<RoomVoiceMembership>,
    sender: &str,
    device_id: &str,
    member_id: Option<&str>,
) -> Option<RoomVoiceMembership> {
    let mut matches = memberships.into_iter().filter(|member| {
        member.user_id == sender
            && member.device_id == device_id
            && member_id.is_none_or(|id| id == member.member_id)
    });
    let member = matches.next()?;
    matches.next().is_none().then_some(member)
}

pub(crate) fn remote_memberships(
    memberships: Vec<RoomVoiceMembership>,
    local_user: &str,
    local_device: &str,
) -> Vec<RoomVoiceMembership> {
    memberships
        .into_iter()
        .filter(|membership| {
            membership.user_id != local_user || membership.device_id != local_device
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn participant_identity_hints_match_matrix_rtc_contracts() {
        assert_eq!(
            legacy_participant_identity("@alice:example.org", "DEVICE"),
            "@alice:example.org:DEVICE"
        );
        assert_eq!(
            modern_participant_identity("@alice:example.org", "DEVICE", "member-123"),
            "zIZAOerm4KvvkI7pBmE9/6V4hxgIu9VAAvN696pyi+8"
        );
        assert_eq!(
            participant_identity_hints("@alice:example.org", "DEVICE", "member-123"),
            vec![
                "@alice:example.org:DEVICE",
                "zIZAOerm4KvvkI7pBmE9/6V4hxgIu9VAAvN696pyi+8",
            ]
        );
    }

    #[test]
    fn member_id_cannot_claim_a_sibling_devices_canonical_identity() {
        let user = "@alice:example.org";
        let sibling = legacy_participant_identity(user, "SECOND");
        for member_id in ["SECOND", &sibling] {
            let hints = participant_identity_hints(user, "FIRST", member_id);
            assert!(!hints.contains(&sibling));
            assert!(hints.contains(&modern_participant_identity(user, "FIRST", member_id)));
        }
    }

    #[test]
    fn legacy_key_events_require_a_unique_authenticated_device_membership() {
        let event = serde_json::json!({
            "room_id": "!room:example.org", "keys": {"index": 1, "key": "example"},
            "member": {"claimed_device_id": "A"},
        });
        let parsed =
            crate::voip::e2ee::parse_encryption_keys_event_content(&event).expect("legacy key");
        assert!(parsed.member.id.is_none());
        let user = "@alice:example.org";
        let active = membership(user, "A", "current");
        let other_device = membership(user, "B", "current");
        assert_eq!(
            key_sender_membership(
                vec![active.clone(), other_device],
                user,
                "A",
                parsed.member.id.as_deref()
            ),
            Some(active.clone())
        );
        let both = vec![active.clone(), membership(user, "A", "other")];
        assert!(key_sender_membership(both.clone(), user, "A", None).is_none());
        assert!(key_sender_membership(both.clone(), user, "A", Some("unknown")).is_none());
        assert_eq!(
            key_sender_membership(both, user, "A", Some("current")),
            Some(active)
        );
    }

    #[test]
    fn excludes_only_the_local_matrix_device_regardless_of_media_identity() {
        let other = membership("@alice:example.org", "B", "two");
        let peer = membership("@bob:example.org", "A", "three");
        let memberships = vec![
            membership("@alice:example.org", "A", "one"),
            other.clone(),
            peer.clone(),
        ];
        assert_eq!(
            remote_memberships(memberships, "@alice:example.org", "A"),
            vec![other, peer]
        );
    }

    #[test]
    fn participant_identity_aliases_map_legacy_and_modern_hints_to_canonical_device_key() {
        let membership = super::super::member_state::ActiveCallMembership {
            user_id: "@garboetlr:matrix.org".into(),
            device_id: "9A0MbHbplk".into(),
            member_id: "member-42".into(),
            created_ts: Some(1_000),
            origin_server_ts: 1_000,
            livekit_service_url: Some("https://livekit-jwt.call.matrix.org".into()),
            livekit_alias: None,
            focus_selection: Some("multi_sfu".into()),
            supports_msc4577_soundboard: false,
        };
        let aliases = participant_identity_aliases_from_memberships(&[membership]);
        let legacy = legacy_participant_identity("@garboetlr:matrix.org", "9A0MbHbplk");
        let modern =
            modern_participant_identity("@garboetlr:matrix.org", "9A0MbHbplk", "member-42");

        assert_eq!(aliases.get(&legacy), Some(&legacy));
        assert_eq!(aliases.get(&modern), Some(&legacy));

        let user_ids = participant_user_ids_from_memberships(&[
            super::super::member_state::ActiveCallMembership {
                user_id: "@garboetlr:matrix.org".into(),
                device_id: "9A0MbHbplk".into(),
                member_id: "member-42".into(),
                created_ts: Some(1_000),
                origin_server_ts: 1_000,
                livekit_service_url: None,
                livekit_alias: None,
                focus_selection: None,
                supports_msc4577_soundboard: false,
            },
        ]);
        assert_eq!(
            resolve_participant_user_id(&modern, &user_ids),
            Some("@garboetlr:matrix.org")
        );
        assert_eq!(
            resolve_participant_user_id(&legacy, &HashMap::new()),
            Some("@garboetlr:matrix.org")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:example.org:8448:DEV1", &HashMap::new()),
            Some("@alice:example.org:8448")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:example.org:DEV:SUB", &HashMap::new()),
            Some("@alice:example.org")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:example.org:123456", &HashMap::new()),
            Some("@alice:example.org")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:example.org:0", &HashMap::new()),
            Some("@alice:example.org")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:example.org:65535", &HashMap::new()),
            Some("@alice:example.org:65535")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:example.org:65536", &HashMap::new()),
            Some("@alice:example.org")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]", &HashMap::new()),
            Some("@alice:[::1]")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]:8448", &HashMap::new()),
            Some("@alice:[::1]:8448")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]:8448:DEV1", &HashMap::new()),
            Some("@alice:[::1]:8448")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]:8448:DEV:SUB", &HashMap::new()),
            Some("@alice:[::1]:8448")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]:DEV1", &HashMap::new()),
            Some("@alice:[::1]")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]:DEV:SUB", &HashMap::new()),
            Some("@alice:[::1]")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]:123456", &HashMap::new()),
            Some("@alice:[::1]")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]:65535", &HashMap::new()),
            Some("@alice:[::1]:65535")
        );
        assert_eq!(
            resolve_participant_user_id("@alice:[::1]:65536", &HashMap::new()),
            Some("@alice:[::1]")
        );
        assert_eq!(
            resolve_participant_user_id("unmapped-opaque-hash", &HashMap::new()),
            None
        );
    }

    fn membership(user_id: &str, device_id: &str, member_id: &str) -> RoomVoiceMembership {
        RoomVoiceMembership {
            user_id: user_id.into(),
            device_id: device_id.into(),
            member_id: member_id.into(),
            participant_identity_hints: vec![format!("{user_id}:{member_id}")],
            created_ts: 1,
        }
    }
}
