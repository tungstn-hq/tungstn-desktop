//! Projection from LiveKit room objects into the portable media contract.

use std::collections::HashMap;

use livekit::{
    ParticipantState,
    e2ee::EncryptionType,
    prelude::{
        ConnectionQuality, LocalParticipant, LocalTrackPublication, RemoteParticipant,
        RemoteTrackPublication, Room, TrackKind, TrackSource,
    },
};
use thiserror::Error;
use tungstn_media::{
    MediaConnectionQuality, MediaParticipantId, MediaParticipantSnapshot, MediaParticipantState,
    MediaPublicationId, MediaPublicationKind, MediaPublicationSnapshot, MediaPublicationSource,
    MediaSubscriptionState, ordered_participants,
};

use super::soundboard_transport::SOUNDBOARD_COMPAT_TRACK_NAME;

pub(crate) fn project_room_participants(
    room: &Room,
) -> Result<Vec<MediaParticipantSnapshot>, LiveKitRoomStateError> {
    let mut participants = Vec::with_capacity(room.remote_participants().len() + 1);
    participants.push(project_local_participant(&room.local_participant())?);
    participants.extend(
        room.remote_participants()
            .into_values()
            .map(|participant| project_remote_participant(&participant))
            .collect::<Result<Vec<_>, _>>()?,
    );
    Ok(ordered_participants(participants))
}

/// Project only remote participants from a secondary multi-SFU subscriber room.
/// The subscriber room's own local identity must never appear in the merged roster.
pub(crate) fn project_remote_room_participants(
    room: &Room,
) -> Result<Vec<MediaParticipantSnapshot>, LiveKitRoomStateError> {
    room.remote_participants()
        .into_values()
        .map(|participant| project_remote_participant(&participant))
        .collect()
}

/// Merge primary-SFU participants with remote participants from secondary multi-SFU
/// subscriber rooms, deduplicating cross-SFU presences by canonical MatrixRTC
/// device identity (collapsing legacy `@user:server:device` and hashed subjects
/// belonging to the same device via `identity_aliases`).
pub(crate) fn merge_multi_sfu_participants(
    primary: Vec<MediaParticipantSnapshot>,
    subscriber_groups: Vec<Vec<MediaParticipantSnapshot>>,
    primary_local_identity: &str,
    identity_aliases: &HashMap<String, String>,
) -> Vec<MediaParticipantSnapshot> {
    let local_canonical = canonical_identity_key(primary_local_identity, identity_aliases);
    let mut merged: Vec<MediaParticipantSnapshot> = Vec::new();
    let mut remote_by_key: HashMap<String, MediaParticipantSnapshot> = HashMap::new();

    for participant in primary {
        if participant.local() {
            merged.push(participant);
        } else {
            let canonical = canonical_identity_key(participant.identity(), identity_aliases);
            if participant.identity() != primary_local_identity && canonical != local_canonical {
                insert_preferred_remote(&mut remote_by_key, canonical.to_owned(), participant);
            }
        }
    }

    for group in subscriber_groups {
        for participant in group {
            if participant.local() {
                continue;
            }
            let canonical = canonical_identity_key(participant.identity(), identity_aliases);
            if participant.identity() == primary_local_identity || canonical == local_canonical {
                continue;
            }
            insert_preferred_remote(&mut remote_by_key, canonical.to_owned(), participant);
        }
    }

    merged.extend(remote_by_key.into_values());
    ordered_participants(merged)
}

fn canonical_identity_key<'a>(
    identity: &'a str,
    identity_aliases: &'a HashMap<String, String>,
) -> &'a str {
    identity_aliases
        .get(identity)
        .map_or(identity, String::as_str)
}

fn insert_preferred_remote(
    by_key: &mut HashMap<String, MediaParticipantSnapshot>,
    canonical_key: String,
    candidate: MediaParticipantSnapshot,
) {
    match by_key.get(&canonical_key) {
        Some(existing) if participant_rank(existing) >= participant_rank(&candidate) => {}
        _ => {
            by_key.insert(canonical_key, candidate);
        }
    }
}

