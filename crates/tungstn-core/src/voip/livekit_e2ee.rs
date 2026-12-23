//! MatrixRTC-compatible E2EE configuration for the native LiveKit room.
//!
//! MatrixRTC distributes participant-scoped key material. LiveKit's Rust SDK defaults do not
//! match the browser key provider, so every compatibility-sensitive option is explicit here.

use super::remote_key_rings::RemoteKeyRings;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD},
};
use livekit::e2ee::key_provider::{
    KeyDerivationAlgorithm, KeyProvider, KeyProviderOptions, RemoteKeyResolver,
};
use livekit::{
    e2ee::{E2eeOptions, EncryptionType},
    id::ParticipantIdentity,
};
use sha2::{Digest, Sha256};
use thiserror::Error;
use zeroize::{Zeroize, Zeroizing};

// Bound both active Matrix ownership records and native receive key rings.
pub(super) const MAX_REMOTE_IDENTITIES: usize = 512;
const MAX_ALIASES_PER_DEVICE: usize = 8;
pub(super) const MAX_IDENTITIES_PER_USER: usize = 32;
const MAX_IDENTITY_BYTES: usize = 1024;
const MAX_ENCODED_KEY_BYTES: usize = 64;

const MATRIX_RTC_RATCHET_SALT: &[u8] = b"LKFrameEncryptionKey";
const MATRIX_RTC_RATCHET_WINDOW_SIZE: i32 = 0;
const MATRIX_RTC_FAILURE_TOLERANCE: i32 = 10;
const MATRIX_RTC_KEY_RING_SIZE: i32 = 256;

/// Participant-scoped LiveKit keys configured to interoperate with MatrixRTC web clients.
pub(crate) struct MatrixRtcE2eeKeyProvider {
    provider: KeyProvider,
    latest_local_key: Option<(ParticipantIdentity, u8)>,
    local_key_slots: HashSet<(ParticipantIdentity, u8)>,
    remote_keys: HashMap<ParticipantIdentity, RemoteIdentity>,
    rings: Arc<RemoteKeyRings>,
    subscriber_rings: HashMap<String, Arc<RemoteKeyRings>>,
    next_use: u64,
}

struct RemoteIdentity {
    user_id: String,
    native: Arc<KeyProvider>,
    subscriber_natives: HashMap<String, Arc<KeyProvider>>,
    last_used: u64,
    // The first hint is the canonical Matrix user/device identity. Other
    // aliases support different LiveKit versions and call incarnations.
    device: ParticipantIdentity,
    latest: RemoteKeyEpoch,
    // The u8 slot bounds this map to the 256 entries available in the native ring.
    slots: HashMap<u8, RemoteKeyMetadata>,
}

struct RemoteKeyMetadata {
    sent_ts: u64,
    digest: [u8; 32],
    key: Zeroizing<Vec<u8>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RemoteKeyEpoch {
    key_index: u8,
    sent_ts: u64,
}

pub(crate) struct RemoteKeyInstall {
    pub(crate) installed: bool,
    pub(crate) current_identities: Vec<ParticipantIdentity>,
}

impl MatrixRtcE2eeKeyProvider {
    pub(crate) fn new() -> Self {
        let rings = Arc::new(RemoteKeyRings::default());
        Self {
            provider: KeyProvider::new(matrix_rtc_key_provider_options())
                .with_remote_key_resolver(rings.clone()),
            rings,
            subscriber_rings: HashMap::new(),
            latest_local_key: None,
            local_key_slots: HashSet::new(),
            remote_keys: HashMap::new(),
            next_use: 0,
        }
    }

    fn next_use_seq(&mut self) -> u64 {
        self.next_use = self.next_use.saturating_add(1);
        self.next_use
    }

    pub(crate) fn encryption_options(&self) -> E2eeOptions {
        E2eeOptions {
            encryption_type: EncryptionType::Gcm,
            key_provider: self.provider.clone(),
        }
    }

    /// Create an isolated `E2eeOptions` for a secondary multi-SFU subscriber room so
    /// each SFU keeps its own `sif_trailer`, pre-hydrated with all currently active
    /// remote MatrixRTC keys.
    pub(crate) fn subscriber_encryption_options(
        &mut self,
        focus_key: &str,
    ) -> Result<E2eeOptions, LiveKitE2eeError> {
        self.remove_subscriber_rings(focus_key);
        let rings = Arc::new(RemoteKeyRings::default());
        let mut hydrated: Vec<(ParticipantIdentity, Arc<KeyProvider>)> =
            Vec::with_capacity(self.remote_keys.len());
        for (identity, state) in &self.remote_keys {
            let native = rings.for_track(identity);
            for (&slot, metadata) in &state.slots {
                if !native.set_key(identity, i32::from(slot), metadata.key.to_vec()) {
                    return Err(LiveKitE2eeError::KeyRejected);
                }
            }
            rings.admit(&state.user_id, identity, &native);
            hydrated.push((identity.clone(), native));
        }
        for (identity, native) in hydrated {
            if let Some(state) = self.remote_keys.get_mut(&identity) {
                state
                    .subscriber_natives
                    .insert(focus_key.to_owned(), native);
            }
        }
        self.subscriber_rings
            .insert(focus_key.to_owned(), rings.clone());
        Ok(E2eeOptions {
            encryption_type: EncryptionType::Gcm,
            key_provider: KeyProvider::new(matrix_rtc_key_provider_options())
                .with_remote_key_resolver(rings),
        })
    }

