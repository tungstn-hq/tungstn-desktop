//! Each authenticated remote identity has its own native key provider. The SDK
//! can subscribe to a track before its Olm key arrives, so tracks and the
//! Matrix key table share the same ring while either still owns it.
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
};

use livekit::{
    e2ee::key_provider::{KeyProvider, RemoteKeyResolver},
    id::ParticipantIdentity,
    webrtc::native::frame_cryptor::DataPacketCryptor,
};
use parking_lot::Mutex;
use zeroize::Zeroizing;

use super::livekit_e2ee::{
    LiveKitE2eeError, MAX_IDENTITIES_PER_USER, MAX_REMOTE_IDENTITIES,
    matrix_rtc_key_provider_options,
};

#[derive(Default)]
pub(super) struct RemoteKeyRings(Mutex<Rings>);

#[derive(Default)]
struct Rings {
    by_identity: HashMap<ParticipantIdentity, Ring>,
    sif_trailer: Vec<u8>,
}

struct Ring {
    provider: Weak<KeyProvider>,
    data: Option<DataPacketCryptor>,
    owner: Option<String>,
}

impl RemoteKeyRings {
    /// A subscribed SFU track may keep its invalidated ring allocated after
    /// Matrix membership ends. Charge such rings to their original user until
    /// the final track drops, as well as capping the active membership table.
    pub(super) fn check_native_capacity(
        &self,
        user: &str,
        identities: &HashSet<ParticipantIdentity>,
        evictable: &HashSet<ParticipantIdentity>,
    ) -> Result<(), LiveKitE2eeError> {
        let mut rings = self.0.lock();
        rings
            .by_identity
            .retain(|_, ring| ring.provider.strong_count() > 0);
        let mut additional = 0;
        for id in identities {
            match rings
                .by_identity
                .get(id)
                .and_then(|ring| ring.owner.as_deref())
            {
                None => additional += 1,
                Some(owner) if owner == user => {}
                Some(_) => return Err(LiveKitE2eeError::IdentityConflict),
            }
        }
        let allocated = rings.by_identity.iter().filter_map(|(id, ring)| {
            if evictable.contains(id) && ring.provider.strong_count() <= 1 {
                return None;
            }
            ring.owner.as_deref()
        });
        if allocated.clone().count() + additional > MAX_REMOTE_IDENTITIES
            || allocated.filter(|owner| *owner == user).count() + additional
                > MAX_IDENTITIES_PER_USER
        {
            return Err(LiveKitE2eeError::IdentityLimit);
        }
        Ok(())
    }

    pub(super) fn admit(&self, user: &str, identity: &ParticipantIdentity, provider: &KeyProvider) {
        if let Some(ring) = self.0.lock().by_identity.get_mut(identity) {
            ring.owner.get_or_insert_with(|| user.to_owned());
            ring.data
                .get_or_insert_with(|| provider.data_packet_cryptor());
        }
    }

    pub(super) fn retire(
        &self,
        identity: &ParticipantIdentity,
        provider: &Arc<KeyProvider>,
        slots: impl Iterator<Item = u8>,
    ) -> Result<(), LiveKitE2eeError> {
        let mut rings = self.0.lock();
        if Arc::strong_count(provider) == 1 {
            rings.by_identity.remove(identity);
            return Ok(());
        }
        // An SFU track can outlive Matrix membership. Invalidate each key
        // still referenced by that track, leaving its ring ready for a rejoin.
        let mut replacement = Zeroizing::new([0u8; 32]);
        aws_lc_rs::rand::fill(replacement.as_mut()).map_err(|_| LiveKitE2eeError::KeyRejected)?;
        for slot in slots {
            if !provider.set_key(identity, i32::from(slot), replacement.to_vec()) {
                return Err(LiveKitE2eeError::KeyRejected);
            }
        }
        if let Some(ring) = rings.by_identity.get_mut(identity) {
            ring.data = None;
        }
        Ok(())
    }
}

impl RemoteKeyResolver for RemoteKeyRings {
    fn for_track(&self, identity: &ParticipantIdentity) -> Arc<KeyProvider> {
        let mut rings = self.0.lock();
        if let Some(provider) = rings
            .by_identity
            .get(identity)
            .and_then(|ring| ring.provider.upgrade())
        {
            return provider;
        }
        rings
            .by_identity
            .retain(|_, ring| ring.provider.strong_count() > 0);
        let provider = Arc::new(KeyProvider::new(matrix_rtc_key_provider_options()));
        provider.set_sif_trailer(rings.sif_trailer.clone());
        rings.by_identity.insert(
            identity.clone(),
            Ring {
                provider: Arc::downgrade(&provider),
                data: None,
                owner: None,
            },
        );
        provider
    }

    fn for_data(&self, identity: &str) -> Option<DataPacketCryptor> {
        let rings = self.0.lock();
        let ring = rings
            .by_identity
            .get(&ParticipantIdentity::from(identity))?;
        ring.data.clone()
    }

    fn set_sif_trailer(&self, trailer: &[u8]) {
        let mut rings = self.0.lock();
        for ring in rings.by_identity.values() {
            if let Some(provider) = ring.provider.upgrade() {
                provider.set_sif_trailer(trailer.to_vec());
            }
        }
        rings.sif_trailer = trailer.to_vec();
    }
}