fn participant_rank(
    participant: &MediaParticipantSnapshot,
) -> (bool, usize, usize, bool, bool, &str) {
    let publications = participant.publications();
    let subscribed_count = publications
        .iter()
        .filter(|pub_| pub_.subscription() == MediaSubscriptionState::Subscribed)
        .count();
    (
        !publications.is_empty(),
        publications.len(),
        subscribed_count,
        participant.speaking(),
        participant.identity().starts_with('@'),
        participant.identity(),
    )
}

fn project_local_participant(
    participant: &LocalParticipant,
) -> Result<MediaParticipantSnapshot, LiveKitRoomStateError> {
    let publications = participant
        .track_publications()
        .into_values()
        .filter(|publication| publication.name() != SOUNDBOARD_COMPAT_TRACK_NAME)
        .map(|publication| project_local_publication(&publication))
        .collect::<Result<Vec<_>, _>>()?;
    participant_snapshot(
        participant.sid().to_string(),
        participant.identity().to_string(),
        participant.name(),
        true,
        participant.state(),
        participant.connection_quality(),
        participant.is_speaking(),
        participant.is_encrypted(),
        publications,
    )
}

fn project_remote_participant(
    participant: &RemoteParticipant,
) -> Result<MediaParticipantSnapshot, LiveKitRoomStateError> {
    let publications = participant
        .track_publications()
        .into_values()
        .filter(|publication| publication.name() != SOUNDBOARD_COMPAT_TRACK_NAME)
        .map(|publication| project_remote_publication(&publication))
        .collect::<Result<Vec<_>, _>>()?;
    participant_snapshot(
        participant.sid().to_string(),
        participant.identity().to_string(),
        participant.name(),
        false,
        participant.state(),
        participant.connection_quality(),
        participant.is_speaking(),
        participant.is_encrypted(),
        publications,
    )
}

#[allow(
    clippy::too_many_arguments,
    reason = "adapter receives every immutable participant field from the SDK"
)]
fn participant_snapshot(
    id: String,
    identity: String,
    name: String,
    local: bool,
    state: ParticipantState,
    connection_quality: ConnectionQuality,
    speaking: bool,
    encrypted: bool,
    publications: Vec<MediaPublicationSnapshot>,
) -> Result<MediaParticipantSnapshot, LiveKitRoomStateError> {
    Ok(MediaParticipantSnapshot::new(
        MediaParticipantId::new(id).map_err(|_| LiveKitRoomStateError::EmptyParticipantId)?,
        identity,
        name,
        local,
        map_participant_state(state),
        map_connection_quality(connection_quality),
        speaking,
        encrypted,
        publications,
    ))
}

fn project_local_publication(
    publication: &LocalTrackPublication,
) -> Result<MediaPublicationSnapshot, LiveKitRoomStateError> {
    publication_snapshot(
        publication.sid().to_string(),
        publication.name(),
        publication.kind(),
        publication.source(),
        publication.mime_type(),
        publication.is_muted(),
        publication.encryption_type() != EncryptionType::None,
        MediaSubscriptionState::Local,
    )
}

fn project_remote_publication(
    publication: &RemoteTrackPublication,
) -> Result<MediaPublicationSnapshot, LiveKitRoomStateError> {
    publication_snapshot(
        publication.sid().to_string(),
        publication.name(),
        publication.kind(),
        publication.source(),
        publication.mime_type(),
        publication.is_muted(),
        publication.encryption_type() != EncryptionType::None,
        remote_subscription(publication),
    )
}

#[allow(
    clippy::too_many_arguments,
    reason = "adapter receives every immutable publication field from the SDK"
)]
fn publication_snapshot(
    id: String,
    name: String,
    kind: TrackKind,
    source: TrackSource,
    mime_type: String,
    muted: bool,
    encrypted: bool,
    subscription: MediaSubscriptionState,
) -> Result<MediaPublicationSnapshot, LiveKitRoomStateError> {
    Ok(MediaPublicationSnapshot::new(
        MediaPublicationId::new(id).map_err(|_| LiveKitRoomStateError::EmptyPublicationId)?,
        name,
        map_publication_kind(kind),
        map_publication_source(source),
        mime_type,
        muted,
        encrypted,
        subscription,
    ))
}