    /// Retire and drop the isolated remote key rings owned by a detached subscriber SFU.
    pub(crate) fn remove_subscriber_rings(&mut self, focus_key: &str) {
        let Some(rings) = self.subscriber_rings.remove(focus_key) else {
            return;
        };
        for (identity, state) in &mut self.remote_keys {
            if let Some(native) = state.subscriber_natives.remove(focus_key) {
                let _ = rings.retire(identity, &native, state.slots.keys().copied());
            }
        }
    }

    pub(crate) fn set_local_key(
        &mut self,
        identity: &str,
        key_index: u8,
        key_base64: &str,
    ) -> Result<(), LiveKitE2eeError> {
        // Validate identity and key material before mutating any state so invalid input
        // can never wipe an active sender key slot.
        let identity = parse_identity(identity)?;
        let key = decode_key(key_base64)?;
        if !self
            .provider
            .set_key(&identity, i32::from(key_index), key.to_vec())
        {
            return Err(LiveKitE2eeError::KeyRejected);
        }
        let prior_slots: Vec<(ParticipantIdentity, u8)> = self
            .local_key_slots
            .iter()
            .filter(|(prev_identity, prev_slot)| {
                prev_identity != &identity || *prev_slot != key_index
            })
            .cloned()
            .collect();
        self.local_key_slots.insert((identity.clone(), key_index));
        self.latest_local_key = Some((identity, key_index));
        for (prev_identity, prev_slot) in prior_slots {
            let mut replacement = Zeroizing::new([0u8; 32]);
            aws_lc_rs::rand::fill(replacement.as_mut())
                .map_err(|_| LiveKitE2eeError::KeyRejected)?;
            if !self.provider.overwrite_key_slot(
                &prev_identity,
                i32::from(prev_slot),
                replacement.to_vec(),
            ) {
                return Err(LiveKitE2eeError::KeyRejected);
            }
            self.local_key_slots.remove(&(prev_identity, prev_slot));
        }
        Ok(())
    }

    pub(crate) fn latest_local_key_index(&self) -> Option<u8> {
        self.latest_local_key
            .as_ref()
            .map(|(_, key_index)| *key_index)
    }

    pub(crate) fn latest_remote_key_index(&self, identity: &str) -> Option<u8> {
        self.remote_keys
            .get(&ParticipantIdentity::from(identity))
            .map(|state| state.latest.key_index)
    }

    /// Install a remote MatrixRTC key for every LiveKit identity alias associated with its sender.
    ///
    /// The result distinguishes stored key material from identities whose active MatrixRTC epoch
    /// advanced. Native LiveKit frame cryptors must be updated explicitly for the latter; unlike
    /// the browser SDK, the Rust key provider does not emit participant-scoped key-index events.
    pub(crate) fn set_remote_key(
        &mut self,
        user_id: &str,
        identity_hints: &[String],
        key_index: u8,
        sent_ts: u64,
        key_base64: &str,
    ) -> Result<RemoteKeyInstall, LiveKitE2eeError> {
        if sent_ts > super::e2ee::now_ms().saturating_add(super::e2ee::MAX_FUTURE_SKEW_MS) {
            return Err(LiveKitE2eeError::InvalidTimestamp);
        }
        if identity_hints.len() > MAX_ALIASES_PER_DEVICE {
            return Err(LiveKitE2eeError::IdentityLimit);
        }
        let identities = identity_hints
            .iter()
            .map(|identity| parse_identity(identity))
            .collect::<Result<HashSet<_>, _>>()?;
        let device = identity_hints
            .first()
            .map(|s| ParticipantIdentity::from(s.as_str()))
            .ok_or(LiveKitE2eeError::MissingParticipantIdentity)?;
        if identities.iter().any(|id| {
            self.latest_local_key
                .as_ref()
                .is_some_and(|(local, _)| local == id)
                || self
                    .remote_keys
                    .get(id)
                    .is_some_and(|state| state.user_id != user_id || state.device != device)
        }) {
            return Err(LiveKitE2eeError::IdentityConflict);
        }
        let key = decode_key(key_base64)?;
        let expired = self.plan_identity_evictions(user_id, &device, &identities)?;
        let evictable: HashSet<_> = expired.iter().cloned().collect();
        self.rings
            .check_native_capacity(user_id, &identities, &evictable)?;
        for subscriber_rings in self.subscriber_rings.values() {
            subscriber_rings.check_native_capacity(user_id, &identities, &evictable)?;
        }
        self.retire_identities(expired)?;
        let digest: [u8; 32] = Sha256::digest(&key).into();
        let mut installed = false;
        let mut current_identities = Vec::new();
        for identity in identities {
            let native = self.rings.for_track(&identity);
            let use_seq = self.next_use_seq();
            if let Some(state) = self.remote_keys.get_mut(&identity) {
                state.last_used = use_seq;
            }
            if let Some(state) = self.remote_keys.get_mut(&identity)
                && let Some(metadata) = state.slots.get_mut(&key_index)
            {
                if metadata.sent_ts >= sent_ts {
                    continue;
                }
                if metadata.digest == digest {
                    // Reinstalling a duplicate key resets the native frame cryptor.
                    metadata.sent_ts = sent_ts;
                    if state.latest.key_index == key_index {
                        state.latest.sent_ts = state.latest.sent_ts.max(sent_ts);
                    }
                    continue;
                }
            }
            if !native.set_key(&identity, i32::from(key_index), key.to_vec()) {
                return Err(LiveKitE2eeError::KeyRejected);
            }
            let mut subscriber_natives = HashMap::with_capacity(self.subscriber_rings.len());
            for (focus_key, sub_rings) in &self.subscriber_rings {
                let sub_native = sub_rings.for_track(&identity);
                if !sub_native.set_key(&identity, i32::from(key_index), key.to_vec()) {
                    return Err(LiveKitE2eeError::KeyRejected);
                }
                sub_rings.admit(user_id, &identity, &sub_native);
                subscriber_natives.insert(focus_key.clone(), sub_native);
            }
            installed = true;
            let epoch = RemoteKeyEpoch { key_index, sent_ts };
            let state =
                self.remote_keys
                    .entry(identity.clone())
                    .or_insert_with(|| RemoteIdentity {
                        user_id: user_id.to_owned(),
                        native,
                        subscriber_natives: HashMap::new(),
                        last_used: use_seq,
                        device: device.clone(),
                        slots: HashMap::new(),
                        latest: epoch,
                    });
            state.subscriber_natives.extend(subscriber_natives);
            self.rings.admit(user_id, &identity, &state.native);
            state.slots.insert(
                key_index,
                RemoteKeyMetadata {
                    sent_ts,
                    digest,
                    key: Zeroizing::new(key.to_vec()),
                },
            );
            if sent_ts >= state.latest.sent_ts {
                state.latest = epoch;
                current_identities.push(identity);
            }
        }
        Ok(RemoteKeyInstall {
            installed,
            current_identities,
        })
    }

