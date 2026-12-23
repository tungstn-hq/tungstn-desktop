//! SDK-free participant and publication state for native media sessions.

use std::fmt;

use thiserror::Error;

macro_rules! media_id {
    ($name:ident, $error:ident) => {
        #[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub struct $name(Box<str>);

        impl $name {
            pub fn new(value: impl Into<Box<str>>) -> Result<Self, RoomContractError> {
                let value = value.into();
                if value.is_empty() {
                    return Err(RoomContractError::$error);
                }

                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter
                    .debug_tuple(stringify!($name))
                    .field(&self.0)
                    .finish()
            }
        }
    };
}

media_id!(MediaParticipantId, EmptyParticipantId);
media_id!(MediaPublicationId, EmptyPublicationId);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaParticipantState {
    Joining,
    Joined,
    Active,
    Disconnected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaConnectionQuality {
    Excellent,
    Good,
    Poor,
    Lost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaPublicationKind {
    Audio,
    Video,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaPublicationSource {
    Unknown,
    Camera,
    Microphone,
    ScreenShare,
    ScreenShareAudio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaSubscriptionState {
    Local,
    Desired,
    Subscribed,
    Unsubscribed,
}

/// Latest metadata for one local or remote LiveKit publication.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaPublicationSnapshot {
    id: MediaPublicationId,
    name: Box<str>,
    kind: MediaPublicationKind,
    source: MediaPublicationSource,
    mime_type: Box<str>,
    muted: bool,
    encrypted: bool,
    subscription: MediaSubscriptionState,
}

impl MediaPublicationSnapshot {
    #[allow(
        clippy::too_many_arguments,
        reason = "constructor mirrors the immutable publication snapshot fields"
    )]
    pub fn new(
        id: MediaPublicationId,
        name: impl Into<Box<str>>,
        kind: MediaPublicationKind,
        source: MediaPublicationSource,
        mime_type: impl Into<Box<str>>,
        muted: bool,
        encrypted: bool,
        subscription: MediaSubscriptionState,
    ) -> Self {
        Self {
            id,
            name: name.into(),
            kind,
            source,
            mime_type: mime_type.into(),
            muted,
            encrypted,
            subscription,
        }
    }

    pub fn id(&self) -> &MediaPublicationId {
        &self.id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub const fn kind(&self) -> MediaPublicationKind {
        self.kind
    }

    pub const fn source(&self) -> MediaPublicationSource {
        self.source
    }

    pub fn mime_type(&self) -> &str {
        &self.mime_type
    }

    pub const fn muted(&self) -> bool {
        self.muted
    }

    pub const fn encrypted(&self) -> bool {
        self.encrypted
    }

    pub const fn subscription(&self) -> MediaSubscriptionState {
        self.subscription
    }
}

/// Latest participant state, including a stable ordered publication set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaParticipantSnapshot {
    id: MediaParticipantId,
    identity: Box<str>,
    name: Box<str>,
    local: bool,
    state: MediaParticipantState,
    connection_quality: MediaConnectionQuality,
    speaking: bool,
    encrypted: bool,
    publications: Vec<MediaPublicationSnapshot>,
}

impl MediaParticipantSnapshot {
    #[allow(
        clippy::too_many_arguments,
        reason = "constructor mirrors the immutable participant snapshot fields"
    )]
    pub fn new(
        id: MediaParticipantId,
        identity: impl Into<Box<str>>,
        name: impl Into<Box<str>>,
        local: bool,
        state: MediaParticipantState,
        connection_quality: MediaConnectionQuality,
        speaking: bool,
        encrypted: bool,
        mut publications: Vec<MediaPublicationSnapshot>,
    ) -> Self {
        publications.sort_by(|left, right| left.id().cmp(right.id()));
        Self {
            id,
            identity: identity.into(),
            name: name.into(),
            local,
            state,
            connection_quality,
            speaking,
            encrypted,
            publications,
        }
    }

    pub fn id(&self) -> &MediaParticipantId {
        &self.id
    }

    pub fn identity(&self) -> &str {
        &self.identity
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub const fn local(&self) -> bool {
        self.local
    }

    pub const fn state(&self) -> MediaParticipantState {
        self.state
    }

    pub const fn connection_quality(&self) -> MediaConnectionQuality {
        self.connection_quality
    }

    pub const fn speaking(&self) -> bool {
        self.speaking
    }

    pub const fn encrypted(&self) -> bool {
        self.encrypted
    }

    pub fn publications(&self) -> &[MediaPublicationSnapshot] {
        &self.publications
    }
}

pub fn ordered_participants(
    mut participants: Vec<MediaParticipantSnapshot>,
) -> Vec<MediaParticipantSnapshot> {
    participants.sort_by(|left, right| left.id().cmp(right.id()));
    participants
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum RoomContractError {
    #[error("media participant ID must not be empty")]
    EmptyParticipantId,
    #[error("media publication ID must not be empty")]
    EmptyPublicationId,
}

#[cfg(test)]
mod tests {
    use super::{
        MediaConnectionQuality, MediaParticipantId, MediaParticipantSnapshot,
        MediaParticipantState, MediaPublicationId, MediaPublicationKind, MediaPublicationSnapshot,
        MediaPublicationSource, MediaSubscriptionState, RoomContractError, ordered_participants,
    };

    #[test]
    fn identifiers_reject_empty_values() {
        assert_eq!(
            MediaParticipantId::new(""),
            Err(RoomContractError::EmptyParticipantId)
        );
        assert_eq!(
            MediaPublicationId::new(""),
            Err(RoomContractError::EmptyPublicationId)
        );
    }

    #[test]
    fn snapshots_have_deterministic_participant_and_publication_order() {
        let participant = |participant_id: &str, publication_ids: [&str; 2]| {
            MediaParticipantSnapshot::new(
                MediaParticipantId::new(participant_id).expect("valid participant ID"),
                participant_id,
                participant_id,
                false,
                MediaParticipantState::Active,
                MediaConnectionQuality::Excellent,
                false,
                true,
                publication_ids
                    .map(|publication_id| {
                        MediaPublicationSnapshot::new(
                            MediaPublicationId::new(publication_id).expect("valid publication ID"),
                            publication_id,
                            MediaPublicationKind::Audio,
                            MediaPublicationSource::Microphone,
                            "audio/opus",
                            false,
                            true,
                            MediaSubscriptionState::Subscribed,
                        )
                    })
                    .into(),
            )
        };

        let participants = ordered_participants(vec![
            participant("participant-b", ["track-d", "track-c"]),
            participant("participant-a", ["track-b", "track-a"]),
        ]);

        assert_eq!(participants[0].id().as_str(), "participant-a");
        assert_eq!(participants[0].publications()[0].id().as_str(), "track-a");
        assert_eq!(participants[1].id().as_str(), "participant-b");
        assert_eq!(participants[1].publications()[0].id().as_str(), "track-c");
    }
}