const fn map_participant_state(state: ParticipantState) -> MediaParticipantState {
    match state {
        ParticipantState::Joining => MediaParticipantState::Joining,
        ParticipantState::Joined => MediaParticipantState::Joined,
        ParticipantState::Active => MediaParticipantState::Active,
        ParticipantState::Disconnected => MediaParticipantState::Disconnected,
    }
}

const fn map_connection_quality(quality: ConnectionQuality) -> MediaConnectionQuality {
    match quality {
        ConnectionQuality::Excellent => MediaConnectionQuality::Excellent,
        ConnectionQuality::Good => MediaConnectionQuality::Good,
        ConnectionQuality::Poor => MediaConnectionQuality::Poor,
        ConnectionQuality::Lost => MediaConnectionQuality::Lost,
    }
}

const fn map_publication_kind(kind: TrackKind) -> MediaPublicationKind {
    match kind {
        TrackKind::Audio => MediaPublicationKind::Audio,
        TrackKind::Video => MediaPublicationKind::Video,
    }
}

const fn map_publication_source(source: TrackSource) -> MediaPublicationSource {
    match source {
        TrackSource::Unknown => MediaPublicationSource::Unknown,
        TrackSource::Camera => MediaPublicationSource::Camera,
        TrackSource::Microphone => MediaPublicationSource::Microphone,
        TrackSource::Screenshare => MediaPublicationSource::ScreenShare,
        TrackSource::ScreenshareAudio => MediaPublicationSource::ScreenShareAudio,
    }
}

