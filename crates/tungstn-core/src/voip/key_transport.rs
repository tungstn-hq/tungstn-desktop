use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use anyhow::Context;
use matrix_sdk::Client as MatrixClient;
use matrix_sdk::encryption::identities::{Device, UserIdentity};
use matrix_sdk::ruma::{OwnedDeviceId, OwnedUserId, serde::Raw};
use matrix_sdk_base::crypto::{CollectStrategy, LocalTrust};

use crate::error::Result;
use crate::voip::e2ee::{
    EncryptionKeysEventContent, EncryptionKeysEventKeys, EncryptionKeysEventMember,
    EncryptionKeysEventSession, SenderKey, VOIP_E2EE_EVENT_TYPE, now_ms,
};
use crate::voip::participants::{CallParticipantDevice, RoomVoiceMembership};

#[derive(Default)]
struct Recipient {
    memberships: BTreeSet<(String, u64)>,
    submissions: u8,
}

/// A successful to-device request can arrive before the peer starts handling
/// call keys. Offer the same key again on the next membership check, once per
/// device and membership incarnation. A failed submission consumes no offer.
#[derive(Default)]
pub(super) struct MediaKeyShares {
    recipients: BTreeMap<CallParticipantDevice, Recipient>,
    pub(super) rotation_due_to_departure: bool,
}

impl MediaKeyShares {
    pub(super) fn for_memberships(&self, memberships: &[RoomVoiceMembership]) -> Self {
        let mut next = Self::default();
        for member in memberships {
            next.recipients
                .entry(member.into())
                .or_default()
                .memberships
                .insert((member.member_id.clone(), member.created_ts));
        }
        for (device, recipient) in &mut next.recipients {
            if let Some(previous) = self.recipients.get(device)
                && previous.memberships == recipient.memberships
            {
                recipient.submissions = previous.submissions;
            }
        }
        next.rotation_due_to_departure = self.rotation_due_to_departure
            || self.recipients.iter().any(|(device, recipient)| {
                recipient.submissions > 0 && !next.recipients.contains_key(device)
            });
        next
    }

    pub(super) fn record_room_departure(&mut self, user_id: &str) -> bool {
        let shared = self
            .recipients
            .iter()
            .any(|(device, recipient)| device.user_id == user_id && recipient.submissions > 0);
        self.rotation_due_to_departure |= shared;
        shared
    }

    pub(super) fn reset_for_rotation(&mut self) {
        self.rotation_due_to_departure = false;
        for recipient in self.recipients.values_mut() {
            recipient.submissions = 0;
        }
    }

    pub(super) fn schedule_publication_offer(&mut self) {
        for recipient in self.recipients.values_mut() {
            recipient.submissions = recipient.submissions.min(1);
        }
    }

    pub(super) fn pending(&self) -> Vec<CallParticipantDevice> {
        self.recipients
            .iter()
            .filter(|(_, recipient)| recipient.submissions < 2)
            .map(|(device, _)| device.clone())
            .collect()
    }

