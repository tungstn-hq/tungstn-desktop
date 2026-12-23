// Copyright 2025 LiveKit, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

use libwebrtc::native::frame_cryptor as fc;
use std::sync::{
    atomic::{AtomicI32, Ordering},
    Arc,
};

use crate::id::ParticipantIdentity;

pub use libwebrtc::native::frame_cryptor::KeyDerivationAlgorithm;

pub const DEFAULT_RATCHET_SALT: &str = "LKFrameEncryptionKey";
pub const DEFAULT_RATCHET_WINDOW_SIZE: i32 = 16;
pub const DEFAULT_FAILURE_TOLERANCE: i32 = -1; // no tolerance by default
pub const DEFAULT_KEY_RING_SIZE: i32 = 16;
pub const MAX_KEY_RING_SIZE: i32 = fc::MAX_KEY_RING_SIZE;
pub const DEFAULT_KEY_DERIVATION_ALGORITHM: KeyDerivationAlgorithm = KeyDerivationAlgorithm::PBKDF2;

#[derive(Clone)]
pub struct KeyProviderOptions {
    pub ratchet_window_size: i32,
    pub ratchet_salt: Vec<u8>,
    pub failure_tolerance: i32,
    pub key_ring_size: i32,
    pub key_derivation_algorithm: KeyDerivationAlgorithm,
}

impl Default for KeyProviderOptions {
    fn default() -> Self {
        Self {
            ratchet_window_size: DEFAULT_RATCHET_WINDOW_SIZE,
            ratchet_salt: DEFAULT_RATCHET_SALT.to_owned().into_bytes(),
            failure_tolerance: DEFAULT_FAILURE_TOLERANCE,
            key_ring_size: DEFAULT_KEY_RING_SIZE,
            key_derivation_algorithm: DEFAULT_KEY_DERIVATION_ALGORITHM,
        }
    }
}

/// Selects independently owned receive key rings for authenticated remote participants.
pub trait RemoteKeyResolver: Send + Sync {
    fn for_track(&self, identity: &ParticipantIdentity) -> Arc<KeyProvider>;
    fn for_data(&self, identity: &str) -> Option<fc::DataPacketCryptor>;
    fn set_sif_trailer(&self, trailer: &[u8]);
}

#[derive(Clone)]
pub struct KeyProvider {
    pub(crate) handle: fc::KeyProvider,
    pub(crate) remote: Option<Arc<dyn RemoteKeyResolver>>,
    latest_key_index: Arc<AtomicI32>,
}

impl KeyProvider {
    /// By default, the key provider is not shared
    pub fn new(options: KeyProviderOptions) -> Self {
        Self {
            handle: fc::KeyProvider::new(fc::KeyProviderOptions {
                shared_key: false,
                ratchet_window_size: options.ratchet_window_size,
                ratchet_salt: options.ratchet_salt,
                failure_tolerance: options.failure_tolerance,
                key_ring_size: options.key_ring_size,
                key_derivation_algorithm: options.key_derivation_algorithm,
            }),
            remote: None,
            latest_key_index: Arc::new(AtomicI32::new(0)),
        }
    }

    pub fn with_shared_key(options: KeyProviderOptions, shared_key: Vec<u8>) -> Self {
        let handle = fc::KeyProvider::new(fc::KeyProviderOptions {
            shared_key: true,
            ratchet_window_size: options.ratchet_window_size,
            ratchet_salt: options.ratchet_salt,
            failure_tolerance: options.failure_tolerance,
            key_ring_size: options.key_ring_size,
            key_derivation_algorithm: options.key_derivation_algorithm,
        });
        handle.set_shared_key(0, shared_key);
        Self { handle, remote: None, latest_key_index: Arc::new(AtomicI32::new(0)) }
    }

    pub fn with_remote_key_resolver(mut self, resolver: Arc<dyn RemoteKeyResolver>) -> Self {
        self.remote = Some(resolver);
        self
    }

    pub fn data_packet_cryptor(&self) -> fc::DataPacketCryptor {
        fc::DataPacketCryptor::new(fc::EncryptionAlgorithm::AesGcm, self.handle.clone())
    }

    pub fn key_ring_size(&self) -> i32 {
        self.handle.key_ring_size()
    }