fn remote_subscription(publication: &RemoteTrackPublication) -> MediaSubscriptionState {
    if publication.is_subscribed() {
        MediaSubscriptionState::Subscribed
    } else if publication.is_desired() {
        MediaSubscriptionState::Desired
    } else {
        MediaSubscriptionState::Unsubscribed
    }
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LiveKitRoomStateError {
    #[error("LiveKit returned an empty participant SID")]
    EmptyParticipantId,
    #[error("LiveKit returned an empty publication SID")]
    EmptyPublicationId,
}

#[cfg(test)]
mod tests {
    use livekit::{
        ParticipantState,
        prelude::{ConnectionQuality, TrackSource},
    };
    use tungstn_media::{
        MediaConnectionQuality, MediaParticipantId, MediaParticipantSnapshot,
        MediaParticipantState, MediaPublicationId, MediaPublicationKind, MediaPublicationSnapshot,
        MediaPublicationSource, MediaSubscriptionState,
    };

    use super::{
        map_connection_quality, map_participant_state, map_publication_source,
        merge_multi_sfu_participants,
    };

    fn participant(
        id: &str,
        identity: &str,
        local: bool,
        publications: Vec<MediaPublicationSnapshot>,
    ) -> MediaParticipantSnapshot {
        MediaParticipantSnapshot::new(
            MediaParticipantId::new(id).expect("participant id"),
            identity,
            "",
            local,
            MediaParticipantState::Active,
            MediaConnectionQuality::Good,
            false,
            true,
            publications,
        )
    }

    fn audio_pub(id: &str) -> MediaPublicationSnapshot {
        MediaPublicationSnapshot::new(
            MediaPublicationId::new(id).expect("pub id"),
            "audio",
            MediaPublicationKind::Audio,
            MediaPublicationSource::Microphone,
            "audio/opus",
            false,
            true,
            MediaSubscriptionState::Subscribed,
        )
    }

    #[test]
    fn livekit_room_enums_map_without_lossy_string_conversions() {
        assert_eq!(
            map_participant_state(ParticipantState::Active),
            MediaParticipantState::Active
        );
        assert_eq!(
            map_connection_quality(ConnectionQuality::Poor),
            MediaConnectionQuality::Poor
        );
        assert_eq!(
            map_publication_source(TrackSource::ScreenshareAudio),
            MediaPublicationSource::ScreenShareAudio
        );
    }

    #[test]
    fn merges_multi_sfu_participants_deduplicating_publishers_over_zero_track_subscribers() {
        let primary = vec![
            participant("PA_local", "@bimmy:matrix.tungstn.io:DEV1", true, vec![]),
            // Henk connected to primary as a 0-track subscriber.
            participant("PA_henk_sub", "@garboetlr:matrix.org:DEV2", false, vec![]),
        ];
        let remote_sfu = vec![
            // Subscriber room's own local identity must be suppressed.
            participant(
                "PA_sub_local",
                "@bimmy:matrix.tungstn.io:DEV1",
                false,
                vec![],
            ),
            // Henk publishing audio on his own SFU must replace the 0-track subscriber entry.
            participant(
                "PA_henk_pub",
                "@garboetlr:matrix.org:DEV2",
                false,
                vec![audio_pub("TR_henk_mic")],
            ),
            // Third participant publishing on the remote SFU.
            participant(
                "PA_alice",
                "@alice:matrix.org:DEV3",
                false,
                vec![audio_pub("TR_alice_mic")],
            ),
        ];

        let merged = merge_multi_sfu_participants(
            primary,
            vec![remote_sfu],
            "@bimmy:matrix.tungstn.io:DEV1",
            &std::collections::HashMap::new(),
        );

        assert_eq!(merged.len(), 3);
        let henk = merged
            .iter()
            .find(|p| p.identity() == "@garboetlr:matrix.org:DEV2")
            .expect("henk present once");
        assert_eq!(henk.publications().len(), 1);
        assert_eq!(henk.publications()[0].id().as_str(), "TR_henk_mic");
        assert!(
            merged
                .iter()
                .filter(|p| p.identity() == "@bimmy:matrix.tungstn.io:DEV1")
                .count()
                == 1
        );
    }

    #[test]
    fn merges_multi_sfu_participants_across_modern_hashed_and_legacy_device_aliases() {
        let henk_hashed = "pLhnkEQDUGEKXByIEeWDaNDblwe3HuUDCWyhoe6O+K0";
        let henk_legacy = "@garboetlr:matrix.org:9A0MbHbplk";
        let local_legacy = "@bimmy:matrix.tungstn.io:HOAQGFLEBJ";
        let local_hashed = "localHashedIdentityAlias";

        let aliases = std::collections::HashMap::from([
            (henk_hashed.to_owned(), henk_legacy.to_owned()),
            (henk_legacy.to_owned(), henk_legacy.to_owned()),
            (local_hashed.to_owned(), local_legacy.to_owned()),
            (local_legacy.to_owned(), local_legacy.to_owned()),
        ]);

        // Primary SFU sees Henk as a 0-track subscriber under the modern SHA-256 subject.
        let primary = vec![
            participant("PA_local", local_legacy, true, vec![]),
            participant("PA_henk_sub", henk_hashed, false, vec![]),
        ];
        // Remote SFU sees Henk publishing media under the legacy `@user:server:device` subject,
        // and also echoes local device under a hashed alias.
        let remote_sfu = vec![
            participant("PA_local_alias", local_hashed, false, vec![]),
            participant(
                "PA_henk_pub",
                henk_legacy,
                false,
                vec![audio_pub("TR_henk_mic")],
            ),
        ];

        let merged =
            merge_multi_sfu_participants(primary, vec![remote_sfu], local_legacy, &aliases);

        assert_eq!(merged.len(), 2);
        let henk = merged
            .iter()
            .find(|p| !p.local())
            .expect("single deduplicated remote entry for Henk");
        assert_eq!(henk.identity(), henk_legacy);
        assert_eq!(henk.publications().len(), 1);
        assert_eq!(henk.publications()[0].id().as_str(), "TR_henk_mic");
    }
}
