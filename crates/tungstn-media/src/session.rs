//! Portable native-media session identity and lifecycle state.

use std::{fmt, num::NonZeroU64};

use thiserror::Error;

use crate::{
    AudioDeviceInventory, AudioSessionConfig, MediaParticipantSnapshot, ScreenShareRuntimeSnapshot,
};

/// Stable identity for one room-media session.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct MediaSessionId(Box<str>);

impl MediaSessionId {
    pub fn new(value: impl Into<Box<str>>) -> Result<Self, SessionContractError> {
        let value = value.into();
        if value.is_empty() {
            return Err(SessionContractError::EmptySessionId);
        }

        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for MediaSessionId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_tuple("MediaSessionId")
            .field(&self.0)
            .finish()
    }
}

/// Monotonically increasing generation used to reject stale session commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SessionGeneration(NonZeroU64);

impl SessionGeneration {
    pub const INITIAL: Self = Self(NonZeroU64::MIN);

    pub fn new(value: u64) -> Result<Self, SessionContractError> {
        NonZeroU64::new(value)
            .map(Self)
            .ok_or(SessionContractError::ZeroSessionGeneration)
    }

    pub const fn get(self) -> u64 {
        self.0.get()
    }

    pub fn next(self) -> Option<Self> {
        self.get()
            .checked_add(1)
            .and_then(NonZeroU64::new)
            .map(Self)
    }
}

/// Public lifecycle of the native room-media owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaSessionLifecycle {
    Connecting,
    Joined,
    Reconnecting,
    Closing,
    Closed,
    Failed,
}

/// Latest-value state published by the native room-media actor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaSessionSnapshot {
    session_id: MediaSessionId,
    generation: SessionGeneration,
    revision: u64,
    lifecycle: MediaSessionLifecycle,
    audio: AudioSessionConfig,
    audio_devices: AudioDeviceInventory,
    participants: Vec<MediaParticipantSnapshot>,
    screen_share: Option<ScreenShareRuntimeSnapshot>,
    can_publish_data: bool,
}

impl MediaSessionSnapshot {
    pub fn new(
        session_id: MediaSessionId,
        generation: SessionGeneration,
        revision: u64,
        lifecycle: MediaSessionLifecycle,
    ) -> Self {
        Self {
            session_id,
            generation,
            revision,
            lifecycle,
            audio: AudioSessionConfig::default(),
            audio_devices: AudioDeviceInventory::default(),
            participants: Vec::new(),
            screen_share: None,
            can_publish_data: true,
        }
    }

    pub fn session_id(&self) -> &MediaSessionId {
        &self.session_id
    }

    pub const fn generation(&self) -> SessionGeneration {
        self.generation
    }

    pub const fn revision(&self) -> u64 {
        self.revision
    }

    pub const fn lifecycle(&self) -> MediaSessionLifecycle {
        self.lifecycle
    }

    pub fn audio(&self) -> &AudioSessionConfig {
        &self.audio
    }

    pub fn with_audio(mut self, audio: AudioSessionConfig) -> Self {
        self.audio = audio;
        self
    }

    pub fn audio_devices(&self) -> &AudioDeviceInventory {
        &self.audio_devices
    }

    pub fn with_audio_devices(mut self, audio_devices: AudioDeviceInventory) -> Self {
        self.audio_devices = audio_devices;
        self
    }

    pub fn participants(&self) -> &[MediaParticipantSnapshot] {
        &self.participants
    }

    pub fn with_participants(mut self, participants: Vec<MediaParticipantSnapshot>) -> Self {
        self.participants = participants;
        self
    }

    pub fn screen_share(&self) -> Option<&ScreenShareRuntimeSnapshot> {
        self.screen_share.as_ref()
    }

    pub fn with_screen_share(mut self, screen_share: Option<ScreenShareRuntimeSnapshot>) -> Self {
        self.screen_share = screen_share;
        self
    }

    pub const fn can_publish_data(&self) -> bool {
        self.can_publish_data
    }

    pub const fn with_can_publish_data(mut self, can_publish_data: bool) -> Self {
        self.can_publish_data = can_publish_data;
        self
    }
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum SessionContractError {
    #[error("media session ID must not be empty")]
    EmptySessionId,
    #[error("media session generation must be non-zero")]
    ZeroSessionGeneration,
}

#[cfg(test)]
mod tests {
    use super::{
        MediaSessionId, MediaSessionLifecycle, MediaSessionSnapshot, SessionContractError,
        SessionGeneration,
    };

    #[test]
    fn session_identifiers_reject_ambiguous_empty_values() {
        assert_eq!(
            MediaSessionId::new(""),
            Err(SessionContractError::EmptySessionId)
        );
        assert_eq!(
            SessionGeneration::new(0),
            Err(SessionContractError::ZeroSessionGeneration)
        );
    }

    #[test]
    fn snapshot_preserves_generation_and_revision() {
        let session_id = MediaSessionId::new("session-1").expect("non-empty ID");
        let generation = SessionGeneration::INITIAL
            .next()
            .expect("generation has room to advance");
        let snapshot = MediaSessionSnapshot::new(
            session_id.clone(),
            generation,
            4,
            MediaSessionLifecycle::Reconnecting,
        );

        assert_eq!(snapshot.session_id(), &session_id);
        assert_eq!(snapshot.generation(), generation);
        assert_eq!(snapshot.revision(), 4);
        assert_eq!(snapshot.lifecycle(), MediaSessionLifecycle::Reconnecting);
        assert!(snapshot.can_publish_data());
        assert!(!snapshot.with_can_publish_data(false).can_publish_data());
    }

    #[test]
    fn generation_advance_fails_instead_of_reusing_the_maximum_value() {
        let maximum = SessionGeneration::new(u64::MAX).expect("maximum is non-zero");

        assert_eq!(maximum.next(), None);
    }
}