    fn plan_identity_evictions(
        &self,
        user_id: &str,
        device: &ParticipantIdentity,
        identities: &HashSet<ParticipantIdentity>,
    ) -> Result<Vec<ParticipantIdentity>, LiveKitE2eeError> {
        let additional = identities
            .iter()
            .filter(|id| !self.remote_keys.contains_key(*id))
            .count();
        if additional == 0 {
            return Ok(Vec::new());
        }
        let mut device_keys: Vec<_> = self
            .remote_keys
            .iter()
            .filter(|(_, state)| state.user_id == user_id && state.device == *device)
            .collect();
        let evictions = (device_keys.len() + additional).saturating_sub(MAX_ALIASES_PER_DEVICE);
        let user_count = self
            .remote_keys
            .values()
            .filter(|state| state.user_id == user_id)
            .count();
        if user_count + additional - evictions > MAX_IDENTITIES_PER_USER
            || self.remote_keys.len() + additional - evictions > MAX_REMOTE_IDENTITIES
        {
            return Err(LiveKitE2eeError::IdentityLimit);
        }
        device_keys.retain(|(id, _)| !identities.contains(*id));
        device_keys.sort_unstable_by_key(|(_, state)| state.last_used);
        Ok(device_keys
            .into_iter()
            .take(evictions)
            .map(|(id, _)| id.clone())
            .collect())
    }

    pub(super) fn retain_remote_identities(
        &mut self,
        active: &HashMap<String, HashSet<String>>,
    ) -> Result<(), LiveKitE2eeError> {
        let expired = self
            .remote_keys
            .iter()
            .filter(|(id, state)| {
                !active
                    .get(&state.user_id)
                    .is_some_and(|ids| ids.contains(id.as_str()))
            })
            .map(|(id, _)| id.clone())
            .collect();
        self.retire_identities(expired)
    }

    fn retire_identities(
        &mut self,
        expired: Vec<ParticipantIdentity>,
    ) -> Result<(), LiveKitE2eeError> {
        for id in expired {
            let Some(state) = self.remote_keys.get(&id) else {
                continue;
            };
            self.rings
                .retire(&id, &state.native, state.slots.keys().copied())?;
            for (focus_key, sub_native) in &state.subscriber_natives {
                if let Some(sub_rings) = self.subscriber_rings.get(focus_key) {
                    sub_rings.retire(&id, sub_native, state.slots.keys().copied())?;
                }
            }
            self.remote_keys.remove(&id);
        }
        Ok(())
    }