    pub fn set_shared_key(&self, shared_key: Vec<u8>, key_index: i32) -> bool {
        if self.handle.set_shared_key(key_index, shared_key) {
            self.latest_key_index.store(key_index, Ordering::Release);
            true
        } else {
            false
        }
    }

    pub fn ratchet_shared_key(&self, key_index: i32) -> Option<Vec<u8>> {
        self.handle.ratchet_shared_key(key_index)
    }

    pub fn get_shared_key(&self, key_index: i32) -> Option<Vec<u8>> {
        self.handle.get_shared_key(key_index)
    }

    pub fn set_key(&self, identity: &ParticipantIdentity, key_index: i32, key: Vec<u8>) -> bool {
        if self.handle.set_key(identity.to_string(), key_index, key) {
            self.latest_key_index.store(key_index, Ordering::Release);
            true
        } else {
            false
        }
    }

    /// Overwrites a participant key slot without mutating `latest_key_index`.
    ///
    /// Used when retiring prior local sender slots after a key rotation so newly
    /// created sender `FrameCryptor`s continue initializing to the active epoch.
    pub fn overwrite_key_slot(
        &self,
        identity: &ParticipantIdentity,
        key_index: i32,
        key: Vec<u8>,
    ) -> bool {
        self.handle.set_key(identity.to_string(), key_index, key)
    }

    pub fn ratchet_key(&self, identity: &ParticipantIdentity, key_index: i32) -> Option<Vec<u8>> {
        self.handle.ratchet_key(identity.to_string(), key_index)
    }

    pub fn get_key(&self, identity: &ParticipantIdentity, key_index: i32) -> Option<Vec<u8>> {
        self.handle.get_key(identity.to_string(), key_index)
    }

    pub fn set_sif_trailer(&self, trailer: Vec<u8>) {
        if let Some(remote) = &self.remote {
            remote.set_sif_trailer(&trailer);
        }
        self.handle.set_sif_trailer(trailer);
    }

    pub fn get_latest_key_index(&self) -> i32 {
        self.latest_key_index.load(Ordering::Acquire)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_key_provider_options_defaults() {
        let options = KeyProviderOptions::default();
        assert_eq!(options.key_ring_size, DEFAULT_KEY_RING_SIZE);
        assert_eq!(options.ratchet_window_size, DEFAULT_RATCHET_WINDOW_SIZE);
        assert_eq!(MAX_KEY_RING_SIZE, 256);
    }

    #[test]
    fn full_key_ring_keeps_first_and_last_participant_keys_distinct() {
        let provider = KeyProvider::new(KeyProviderOptions {
            key_ring_size: 256,
            ..KeyProviderOptions::default()
        });
        let identity = ParticipantIdentity::from("sender");
        assert_eq!(provider.key_ring_size(), 256);
        assert!(provider.set_key(&identity, 0, vec![1; 32]));
        assert!(provider.set_key(&identity, 255, vec![2; 32]));
        assert_eq!(provider.get_key(&identity, 0), Some(vec![1; 32]));
        assert_eq!(provider.get_key(&identity, 255), Some(vec![2; 32]));
        assert!(!provider.set_key(&identity, 256, vec![3; 32]));
        assert_eq!(provider.get_latest_key_index(), 255);
    }

    #[test]
    fn overwrite_key_slot_replaces_slot_bytes_without_changing_latest_key_index() {
        let provider = KeyProvider::new(KeyProviderOptions {
            key_ring_size: 256,
            ..KeyProviderOptions::default()
        });
        let identity = ParticipantIdentity::from("sender");
        assert!(provider.set_key(&identity, 0, vec![0xAA; 32]));
        assert!(provider.set_key(&identity, 3, vec![0xBB; 32]));
        assert_eq!(provider.get_latest_key_index(), 3);

        assert!(provider.overwrite_key_slot(&identity, 0, vec![0xCC; 32]));
        assert_eq!(provider.get_key(&identity, 0), Some(vec![0xCC; 32]));
        assert_eq!(provider.get_key(&identity, 3), Some(vec![0xBB; 32]));
        assert_eq!(provider.get_latest_key_index(), 3);

        assert!(!provider.overwrite_key_slot(&identity, 256, vec![0xDD; 32]));
        assert_eq!(provider.get_latest_key_index(), 3);
    }
}