    pub(super) fn record(&mut self, submitted: &HashSet<CallParticipantDevice>, extra_offer: bool) {
        for device in submitted {
            if let Some(recipient) = self.recipients.get_mut(device) {
                // Publication and reciprocal offers leave the scheduled follow-up available.
                recipient.submissions = if extra_offer {
                    recipient.submissions.max(1)
                } else {
                    (recipient.submissions + 1).min(2)
                };
            }
        }
    }
    pub(super) fn note_reciprocal_submission(
        &mut self,
        memberships: &[RoomVoiceMembership],
        submitted: &HashSet<CallParticipantDevice>,
    ) {
        let mut current = self.for_memberships(memberships);
        current.record(submitted, true);
        for device in submitted {
            if let Some(recipient) = current.recipients.remove(device) {
                self.recipients.insert(device.clone(), recipient);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DeviceTrustViolation {
    Blacklisted,
    VerifiedUserChangedIdentity,
    VerifiedUserHasUnsignedDevice,
    UnsignedDehydratedDevice,
}

impl DeviceTrustViolation {
    pub(super) fn user_message(self, user_id: &str) -> String {
        match self {
            Self::Blacklisted => {
                format!("Blocked media key for blacklisted device of {user_id}.")
            }
            Self::VerifiedUserChangedIdentity => format!(
                "Verification warning: {user_id}'s cryptographic identity changed; media key withheld."
            ),
            Self::VerifiedUserHasUnsignedDevice => format!(
                "Verification warning: unverified device detected for verified user {user_id}; media key withheld."
            ),
            Self::UnsignedDehydratedDevice => {
                format!("Blocked media key for unverified backup device of {user_id}.")
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DeviceTrustDecision {
    Allow,
    Block(DeviceTrustViolation),
}

#[derive(Debug, Default)]
pub(super) struct KeyDeliveryOutcome {
    pub(super) submitted: HashSet<CallParticipantDevice>,
    pub(super) blocked: Vec<(CallParticipantDevice, DeviceTrustViolation)>,
}

/// Classifies whether a remote call device is eligible to exchange MatrixRTC media keys,
/// matching `matrix-sdk-crypto`'s `CollectStrategy::ErrorOnVerifiedUserProblem` rules.
pub(super) fn classify_device_trust(
    is_blacklisted: bool,
    local_trust_ignored: bool,
    is_dehydrated: bool,
    is_cross_signed_by_owner: bool,
    user_is_verified: bool,
    user_has_verification_violation: bool,
) -> DeviceTrustDecision {
    if is_blacklisted {
        return DeviceTrustDecision::Block(DeviceTrustViolation::Blacklisted);
    }
    if user_has_verification_violation {
        return DeviceTrustDecision::Block(DeviceTrustViolation::VerifiedUserChangedIdentity);
    }
    if local_trust_ignored {
        return DeviceTrustDecision::Allow;
    }
    if user_is_verified && !is_cross_signed_by_owner {
        return DeviceTrustDecision::Block(DeviceTrustViolation::VerifiedUserHasUnsignedDevice);
    }
    if is_dehydrated && !is_cross_signed_by_owner {
        return DeviceTrustDecision::Block(DeviceTrustViolation::UnsignedDehydratedDevice);
    }
    DeviceTrustDecision::Allow
}

pub(super) fn evaluate_device_trust(
    device: &Device,
    user_identity: Option<&UserIdentity>,
) -> DeviceTrustDecision {
    classify_device_trust(
        device.is_blacklisted(),
        device.local_trust_state() == LocalTrust::Ignored,
        device.is_dehydrated(),
        device.is_cross_signed_by_owner(),
        user_identity.is_some_and(UserIdentity::is_verified),
        user_identity.is_some_and(UserIdentity::has_verification_violation),
    )
}

async fn resolve_recipient_devices<'a>(
    room: &matrix_sdk::Room,
    encryption: &matrix_sdk::encryption::Encryption,
    room_id: &str,
    recipients: &'a [CallParticipantDevice],
) -> Result<Vec<(&'a CallParticipantDevice, Device)>> {
    let mut queried_users = HashSet::new();
    let mut resolved_devices = Vec::new();

    for participant in recipients {
        let user_id = match matrix_sdk::ruma::UserId::parse(&participant.user_id) {
            Ok(user_id) => user_id,
            Err(error) => {
                tracing::warn!(
                    room_id,
                    user_id = %participant.user_id,
                    device_id = %participant.device_id,
                    %error,
                    "ignoring MatrixRTC key recipient with invalid user id"
                );
                continue;
            }
        };
        if !super::member_state::is_joined(room, &user_id).await {
            continue;
        }
        let device_id: matrix_sdk::ruma::OwnedDeviceId = participant.device_id.clone().into();
        let mut device = encryption.get_device(&user_id, &device_id).await?;

        if device.is_none() && queried_users.insert(user_id.to_string()) {
            if let Err(error) = encryption.request_user_identity(&user_id).await {
                tracing::warn!(
                    room_id,
                    user_id = %user_id,
                    %error,
                    "failed to refresh Matrix device keys for MatrixRTC key delivery"
                );
            }
            device = encryption.get_device(&user_id, &device_id).await?;
        }

        let Some(device) = device else {
            tracing::warn!(
                room_id,
                user_id = %user_id,
                device_id = %device_id,
                "MatrixRTC key recipient device is not available yet; delivery will be retried"
            );
            continue;
        };

        resolved_devices.push((participant, device));
    }

    Ok(resolved_devices)
}

async fn filter_trusted_recipients<'a>(
    room: &matrix_sdk::Room,
    encryption: &matrix_sdk::encryption::Encryption,
    room_id: &str,
    resolved_devices: &'a [(&CallParticipantDevice, Device)],
) -> Result<(
    Vec<&'a Device>,
    HashSet<CallParticipantDevice>,
    Vec<(CallParticipantDevice, DeviceTrustViolation)>,
)> {
    // Key queries above may span another sync. Recheck room membership and cross-signing trust
    // immediately before submission using the freshest cached user identities.
    let mut user_identities: HashMap<OwnedUserId, Option<UserIdentity>> = HashMap::new();
    let mut recipient_refs = Vec::new();
    let mut resolved_device_keys = HashSet::new();
    let mut blocked = Vec::new();
    for (participant, device) in resolved_devices {
        if !super::member_state::is_joined(room, device.user_id()).await {
            continue;
        }
        let owner_id = device.user_id().to_owned();
        if !user_identities.contains_key(&owner_id) {
            let identity = encryption.get_user_identity(&owner_id).await?;
            user_identities.insert(owner_id.clone(), identity);
        }
        let user_identity = user_identities.get(&owner_id).and_then(Option::as_ref);
        match evaluate_device_trust(device, user_identity) {
            DeviceTrustDecision::Allow => {
                recipient_refs.push(device);
                resolved_device_keys.insert((*participant).clone());
            }
            DeviceTrustDecision::Block(violation) => {
                tracing::warn!(
                    room_id,
                    user_id = %participant.user_id,
                    device_id = %participant.device_id,
                    ?violation,
                    "blocking outbound MatrixRTC media key for untrusted device"
                );
                blocked.push(((*participant).clone(), violation));
            }
        }
    }
    Ok((recipient_refs, resolved_device_keys, blocked))
}

/// Sends a MatrixRTC media key to eligible active remote call devices.
///
/// Enforces trust-model parity with encrypted chat (`CollectStrategy::ErrorOnVerifiedUserProblem`):
/// blacklisted devices, unsigned devices of verified users, devices of users whose verified
/// identity changed, and unsigned dehydrated devices are pre-filtered and reported as blocked so
/// legitimate call peers still receive keys, while `CollectStrategy::ErrorOnVerifiedUserProblem`
/// provides a TOCTOU backstop during Olm encryption. Never-verified contacts remain allowed.
pub(crate) async fn send_key_to_devices(
    matrix_client: &MatrixClient,
    room_id: &str,
    local_participant_identity: &str,
    key: &SenderKey,
    recipients: &[CallParticipantDevice],
) -> Result<KeyDeliveryOutcome> {
    let room_id_parsed = matrix_sdk::ruma::RoomId::parse(room_id).context("invalid call room")?;
    let room = matrix_client
        .get_room(&room_id_parsed)
        .context("unknown call room")?;
    let encryption = matrix_client.encryption();
    let resolved_devices =
        resolve_recipient_devices(&room, &encryption, room_id, recipients).await?;
    let (recipient_refs, mut resolved_device_keys, blocked) =
        filter_trusted_recipients(&room, &encryption, room_id, &resolved_devices).await?;
    if recipient_refs.is_empty() {
        return Ok(KeyDeliveryOutcome {
            submitted: HashSet::new(),
            blocked,
        });
    }

    let content = EncryptionKeysEventContent {
        keys: EncryptionKeysEventKeys {
            index: key.key_index,
            key: key.key_b64.clone(),
        },
        room_id: room_id.to_owned(),
        member: EncryptionKeysEventMember {
            claimed_device_id: matrix_client
                .device_id()
                .context("no device id")?
                .to_string(),
            id: Some(local_participant_identity.to_owned()),
        },
        session: EncryptionKeysEventSession {
            call_id: String::new(),
            application: "m.call".into(),
            scope: "m.room".into(),
        },
        sent_ts: now_ms(),
    };

    let failures = encryption
        .encrypt_and_send_raw_to_device(
            recipient_refs,
            VOIP_E2EE_EVENT_TYPE,
            Raw::new(&serde_json::to_value(content)?)
                .expect("to-device encryption key payload must serialize")
                .cast_unchecked(),
            CollectStrategy::ErrorOnVerifiedUserProblem,
        )
        .await?;

    let resolved = resolved_device_keys.len();
    for (user_id, device_id) in &failures {
        tracing::warn!(
            room_id,
            user_id = %user_id,
            device_id = %device_id,
            "MatrixRTC media-key delivery failed; delivery will be retried"
        );
    }
    remove_failed_devices(&mut resolved_device_keys, &failures);
    tracing::info!(
        key_index = key.key_index,
        intended = recipients.len(),
        resolved,
        blocked = blocked.len(),
        submitted = resolved_device_keys.len(),
        "submitted MatrixRTC media key to call devices"
    );
    Ok(KeyDeliveryOutcome {
        submitted: resolved_device_keys,
        blocked,
    })
}

fn remove_failed_devices(
    submitted: &mut HashSet<CallParticipantDevice>,
    failures: &[(OwnedUserId, OwnedDeviceId)],
) {
    for (user_id, device_id) in failures {
        submitted.remove(&CallParticipantDevice {
            user_id: user_id.to_string(),
            device_id: device_id.to_string(),
        });
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use matrix_sdk::ruma::{OwnedDeviceId, UserId};

    use super::{
        CallParticipantDevice, DeviceTrustDecision, DeviceTrustViolation, MediaKeyShares,
        RoomVoiceMembership, classify_device_trust, remove_failed_devices,
    };

    fn member(user: &str, device: &str, incarnation: &str) -> RoomVoiceMembership {
        RoomVoiceMembership {
            user_id: user.into(),
            device_id: device.into(),
            member_id: incarnation.into(),
            participant_identity_hints: vec![],
            created_ts: 1,
        }
    }

    #[test]
    fn a_peer_that_missed_the_first_submission_gets_the_same_slot_on_the_next_check() {
        let first = member("@alice:example.org", "A", "joined");
        let device = CallParticipantDevice::from(&first);
        let members = [first];
        let mut shares = MediaKeyShares::default().for_memberships(&members);
        assert_eq!(shares.pending().as_slice(), std::slice::from_ref(&device));
        let accepted = HashSet::from([device.clone()]);
        shares.record(&accepted, false);
        let mut next = shares.for_memberships(&members);
        assert_eq!(next.pending(), [device]);
        next.record(&accepted, false);
        let mut stable = next.for_memberships(&members);
        assert!(stable.pending().is_empty());
        stable.schedule_publication_offer();
        assert_eq!(stable.pending(), [CallParticipantDevice::from(&members[0])]);
        stable.record(&HashSet::new(), true);
        assert_eq!(stable.for_memberships(&members).pending(), stable.pending());
        stable.record(&accepted, false);
        assert!(stable.pending().is_empty());
    }

    #[test]
    fn rejoining_on_the_same_device_restarts_only_its_offers() {
        let first = member("@alice:example.org", "A", "first");
        let other = member("@alice:example.org", "B", "stable");
        let mut members = vec![first, other];
        let mut shares = MediaKeyShares::default().for_memberships(&members);
        let accepted = shares.pending().into_iter().collect();
        shares.record(&accepted, false);
        shares.record(&accepted, false);
        members[0].member_id = "rejoined".into();
        let next = shares.for_memberships(&members);
        assert!(!next.rotation_due_to_departure);
        assert_eq!(next.pending(), [CallParticipantDevice::from(&members[0])]);
        members[0].member_id = "first".into();
        members[0].created_ts += 1;
        assert_eq!(shares.for_memberships(&members).pending(), next.pending());
        let mut departed = shares.for_memberships(&members[1..]);
        assert!(departed.rotation_due_to_departure);
        departed = departed.for_memberships(&members[1..]);
        assert!(departed.rotation_due_to_departure);
        departed.reset_for_rotation();
        assert!(!departed.rotation_due_to_departure);
        assert_eq!(
            departed.pending(),
            [CallParticipantDevice::from(&members[1])]
        );
    }

    #[test]
    fn failed_media_key_recipients_are_not_checkpointed_as_delivered() {
        let members = [
            member("@alice:example.org", "FAILED", "one"),
            member("@bob:example.org", "DELIVERED", "two"),
        ];
        let failed = CallParticipantDevice::from(&members[0]);
        let success = CallParticipantDevice::from(&members[1]);
        let mut delivered = HashSet::from([failed.clone(), success.clone()]);
        let failures = vec![(
            UserId::parse("@alice:example.org").expect("valid user id"),
            OwnedDeviceId::from("FAILED"),
        )];

        remove_failed_devices(&mut delivered, &failures);
        assert_eq!(delivered, HashSet::from([success]));
        let mut shares = MediaKeyShares::default().for_memberships(&members);
        shares.record(&delivered, false);
        shares.record(&delivered, false);
        assert_eq!(shares.pending(), [failed]);
    }

    #[test]
    fn classify_device_trust_matches_error_on_verified_user_problem_truth_table() {
        // 1. Blacklisted device is always blocked (even if cross-signed or never-verified).
        assert_eq!(
            classify_device_trust(true, false, false, true, true, false),
            DeviceTrustDecision::Block(DeviceTrustViolation::Blacklisted)
        );
        assert_eq!(
            classify_device_trust(true, true, false, false, false, false),
            DeviceTrustDecision::Block(DeviceTrustViolation::Blacklisted)
        );

        // 2. Verified user + cross-signed device is allowed.
        assert_eq!(
            classify_device_trust(false, false, false, true, true, false),
            DeviceTrustDecision::Allow
        );

        // 3. Verified user + unsigned device is blocked.
        assert_eq!(
            classify_device_trust(false, false, false, false, true, false),
            DeviceTrustDecision::Block(DeviceTrustViolation::VerifiedUserHasUnsignedDevice)
        );

        // 4. Verified user + unsigned device + explicit LocalTrust::Ignored is allowed.
        assert_eq!(
            classify_device_trust(false, true, false, false, true, false),
            DeviceTrustDecision::Allow
        );

        // 5. Verified user whose cryptographic identity changed is blocked even with LocalTrust::Ignored.
        assert_eq!(
            classify_device_trust(false, true, false, true, false, true),
            DeviceTrustDecision::Block(DeviceTrustViolation::VerifiedUserChangedIdentity)
        );
        assert_eq!(
            classify_device_trust(false, false, false, false, false, true),
            DeviceTrustDecision::Block(DeviceTrustViolation::VerifiedUserChangedIdentity)
        );

        // 6. Never-verified user + unsigned non-dehydrated device is allowed.
        assert_eq!(
            classify_device_trust(false, false, false, false, false, false),
            DeviceTrustDecision::Allow
        );

        // 7. Never-verified user + unsigned dehydrated device is blocked (cross-signed dehydrated allowed).
        assert_eq!(
            classify_device_trust(false, false, true, false, false, false),
            DeviceTrustDecision::Block(DeviceTrustViolation::UnsignedDehydratedDevice)
        );
        assert_eq!(
            classify_device_trust(false, false, true, true, false, false),
            DeviceTrustDecision::Allow
        );
    }
}