    #[cfg(test)]
    fn key_for_test(&self, identity: &str, key_index: u8) -> Option<Vec<u8>> {
        let id = ParticipantIdentity::from(identity);
        self.remote_keys
            .get(&id)
            .map_or(&self.provider, |state| state.native.as_ref())
            .get_key(&id, i32::from(key_index))
    }
}

pub(super) fn matrix_rtc_key_provider_options() -> KeyProviderOptions {
    KeyProviderOptions {
        ratchet_window_size: MATRIX_RTC_RATCHET_WINDOW_SIZE,
        ratchet_salt: MATRIX_RTC_RATCHET_SALT.to_vec(),
        failure_tolerance: MATRIX_RTC_FAILURE_TOLERANCE,
        key_ring_size: MATRIX_RTC_KEY_RING_SIZE,
        key_derivation_algorithm: KeyDerivationAlgorithm::HKDF,
    }
}

fn parse_identity(identity: &str) -> Result<ParticipantIdentity, LiveKitE2eeError> {
    if identity.is_empty() || identity.len() > MAX_IDENTITY_BYTES {
        return Err(LiveKitE2eeError::MissingParticipantIdentity);
    }

    Ok(ParticipantIdentity::from(identity))
}

fn decode_key(key_base64: &str) -> Result<Zeroizing<Vec<u8>>, LiveKitE2eeError> {
    if key_base64.len() > MAX_ENCODED_KEY_BYTES {
        return Err(LiveKitE2eeError::InvalidKeyMaterial);
    }
    let mut key = Zeroizing::new(Vec::new());
    let decoded = if key_base64.contains('=') {
        URL_SAFE.decode_vec(key_base64, &mut key).or_else(|_| {
            key.zeroize();
            STANDARD.decode_vec(key_base64, &mut key)
        })
    } else {
        URL_SAFE_NO_PAD
            .decode_vec(key_base64, &mut key)
            .or_else(|_| {
                key.zeroize();
                STANDARD_NO_PAD.decode_vec(key_base64, &mut key)
            })
    };
    if decoded.is_err() || key.is_empty() {
        return Err(LiveKitE2eeError::InvalidKeyMaterial);
    }

    Ok(key)
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LiveKitE2eeError {
    #[error("participant identity must not be empty")]
    MissingParticipantIdentity,
    #[error("MatrixRTC key material is invalid")]
    InvalidKeyMaterial,
    #[error("MatrixRTC key timestamp is outside the allowed clock skew")]
    InvalidTimestamp,
    #[error("MatrixRTC identity is already assigned to another device")]
    IdentityConflict,
    #[error("MatrixRTC remote identity limit reached")]
    IdentityLimit,
    #[error("LiveKit rejected MatrixRTC key material")]
    KeyRejected,
}

#[cfg(test)]
mod tests {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use livekit::e2ee::key_provider::KeyDerivationAlgorithm;

    use super::{
        LiveKitE2eeError, MATRIX_RTC_RATCHET_SALT, MatrixRtcE2eeKeyProvider,
        matrix_rtc_key_provider_options,
    };

    #[test]
    fn compatibility_profile_matches_matrix_rtc_browser_clients() {
        let options = matrix_rtc_key_provider_options();

        assert_eq!(options.ratchet_window_size, 0);
        assert_eq!(options.ratchet_salt, MATRIX_RTC_RATCHET_SALT);
        assert_eq!(options.failure_tolerance, 10);
        assert_eq!(options.key_ring_size, 256);
        assert!(matches!(
            options.key_derivation_algorithm,
            KeyDerivationAlgorithm::HKDF
        ));
    }

    #[test]
    fn participant_keys_are_installed_and_stale_remote_events_are_ignored() {
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let first_key = URL_SAFE_NO_PAD.encode(b"first-key");
        let second_key = URL_SAFE_NO_PAD.encode(b"second-key");

        provider
            .set_local_key("local-device", 7, &first_key)
            .expect("local key accepted");
        assert_eq!(
            provider.key_for_test("local-device", 7),
            Some(b"first-key".to_vec())
        );

        let accepted = provider
            .set_remote_key(
                "@peer:example.org",
                &["remote-device".to_owned()],
                9,
                20,
                &second_key,
            )
            .expect("remote key accepted");
        assert!(accepted.installed);
        assert_eq!(accepted.current_identities.len(), 1);
        assert_eq!(provider.latest_remote_key_index("remote-device"), Some(9));

        let stale = provider
            .set_remote_key(
                "@peer:example.org",
                &["remote-device".to_owned()],
                9,
                19,
                &first_key,
            )
            .expect("stale event ignored");
        assert!(!stale.installed);
        assert!(stale.current_identities.is_empty());
        assert_eq!(
            provider.key_for_test("remote-device", 9),
            Some(b"second-key".to_vec())
        );
        assert_eq!(provider.latest_local_key_index(), Some(7));
        assert_eq!(provider.provider.get_latest_key_index(), 7);
    }

    #[test]
    fn wrapped_matrix_rtc_key_index_keeps_both_epochs_available() {
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let sender = ["remote-device".to_owned()];
        provider
            .set_remote_key(
                "@peer:example.org",
                &sender,
                u8::MAX,
                10,
                &URL_SAFE_NO_PAD.encode(b"last"),
            )
            .expect("last key slot accepted");
        provider
            .set_remote_key(
                "@peer:example.org",
                &sender,
                0,
                20,
                &URL_SAFE_NO_PAD.encode(b"first"),
            )
            .expect("wrapped key slot accepted");

        assert_eq!(provider.latest_remote_key_index(&sender[0]), Some(0));
        assert_eq!(
            provider.key_for_test(&sender[0], u8::MAX),
            Some(b"last".to_vec())
        );
        assert_eq!(
            provider.key_for_test(&sender[0], 0),
            Some(b"first".to_vec())
        );
    }

    #[test]
    fn older_remote_epoch_is_stored_without_rolling_back_the_active_index() {
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let key = URL_SAFE_NO_PAD.encode(b"remote-key");

        let latest = provider
            .set_remote_key(
                "@peer:example.org",
                &["remote-device".to_owned()],
                12,
                30,
                &key,
            )
            .expect("latest key accepted");
        assert_eq!(latest.current_identities.len(), 1);

        let older = provider
            .set_remote_key(
                "@peer:example.org",
                &["remote-device".to_owned()],
                11,
                20,
                &key,
            )
            .expect("older key material retained");
        assert!(older.installed);
        assert!(older.current_identities.is_empty());
        assert_eq!(provider.latest_remote_key_index("remote-device"), Some(12));
        assert_eq!(
            provider.key_for_test("remote-device", 11),
            Some(b"remote-key".to_vec())
        );
    }

    #[test]
    fn identical_remote_key_resend_refreshes_metadata_without_reinstalling_key_material() {
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let first_key = URL_SAFE_NO_PAD.encode(b"remote-key");
        let replacement_key = URL_SAFE_NO_PAD.encode(b"replacement-key");

        let first = provider
            .set_remote_key(
                "@peer:example.org",
                &["remote-device".to_owned()],
                4,
                10,
                &first_key,
            )
            .expect("first key accepted");
        assert!(first.installed);

        let resend = provider
            .set_remote_key(
                "@peer:example.org",
                &["remote-device".to_owned()],
                4,
                20,
                &first_key,
            )
            .expect("identical resend accepted");
        assert!(!resend.installed);
        assert!(resend.current_identities.is_empty());
        assert_eq!(provider.latest_remote_key_index("remote-device"), Some(4));
        assert_eq!(
            provider.key_for_test("remote-device", 4),
            Some(b"remote-key".to_vec())
        );

        let replacement = provider
            .set_remote_key(
                "@peer:example.org",
                &["remote-device".to_owned()],
                4,
                30,
                &replacement_key,
            )
            .expect("wrapped index replacement accepted");
        assert!(replacement.installed);
        assert_eq!(replacement.current_identities.len(), 1);
        assert_eq!(
            provider.key_for_test("remote-device", 4),
            Some(b"replacement-key".to_vec())
        );
    }

    #[test]
    fn rejects_future_timestamps_and_new_identities_at_capacity() {
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let key = URL_SAFE_NO_PAD.encode(b"remote-key");
        let sender = ["remote".to_string()];
        assert!(matches!(
            provider.set_remote_key("@peer:example.org", &sender, 0, u64::MAX, &key),
            Err(LiveKitE2eeError::InvalidTimestamp)
        ));
        assert!(provider.remote_keys.is_empty());
        for n in 0..super::MAX_REMOTE_IDENTITIES {
            let identity = livekit::id::ParticipantIdentity::from(n.to_string());
            provider.remote_keys.insert(
                identity.clone(),
                super::RemoteIdentity {
                    user_id: n.to_string(),
                    native: std::sync::Arc::new(livekit::e2ee::key_provider::KeyProvider::new(
                        matrix_rtc_key_provider_options(),
                    )),
                    subscriber_natives: Default::default(),
                    last_used: n as u64,
                    device: identity,
                    latest: super::RemoteKeyEpoch {
                        key_index: 0,
                        sent_ts: 1,
                    },
                    slots: Default::default(),
                },
            );
        }
        assert!(matches!(
            provider.set_remote_key("@peer:example.org", &sender, 0, 1, &key),
            Err(LiveKitE2eeError::IdentityLimit)
        ));
        assert_eq!(provider.remote_keys.len(), super::MAX_REMOTE_IDENTITIES);
    }

    #[test]
    fn bounds_aliases_per_device_and_preserves_local_keys() {
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let key = URL_SAFE_NO_PAD.encode(b"key");
        provider
            .set_local_key("local", 4, &key)
            .expect("install local key");
        assert!(matches!(
            provider.set_remote_key(
                "@peer:example.org",
                &["other".into(), "local".into()],
                4,
                1,
                &key
            ),
            Err(LiveKitE2eeError::IdentityConflict)
        ));
        for n in 1..super::MAX_ALIASES_PER_DEVICE {
            provider
                .set_remote_key(
                    "@peer:example.org",
                    &["peer".into(), format!("alias{n}")],
                    0,
                    n as u64,
                    &key,
                )
                .expect("install bounded remote key");
        }
        provider
            .set_remote_key(
                "@peer:example.org",
                &["peer".into(), "extra".into()],
                0,
                99,
                &key,
            )
            .expect("latest alias replaces the least recently used");
        assert_eq!(provider.latest_remote_key_index("alias1"), None);
        assert_eq!(provider.remote_keys.len(), super::MAX_ALIASES_PER_DEVICE);
        assert!(
            provider
                .set_remote_key("@peer:example.org", &["new-peer".into()], 0, 99, &key)
                .is_ok()
        );
    }

    #[test]
    fn device_churn_is_scoped_to_one_user_and_departures_release_native_rings() {
        use livekit::{e2ee::key_provider::RemoteKeyResolver, id::ParticipantIdentity};
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let key = URL_SAFE_NO_PAD.encode(b"first");
        let new_key = URL_SAFE_NO_PAD.encode(b"second");
        for n in 0..super::MAX_IDENTITIES_PER_USER {
            provider
                .set_remote_key("alice", &[format!("device{n}")], 1, 10, &key)
                .expect("device fits");
        }
        assert!(matches!(
            provider.set_remote_key("alice", &["another".into()], 1, 10, &key),
            Err(LiveKitE2eeError::IdentityLimit)
        ));
        provider
            .set_remote_key("bob", &["bob-device".into()], 1, 10, &key)
            .expect("other users have space");
        let sender =
            livekit::e2ee::key_provider::KeyProvider::new(matrix_rtc_key_provider_options());
        let id = ParticipantIdentity::from("device0");
        assert!(sender.set_key(&id, 1, b"first".to_vec()));
        let outbound = sender.data_packet_cryptor();
        let first_packet = outbound
            .encrypt(id.as_str(), 1, b"before departure")
            .expect("encrypt");
        let receiver = provider
            .rings
            .for_data(id.as_str())
            .expect("receiver ready");
        assert_eq!(
            receiver
                .decrypt(id.as_str(), &first_packet)
                .expect("decrypt"),
            b"before departure"
        );
        let held = provider
            .rings
            .for_track(&ParticipantIdentity::from("device0"));
        let released = std::sync::Arc::downgrade(
            &provider
                .rings
                .for_track(&ParticipantIdentity::from("device1")),
        );
        let keep = std::collections::HashMap::from([(
            "bob".into(),
            std::collections::HashSet::from(["bob-device".into()]),
        )]);
        provider
            .retain_remote_identities(&keep)
            .expect("retire Alice");
        assert!(released.upgrade().is_none(), "unused native ring was freed");
        assert!(provider.rings.for_data("device0").is_none());
        assert_ne!(
            held.get_key(&ParticipantIdentity::from("device0"), 1),
            Some(b"first".to_vec())
        );
        assert_eq!(
            provider.key_for_test("bob-device", 1),
            Some(b"first".to_vec())
        );
        provider
            .set_remote_key("alice", &["device0".into()], 2, 20, &new_key)
            .expect("rejoin retained track");
        assert_eq!(
            held.get_key(&ParticipantIdentity::from("device0"), 2),
            Some(b"second".to_vec())
        );
        assert!(sender.set_key(&id, 2, b"second".to_vec()));
        let second_packet = outbound
            .encrypt(id.as_str(), 2, b"after rejoin")
            .expect("encrypt");
        let current = provider
            .rings
            .for_data(id.as_str())
            .expect("admitted after rejoin");
        assert!(current.decrypt(id.as_str(), &first_packet).is_err());
        assert_eq!(
            current
                .decrypt(id.as_str(), &second_packet)
                .expect("decrypt with rotated key"),
            b"after rejoin"
        );
        provider
            .set_remote_key("alice", &["another".into()], 1, 20, &new_key)
            .expect("new device after retirement");
    }

    #[test]
    fn tracks_lingering_at_the_sfu_are_charged_to_their_matrix_user() {
        use livekit::{e2ee::key_provider::RemoteKeyResolver, id::ParticipantIdentity};
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let key = URL_SAFE_NO_PAD.encode(b"peer");
        let mut tracks = Vec::new();
        for n in 0..super::MAX_IDENTITIES_PER_USER {
            let name = format!("device{n}");
            tracks.push(
                provider
                    .rings
                    .for_track(&ParticipantIdentity::from(name.clone())),
            );
            provider
                .set_remote_key("alice", &[name], 1, 10, &key)
                .expect("device fits");
            provider
                .retain_remote_identities(&Default::default())
                .expect("Matrix membership ended");
        }
        assert!(matches!(
            provider.set_remote_key("alice", &["next".into()], 1, 20, &key),
            Err(LiveKitE2eeError::IdentityLimit)
        ));
        provider
            .set_remote_key("bob", &["other".into()], 1, 20, &key)
            .expect("unrelated user has capacity");
        drop(tracks);
        provider
            .set_remote_key("alice", &["next".into()], 1, 20, &key)
            .expect("ended SFU tracks free capacity");
    }

    #[test]
    fn failed_native_capacity_check_does_not_evict_existing_device_aliases() {
        use livekit::{e2ee::key_provider::RemoteKeyResolver, id::ParticipantIdentity};
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let key = URL_SAFE_NO_PAD.encode(b"peer");
        let mut lingering = Vec::new();
        // Occupy 24 retired native rings owned by alice via lingering SFU tracks.
        for n in 0..(super::MAX_IDENTITIES_PER_USER - super::MAX_ALIASES_PER_DEVICE) {
            let name = format!("retired-{n}");
            lingering.push(
                provider
                    .rings
                    .for_track(&ParticipantIdentity::from(name.clone())),
            );
            provider
                .set_remote_key("alice", &[name], 1, 10, &key)
                .expect("retired device fits");
            provider
                .retain_remote_identities(&Default::default())
                .expect("retire lingering track");
        }
        // Install MAX_ALIASES_PER_DEVICE aliases on one active device, keeping a track
        // reference on every active alias so retiring any of them cannot free its native ring.
        let mut active_tracks = vec![provider.rings.for_track(&ParticipantIdentity::from("dev0"))];
        for n in 0..(super::MAX_ALIASES_PER_DEVICE - 1) {
            let alias = format!("dev0-alias-{n}");
            active_tracks.push(
                provider
                    .rings
                    .for_track(&ParticipantIdentity::from(alias.clone())),
            );
            provider
                .set_remote_key("alice", &["dev0".into(), alias], 1, 20 + n as u64, &key)
                .expect("active alias fits");
        }
        // Touch dev0-alias-1 so dev0 (oldest) or dev0-alias-0 is strictly least-recently-used.
        let before: std::collections::HashSet<String> = provider
            .remote_keys
            .keys()
            .map(|id| id.as_str().to_owned())
            .collect();
        assert!(matches!(
            provider.set_remote_key(
                "alice",
                &["dev0".into(), "dev0-alias-overflow".into()],
                1,
                100,
                &key,
            ),
            Err(LiveKitE2eeError::IdentityLimit)
        ));
        let after: std::collections::HashSet<String> = provider
            .remote_keys
            .keys()
            .map(|id| id.as_str().to_owned())
            .collect();
        assert_eq!(
            before, after,
            "failed native capacity check must not evict existing active identities"
        );
        drop(active_tracks);
        drop(lingering);
    }

    #[test]
    fn accepts_standard_and_urlsafe_base64_keys_with_or_without_padding() {
        use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE};

        // Raw 16-byte MatrixRTC key exercising both + / - and / / _ characters plus == padding.
        let raw_key: [u8; 16] = [
            0xfb, 0xff, 0xfe, 0x03, 0xe0, 0xf8, 0x3f, 0x7f, 0x80, 0xc1, 0xd2, 0xe3, 0xf4, 0xa5,
            0xb6, 0xc7,
        ];
        let standard_padded = STANDARD.encode(raw_key);
        let standard_unpadded = STANDARD_NO_PAD.encode(raw_key);
        let url_safe_padded = URL_SAFE.encode(raw_key);
        let url_safe_unpadded = URL_SAFE_NO_PAD.encode(raw_key);

        assert!(standard_padded.contains('+'));
        assert!(standard_padded.contains('/'));
        assert!(standard_padded.ends_with("=="));
        assert!(url_safe_unpadded.contains('-'));
        assert!(url_safe_unpadded.contains('_'));

        let mut provider = MatrixRtcE2eeKeyProvider::new();
        for (index, encoded) in [
            standard_padded,
            standard_unpadded,
            url_safe_padded,
            url_safe_unpadded,
        ]
        .into_iter()
        .enumerate()
        {
            let key_index = u8::try_from(index).expect("fits in u8");
            provider
                .set_remote_key(
                    "@henk:matrix.org",
                    &["@henk:matrix.org:DEV1".into()],
                    key_index,
                    100 + index as u64,
                    &encoded,
                )
                .expect("valid MatrixRTC base64 encoding should be accepted");
            assert_eq!(
                provider.key_for_test("@henk:matrix.org:DEV1", key_index),
                Some(raw_key.to_vec()),
            );
        }
    }

    #[test]
    fn malformed_or_empty_keys_fail_closed() {
        let mut provider = MatrixRtcE2eeKeyProvider::new();

        assert_eq!(
            provider.set_local_key("device", 0, "not base64!"),
            Err(LiveKitE2eeError::InvalidKeyMaterial)
        );
        assert_eq!(
            provider.set_local_key("device", 0, ""),
            Err(LiveKitE2eeError::InvalidKeyMaterial)
        );
        // Mixed standard and URL-safe alphabets must fail closed.
        assert_eq!(
            provider.set_local_key("device", 0, "+/-_"),
            Err(LiveKitE2eeError::InvalidKeyMaterial)
        );
        // Malformed and truncated partial padding must fail closed.
        assert_eq!(
            provider.set_local_key("device", 0, "AAAA="),
            Err(LiveKitE2eeError::InvalidKeyMaterial)
        );
        assert_eq!(
            provider.set_local_key("device", 0, "AA="),
            Err(LiveKitE2eeError::InvalidKeyMaterial)
        );
        let truncated_pad = format!("{}=", URL_SAFE_NO_PAD.encode([1u8; 16]));
        assert_eq!(
            provider.set_local_key("device", 0, &truncated_pad),
            Err(LiveKitE2eeError::InvalidKeyMaterial)
        );
        // Oversized key material must fail closed.
        assert_eq!(
            provider.set_local_key("device", 0, &"A".repeat(super::MAX_ENCODED_KEY_BYTES + 1)),
            Err(LiveKitE2eeError::InvalidKeyMaterial)
        );
    }

    #[test]
    fn subscriber_sfu_rings_isolate_sif_trailer_hydrate_existing_keys_and_retire_on_departure() {
        use livekit::{e2ee::key_provider::RemoteKeyResolver, id::ParticipantIdentity};

        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let pre_existing_key = URL_SAFE_NO_PAD.encode(b"pre-existing-key");
        let rotated_key = URL_SAFE_NO_PAD.encode(b"rotated-peer-key");
        let henk_id = ParticipantIdentity::from("@henk:matrix.example:DEV1");

        // Olm key arrives BEFORE the subscriber SFU room is attached.
        provider
            .set_remote_key(
                "@henk:matrix.example",
                &[henk_id.as_str().to_owned()],
                3,
                100,
                &pre_existing_key,
            )
            .expect("install pre-existing remote key");

        // Primary SFU receives its own sif_trailer.
        provider.rings.set_sif_trailer(b"primary-trailer");

        // Attach a secondary subscriber SFU; it must receive pre-existing keys and
        // keep an isolated sif_trailer from the primary SFU.
        let sub_options = provider
            .subscriber_encryption_options("https://livekit-jwt.call.matrix.example\0!room")
            .expect("create subscriber options");
        let sub_rings = provider
            .subscriber_rings
            .get("https://livekit-jwt.call.matrix.example\0!room")
            .expect("subscriber rings tracked")
            .clone();
        sub_options
            .key_provider
            .set_sif_trailer(b"remote-sfu-trailer".to_vec());

        // Pre-existing key is immediately hydrated on the subscriber ring.
        let sub_ring = sub_rings.for_track(&henk_id);
        assert_eq!(
            sub_ring.get_key(&henk_id, 3),
            Some(b"pre-existing-key".to_vec())
        );

        // Subsequent key updates fan out to BOTH primary and subscriber rings.
        provider
            .set_remote_key(
                "@henk:matrix.example",
                &[henk_id.as_str().to_owned()],
                4,
                200,
                &rotated_key,
            )
            .expect("fan out rotated remote key");
        assert_eq!(
            provider.key_for_test(henk_id.as_str(), 4),
            Some(b"rotated-peer-key".to_vec())
        );
        assert_eq!(
            sub_ring.get_key(&henk_id, 4),
            Some(b"rotated-peer-key".to_vec())
        );

        // Departure retires keys on BOTH primary and subscriber rings.
        provider
            .retain_remote_identities(&Default::default())
            .expect("retire departed peer across all SFUs");
        assert_ne!(
            sub_ring.get_key(&henk_id, 3),
            Some(b"pre-existing-key".to_vec())
        );
        assert_ne!(
            sub_ring.get_key(&henk_id, 4),
            Some(b"rotated-peer-key".to_vec())
        );
        assert!(sub_rings.for_data(henk_id.as_str()).is_none());

        provider.remove_subscriber_rings("https://livekit-jwt.call.matrix.example\0!room");
        assert!(provider.subscriber_rings.is_empty());
    }

    #[test]
    fn set_local_key_retires_prior_slots_without_rolling_back_latest_key_index() {
        let mut provider = MatrixRtcE2eeKeyProvider::new();
        let k0_raw = [0x11u8; 32];
        let k1_raw = [0x22u8; 32];
        let k0 = URL_SAFE_NO_PAD.encode(k0_raw);
        let k1 = URL_SAFE_NO_PAD.encode(k1_raw);

        provider
            .set_local_key("local", 0, &k0)
            .expect("install initial local key");
        assert_eq!(provider.key_for_test("local", 0), Some(k0_raw.to_vec()));
        assert_eq!(provider.latest_local_key_index(), Some(0));
        assert_eq!(provider.provider.get_latest_key_index(), 0);

        provider
            .set_local_key("local", 1, &k1)
            .expect("rotate local key");
        assert_ne!(
            provider.key_for_test("local", 0),
            Some(k0_raw.to_vec()),
            "retired local slot 0 must be overwritten with fresh random bytes"
        );
        assert_eq!(provider.key_for_test("local", 1), Some(k1_raw.to_vec()));
        assert_eq!(provider.latest_local_key_index(), Some(1));
        assert_eq!(provider.provider.get_latest_key_index(), 1);

        // Invalid key material must fail closed and MUST NOT wipe active slot 1.
        assert_eq!(
            provider.set_local_key("local", 2, "invalid base64!"),
            Err(LiveKitE2eeError::InvalidKeyMaterial)
        );
        assert_eq!(provider.key_for_test("local", 1), Some(k1_raw.to_vec()));
        assert_eq!(provider.latest_local_key_index(), Some(1));
        assert_eq!(provider.provider.get_latest_key_index(), 1);
    }
}
