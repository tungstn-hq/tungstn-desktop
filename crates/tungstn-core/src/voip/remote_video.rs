//! Native ownership of remote-video subscription intent and decoded track sinks.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use futures_util::StreamExt;
use livekit::{
    e2ee::EncryptionType,
    prelude::{
        RemoteParticipant, RemoteTrack, RemoteTrackPublication, Room, TrackKind, TrackSource,
    },
    webrtc::{video_frame::VideoBuffer, video_stream::native::NativeVideoStream},
};
use thiserror::Error;
use tokio::task::JoinHandle;

#[cfg(target_os = "linux")]
use super::remote_video_linux::{NativeRemoteVideoPresentationWorker, NativeRemoteVideoPresenter};

#[cfg(target_os = "macos")]
use super::remote_video_presentation::{
    NativeRemoteVideoPresentationWorker, NativeRemoteVideoPresenter,
};

#[cfg(target_os = "windows")]
use super::remote_video_windows::{
    NativeRemoteVideoPresentationWorker, NativeRemoteVideoPresenter,
};

use super::soundboard_transport::SOUNDBOARD_COMPAT_TRACK_NAME;

const REMOTE_VIDEO_MINIMUM_JITTER_BUFFER_DELAY: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RemoteVideoWatchKey {
    participant_identity: String,
    track_sid: String,
}

impl RemoteVideoWatchKey {
    fn new(participant_identity: &str, track_sid: &str) -> Self {
        Self {
            participant_identity: participant_identity.to_owned(),
            track_sid: track_sid.to_owned(),
        }
    }
}

struct RemoteVideoDecoderTask {
    participant_identity: String,
    receiver_id: Option<String>,
    rtc_track_id: String,
    track: Option<livekit::prelude::RemoteVideoTrack>,
    decoded_task: JoinHandle<()>,
    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
    presentation_worker: NativeRemoteVideoPresentationWorker,
}

impl Drop for RemoteVideoDecoderTask {
    fn drop(&mut self) {
        self.decoded_task.abort();
        #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
        self.presentation_worker.close();
    }
}

pub(super) struct NativeRemoteVideoController {
    watched: HashSet<RemoteVideoWatchKey>,
    muted_remote_user_ids: HashSet<String>,
    muted_remote_capture_audio_user_ids: HashSet<String>,
    identity_user_ids: HashMap<String, String>,
    require_e2ee: bool,
    decoders: HashMap<String, RemoteVideoDecoderTask>,
    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
    presenter: NativeRemoteVideoPresenter,
}

#[allow(
    clippy::derivable_impls,
    reason = "the native presenter must discover its authenticated transport from the sidecar environment"
)]
impl Default for NativeRemoteVideoController {
    fn default() -> Self {
        Self {
            watched: HashSet::new(),
            muted_remote_user_ids: HashSet::new(),
            muted_remote_capture_audio_user_ids: HashSet::new(),
            identity_user_ids: HashMap::new(),
            require_e2ee: false,
            decoders: HashMap::new(),
            #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
            presenter: NativeRemoteVideoPresenter::from_environment(),
        }
    }
}

impl NativeRemoteVideoController {
    pub(super) fn set_require_e2ee(&mut self, require_e2ee: bool) {
        self.require_e2ee = require_e2ee;
    }

    pub(super) fn set_initial_remote_audio_mute_state(
        &mut self,
        muted_remote_user_ids: HashSet<String>,
        muted_remote_capture_audio_user_ids: HashSet<String>,
        identity_user_ids: HashMap<String, String>,
    ) {
        self.muted_remote_user_ids = muted_remote_user_ids;
        self.muted_remote_capture_audio_user_ids = muted_remote_capture_audio_user_ids;
        self.identity_user_ids = identity_user_ids;
    }

    pub(super) fn set_remote_user_muted(&mut self, user_id: String, muted: bool) -> bool {
        if muted {
            self.muted_remote_user_ids.insert(user_id)
        } else {
            self.muted_remote_user_ids.remove(&user_id)
        }
    }

    pub(super) fn set_remote_capture_audio_muted(&mut self, user_id: String, muted: bool) -> bool {
        if muted {
            self.muted_remote_capture_audio_user_ids.insert(user_id)
        } else {
            self.muted_remote_capture_audio_user_ids.remove(&user_id)
        }
    }

    pub(super) fn set_identity_user_ids(
        &mut self,
        identity_user_ids: HashMap<String, String>,
    ) -> bool {
        if self.identity_user_ids == identity_user_ids {
            return false;
        }
        self.identity_user_ids = identity_user_ids;
        true
    }

    pub(super) fn is_participant_audio_muted(&self, participant_identity: &str) -> bool {
        self.is_participant_in_user_set(&self.muted_remote_user_ids, participant_identity)
    }

    pub(super) fn is_participant_capture_audio_muted(&self, participant_identity: &str) -> bool {
        self.is_participant_in_user_set(
            &self.muted_remote_capture_audio_user_ids,
            participant_identity,
        )
    }

    fn is_participant_in_user_set(
        &self,
        user_ids: &HashSet<String>,
        participant_identity: &str,
    ) -> bool {
        if user_ids.is_empty() {
            return false;
        }
        if user_ids.contains(participant_identity) {
            return true;
        }
        super::participants::resolve_participant_user_id(
            participant_identity,
            &self.identity_user_ids,
        )
        .is_some_and(|user_id| user_ids.contains(user_id))
    }
    pub(super) fn set_watched_in_rooms<'a>(
        &mut self,
        rooms: impl IntoIterator<Item = &'a Room>,
        participant_identity: &str,
        track_sid: &str,
        watched: bool,
        deafened: bool,
    ) -> Result<(), NativeRemoteVideoError> {
        let mut participant_room: Option<&'a Room> = None;
        for room in rooms {
            if let Some(participant) = find_participant(room, participant_identity) {
                if find_publication(&participant, track_sid).is_some() {
                    return self.set_watched(
                        room,
                        participant_identity,
                        track_sid,
                        watched,
                        deafened,
                    );
                }
                participant_room.get_or_insert(room);
            }
        }
        if let Some(room) = participant_room {
            self.set_watched(room, participant_identity, track_sid, watched, deafened)
        } else {
            Err(NativeRemoteVideoError::ParticipantNotFound(
                participant_identity.to_owned(),
            ))
        }
    }

    pub(super) fn set_watched(
        &mut self,
        room: &Room,
        participant_identity: &str,
        track_sid: &str,
        watched: bool,
        deafened: bool,
    ) -> Result<(), NativeRemoteVideoError> {
        let participant = find_participant(room, participant_identity).ok_or_else(|| {
            NativeRemoteVideoError::ParticipantNotFound(participant_identity.to_owned())
        })?;
        let publication = find_publication(&participant, track_sid)
            .ok_or_else(|| NativeRemoteVideoError::PublicationNotFound(track_sid.to_owned()))?;
        if publication.kind() != TrackKind::Video {
            return Err(NativeRemoteVideoError::NotVideo(track_sid.to_owned()));
        }
        if watched && self.require_e2ee && publication.encryption_type() == EncryptionType::None {
            tracing::warn!(
                participant_identity,
                track_sid,
                "rejecting remote video watch for unencrypted track in E2EE room"
            );
            return Err(NativeRemoteVideoError::UnencryptedTrackRejected(
                track_sid.to_owned(),
            ));
        }

        let key = RemoteVideoWatchKey::new(participant_identity, track_sid);
        if watched {
            self.watched.insert(key);
            tracing::info!(
                participant_identity,
                track_sid,
                mime_type = publication.mime_type(),
                source = ?publication.source(),
                "native LiveKit remote video watch enabled"
            );
        } else {
            self.watched.remove(&key);
            self.decoders.remove(track_sid);
        }
        self.apply_participant_policy(&participant, deafened);

        if watched && let Some(RemoteTrack::Video(track)) = publication.track() {
            self.attach_decoder(
                participant_identity,
                track,
                publication.mime_type(),
                publication.source(),
            );
        }
        Ok(())
    }

    pub(super) fn apply_room_subscription_policy(&self, room: &Room, deafened: bool) {
        for participant in room.remote_participants().into_values() {
            self.apply_participant_policy(&participant, deafened);
        }
    }

    pub(super) fn apply_participant_subscription_policy(
        &self,
        participant: &RemoteParticipant,
        deafened: bool,
    ) {
        self.apply_participant_policy(participant, deafened);
    }

    pub(super) fn apply_publications_subscription_policy(
        &self,
        participant_identity: &str,
        publications: &[RemoteTrackPublication],
        deafened: bool,
    ) {
        let video_watch_state = capture_video_watch_state(publications.iter().map(|publication| {
            VideoPublicationWatch {
                kind: publication.kind(),
                source: publication.source(),
                muted: publication.is_muted(),
                watched: self.watched.contains(&RemoteVideoWatchKey::new(
                    participant_identity,
                    publication.sid().as_str(),
                )),
            }
        }));
        for publication in publications {
            publication.set_subscribed(self.should_subscribe(
                participant_identity,
                publication,
                deafened,
                video_watch_state,
            ));
        }
    }

    pub(super) fn attach_subscribed_track(
        &mut self,
        participant_identity: &str,
        track: RemoteTrack,
        mime_type: String,
    ) {
        if let RemoteTrack::Video(track) = track {
            let track_sid = track.sid().to_string();
            let key = RemoteVideoWatchKey::new(participant_identity, &track_sid);
            if self.watched.contains(&key) {
                let source = track.source();
                self.attach_decoder(participant_identity, track, mime_type, source);
            }
        }
    }

    pub(super) fn detach_track(&mut self, track_sid: &str) {
        self.decoders.remove(track_sid);
    }

    pub(super) fn stats_source(
        &self,
        participant_identity: &str,
        track_sid: &str,
    ) -> Option<super::video_stats::VideoStatsSource> {
        let decoder = self
            .decoders
            .get(track_sid)
            .filter(|decoder| decoder.participant_identity == participant_identity)?;
        let source = super::video_stats::VideoStatsSource::remote(decoder.track.clone()?);
        #[cfg(any(target_os = "linux", target_os = "windows"))]
        let source = source.with_presentation(decoder.presentation_worker.diagnostics());
        Some(source)
    }

    pub(super) fn remove_publication(&mut self, participant_identity: &str, track_sid: &str) {
        self.watched
            .remove(&RemoteVideoWatchKey::new(participant_identity, track_sid));
        self.detach_track(track_sid);
    }

    pub(super) fn remove_participant(&mut self, participant_identity: &str) {
        self.watched
            .retain(|key| key.participant_identity != participant_identity);
        self.decoders
            .retain(|_, decoder| decoder.participant_identity != participant_identity);
    }

    fn apply_participant_policy(&self, participant: &RemoteParticipant, deafened: bool) {
        let identity = participant.identity().to_string();
        let publications = participant
            .track_publications()
            .into_values()
            .collect::<Vec<_>>();
        self.apply_publications_subscription_policy(&identity, &publications, deafened);
    }

    fn should_subscribe(
        &self,
        participant_identity: &str,
        publication: &RemoteTrackPublication,
        deafened: bool,
        video_watch_state: CaptureVideoWatchState,
    ) -> bool {
        let track_sid = publication.sid().to_string();
        let directly_watched = self
            .watched
            .contains(&RemoteVideoWatchKey::new(participant_identity, &track_sid));
        should_subscribe_to_publication(
            publication.name().as_str(),
            publication.kind(),
            publication.source(),
            self.require_e2ee,
            publication.encryption_type(),
            deafened,
            self.is_participant_audio_muted(participant_identity),
            self.is_participant_capture_audio_muted(participant_identity),
            directly_watched,
            video_watch_state,
        )
    }

    fn attach_decoder(
        &mut self,
        participant_identity: &str,
        track: livekit::prelude::RemoteVideoTrack,
        mime_type: String,
        source: TrackSource,
    ) {
        let track_sid = track.sid().to_string();
        let receiver_id = track.receiver_id();
        let rtc_track_id = track.rtc_track().id();
        if let Some(minimum_delay) = minimum_jitter_buffer_delay_for_source(source) {
            let state = track.set_jitter_buffer_minimum_delay(Some(minimum_delay));
            match state {
                livekit::prelude::JitterBufferMinimumDelayState::Deferred => tracing::info!(
                    track_sid,
                    "remote screen-share jitter-buffer configuration is deferred"
                ),
                livekit::prelude::JitterBufferMinimumDelayState::Unavailable => tracing::warn!(
                    track_sid,
                    "remote screen-share jitter-buffer configuration is unavailable"
                ),
                livekit::prelude::JitterBufferMinimumDelayState::NotConfigured
                | livekit::prelude::JitterBufferMinimumDelayState::Requested => {}
            }
        }
        if self.decoders.get(&track_sid).is_some_and(|decoder| {
            decoder_matches_receiver(decoder, receiver_id.as_deref(), &rtc_track_id)
        }) {
            return;
        }
        self.decoders.remove(&track_sid);

        let participant_identity = participant_identity.to_owned();
        let decoder_participant_identity = participant_identity.clone();
        let decoder_track_sid = track_sid.clone();
        let stats_track = track.clone();
        #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
        let presentation_worker = self.presenter.worker(track_sid.clone());
        #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
        let decoder_presentation_worker = presentation_worker.clone();
        let decoded_task = tokio::spawn(async move {
            let mut frames = NativeVideoStream::new(track.rtc_track());
            let mut first_frame = true;
            while let Some(frame) = frames.next().await {
                if first_frame {
                    first_frame = false;
                    log_first_decoded_frame(
                        &participant_identity,
                        &decoder_track_sid,
                        &mime_type,
                        frame.buffer.as_ref(),
                    );
                }
                #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
                decoder_presentation_worker.submit(frame);
                #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
                drop(frame);
            }
            #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
            decoder_presentation_worker.close();
            tracing::debug!(
                participant_identity,
                track_sid = decoder_track_sid,
                "native remote video decoder stream ended"
            );
        });

        self.decoders.insert(
            track_sid,
            RemoteVideoDecoderTask {
                participant_identity: decoder_participant_identity,
                receiver_id,
                rtc_track_id,
                track: Some(stats_track),
                decoded_task,
                #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
                presentation_worker,
            },
        );
    }
}

fn minimum_jitter_buffer_delay_for_source(source: TrackSource) -> Option<Duration> {
    (source == TrackSource::Screenshare).then_some(REMOTE_VIDEO_MINIMUM_JITTER_BUFFER_DELAY)
}

fn decoder_matches_receiver(
    decoder: &RemoteVideoDecoderTask,
    receiver_id: Option<&str>,
    rtc_track_id: &str,
) -> bool {
    decoder.receiver_id.as_deref() == receiver_id && decoder.rtc_track_id == rtc_track_id
}

fn find_participant(room: &Room, identity: &str) -> Option<RemoteParticipant> {
    room.remote_participants()
        .into_values()
        .find(|participant| participant.identity().as_str() == identity)
}

fn find_publication(
    participant: &RemoteParticipant,
    track_sid: &str,
) -> Option<RemoteTrackPublication> {
    participant
        .track_publications()
        .into_values()
        .find(|publication| publication.sid().as_str() == track_sid)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct CaptureVideoWatchState {
    has_unmuted_screen_share_video: bool,
    screen_share_video_watched: bool,
    camera_video_watched: bool,
}

#[derive(Debug, Clone, Copy)]
struct VideoPublicationWatch {
    kind: TrackKind,
    source: TrackSource,
    muted: bool,
    watched: bool,
}

fn capture_video_watch_state(
    publications: impl IntoIterator<Item = VideoPublicationWatch>,
) -> CaptureVideoWatchState {
    let mut state = CaptureVideoWatchState::default();
    for publication in publications {
        if publication.kind != TrackKind::Video || publication.muted {
            continue;
        }
        match publication.source {
            TrackSource::Screenshare => {
                state.has_unmuted_screen_share_video = true;
                if publication.watched {
                    state.screen_share_video_watched = true;
                }
            }
            TrackSource::Camera if publication.watched => {
                state.camera_video_watched = true;
            }
            _ => {}
        }
    }
    state
}

#[allow(
    clippy::too_many_arguments,
    reason = "subscription policy evaluates track name, kind, source, E2EE requirement, local mute/deafen state, and watched video tracks"
)]
fn should_subscribe_to_publication(
    publication_name: &str,
    kind: TrackKind,
    source: TrackSource,
    require_e2ee: bool,
    encryption_type: EncryptionType,
    deafened: bool,
    participant_voice_muted: bool,
    participant_capture_audio_muted: bool,
    directly_watched: bool,
    video_watch_state: CaptureVideoWatchState,
) -> bool {
    if require_e2ee && encryption_type == EncryptionType::None {
        return false;
    }
    // MSC4577-capable Tungstn peers receive crisp E2EE data triggers via SoundboardAudioEngine
    // and MUST never subscribe to the legacy Element Call compatibility audio track.
    if publication_name == SOUNDBOARD_COMPAT_TRACK_NAME {
        return false;
    }
    match (kind, source) {
        (TrackKind::Audio, TrackSource::Microphone) => !deafened && !participant_voice_muted,
        (TrackKind::Audio, TrackSource::ScreenshareAudio) => {
            let video_watched = video_watch_state.screen_share_video_watched
                || (!video_watch_state.has_unmuted_screen_share_video
                    && video_watch_state.camera_video_watched);
            !deafened && !participant_capture_audio_muted && video_watched
        }
        (TrackKind::Audio, TrackSource::Camera) => {
            !deafened && !participant_capture_audio_muted && video_watch_state.camera_video_watched
        }
        (TrackKind::Video, TrackSource::Camera | TrackSource::Screenshare) => directly_watched,
        _ => false,
    }
}

fn log_first_decoded_frame(
    participant_identity: &str,
    track_sid: &str,
    mime_type: &str,
    buffer: &dyn VideoBuffer,
) {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let native_pixel_buffer = buffer
        .as_native()
        .is_some_and(|native| !native.get_cv_pixel_buffer().is_null());
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let native_pixel_buffer = false;

    tracing::info!(
        participant_identity,
        track_sid,
        mime_type,
        width = buffer.width(),
        height = buffer.height(),
        buffer_type = ?buffer.buffer_type(),
        native_pixel_buffer,
        "native LiveKit remote video decoder produced its first frame"
    );
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub(super) enum NativeRemoteVideoError {
    #[error("remote participant {0} is unavailable")]
    ParticipantNotFound(String),
    #[error("remote publication {0} is unavailable")]
    PublicationNotFound(String),
    #[error("remote publication {0} is not video")]
    NotVideo(String),
    #[error("remote publication {0} is unencrypted in an E2EE call")]
    UnencryptedTrackRejected(String),
}

#[cfg(test)]
mod tests {
    use std::future::pending;

    use livekit::{
        e2ee::EncryptionType,
        prelude::{TrackKind, TrackSource},
    };

    use super::{
        CaptureVideoWatchState, NativeRemoteVideoController, RemoteVideoDecoderTask,
        RemoteVideoWatchKey, VideoPublicationWatch, capture_video_watch_state,
        decoder_matches_receiver, minimum_jitter_buffer_delay_for_source,
        should_subscribe_to_publication,
    };

    #[test]
    fn subscription_policy_keeps_video_explicit_and_voice_and_capture_audio_independent() {
        let none_watched = CaptureVideoWatchState::default();
        let screen_watched = CaptureVideoWatchState {
            has_unmuted_screen_share_video: true,
            screen_share_video_watched: true,
            camera_video_watched: false,
        };
        let camera_watched = CaptureVideoWatchState {
            has_unmuted_screen_share_video: false,
            screen_share_video_watched: false,
            camera_video_watched: true,
        };

        assert!(should_subscribe_to_publication(
            "microphone",
            TrackKind::Audio,
            TrackSource::Microphone,
            true,
            EncryptionType::Gcm,
            false,
            false,
            true,
            false,
            none_watched,
        ));
        assert!(!should_subscribe_to_publication(
            super::SOUNDBOARD_COMPAT_TRACK_NAME,
            TrackKind::Audio,
            TrackSource::Microphone,
            true,
            EncryptionType::Gcm,
            false,
            false,
            false,
            true,
            screen_watched,
        ));
        assert!(!should_subscribe_to_publication(
            "microphone",
            TrackKind::Audio,
            TrackSource::Microphone,
            true,
            EncryptionType::Gcm,
            true,
            false,
            false,
            false,
            none_watched,
        ));
        assert!(!should_subscribe_to_publication(
            "microphone",
            TrackKind::Audio,
            TrackSource::Microphone,
            true,
            EncryptionType::Gcm,
            false,
            true,
            false,
            false,
            none_watched,
        ));
        assert!(should_subscribe_to_publication(
            "screen_share",
            TrackKind::Video,
            TrackSource::Screenshare,
            true,
            EncryptionType::Gcm,
            true,
            true,
            true,
            true,
            screen_watched,
        ));
        assert!(!should_subscribe_to_publication(
            "screen_share_audio",
            TrackKind::Audio,
            TrackSource::ScreenshareAudio,
            true,
            EncryptionType::Gcm,
            true,
            false,
            false,
            false,
            screen_watched,
        ));
        assert!(should_subscribe_to_publication(
            "screen_share_audio",
            TrackKind::Audio,
            TrackSource::ScreenshareAudio,
            true,
            EncryptionType::Gcm,
            false,
            true,
            false,
            false,
            screen_watched,
        ));
        assert!(!should_subscribe_to_publication(
            "screen_share_audio",
            TrackKind::Audio,
            TrackSource::ScreenshareAudio,
            true,
            EncryptionType::Gcm,
            false,
            false,
            true,
            false,
            screen_watched,
        ));
        assert!(should_subscribe_to_publication(
            "screen_share_audio",
            TrackKind::Audio,
            TrackSource::ScreenshareAudio,
            true,
            EncryptionType::Gcm,
            false,
            false,
            false,
            false,
            screen_watched,
        ));
        assert!(should_subscribe_to_publication(
            "camera_audio",
            TrackKind::Audio,
            TrackSource::Camera,
            true,
            EncryptionType::Gcm,
            false,
            true,
            false,
            false,
            camera_watched,
        ));
        assert!(!should_subscribe_to_publication(
            "camera_audio",
            TrackKind::Audio,
            TrackSource::Camera,
            true,
            EncryptionType::Gcm,
            false,
            false,
            true,
            false,
            camera_watched,
        ));
        // Watching screen share alone does not subscribe to an unwatched camera's audio.
        assert!(!should_subscribe_to_publication(
            "camera_audio",
            TrackKind::Audio,
            TrackSource::Camera,
            true,
            EncryptionType::Gcm,
            false,
            false,
            false,
            false,
            screen_watched,
        ));
    }

    #[test]
    fn subscription_policy_rejects_unencrypted_publications_when_e2ee_is_required() {
        let screen_watched = CaptureVideoWatchState {
            has_unmuted_screen_share_video: true,
            screen_share_video_watched: true,
            camera_video_watched: true,
        };
        let tracks = [
            ("microphone", TrackKind::Audio, TrackSource::Microphone),
            (
                "screen_share_audio",
                TrackKind::Audio,
                TrackSource::ScreenshareAudio,
            ),
            ("camera", TrackKind::Video, TrackSource::Camera),
            ("screen_share", TrackKind::Video, TrackSource::Screenshare),
        ];

        for (name, kind, source) in tracks {
            assert!(
                !should_subscribe_to_publication(
                    name,
                    kind,
                    source,
                    true,
                    EncryptionType::None,
                    false,
                    false,
                    false,
                    true,
                    screen_watched,
                ),
                "unencrypted {name} must be rejected when require_e2ee is true"
            );
            assert!(
                should_subscribe_to_publication(
                    name,
                    kind,
                    source,
                    true,
                    EncryptionType::Gcm,
                    false,
                    false,
                    false,
                    true,
                    screen_watched,
                ),
                "GCM-encrypted {name} must be accepted when require_e2ee is true"
            );
            assert!(
                should_subscribe_to_publication(
                    name,
                    kind,
                    source,
                    false,
                    EncryptionType::None,
                    false,
                    false,
                    false,
                    true,
                    screen_watched,
                ),
                "unencrypted {name} remains accepted in non-E2EE rooms"
            );
        }
    }

    #[test]
    fn capture_video_watch_state_separates_screen_share_and_camera_video_tracks() {
        let unwatched_screen_and_watched_camera = capture_video_watch_state([
            VideoPublicationWatch {
                kind: TrackKind::Video,
                source: TrackSource::Screenshare,
                muted: false,
                watched: false,
            },
            VideoPublicationWatch {
                kind: TrackKind::Video,
                source: TrackSource::Camera,
                muted: false,
                watched: true,
            },
        ]);
        assert!(should_subscribe_to_publication(
            "camera-audio",
            TrackKind::Audio,
            TrackSource::Camera,
            true,
            EncryptionType::Gcm,
            false,
            false,
            false,
            false,
            unwatched_screen_and_watched_camera,
        ));
        assert!(!should_subscribe_to_publication(
            "screen-audio",
            TrackKind::Audio,
            TrackSource::ScreenshareAudio,
            true,
            EncryptionType::Gcm,
            false,
            false,
            false,
            false,
            unwatched_screen_and_watched_camera,
        ));

        let muted_screen_and_watched_camera = capture_video_watch_state([
            VideoPublicationWatch {
                kind: TrackKind::Video,
                source: TrackSource::Screenshare,
                muted: true,
                watched: false,
            },
            VideoPublicationWatch {
                kind: TrackKind::Video,
                source: TrackSource::Camera,
                muted: false,
                watched: true,
            },
        ]);
        assert!(should_subscribe_to_publication(
            "camera-audio",
            TrackKind::Audio,
            TrackSource::Camera,
            true,
            EncryptionType::Gcm,
            false,
            false,
            false,
            false,
            muted_screen_and_watched_camera,
        ));
        assert!(should_subscribe_to_publication(
            "screen-audio",
            TrackKind::Audio,
            TrackSource::ScreenshareAudio,
            true,
            EncryptionType::Gcm,
            false,
            false,
            false,
            false,
            muted_screen_and_watched_camera,
        ));
    }

    #[test]
    fn local_mute_matches_legacy_multi_device_and_hashed_participant_identities() {
        let mut controller = NativeRemoteVideoController::default();
        controller.set_initial_remote_audio_mute_state(
            ["@garboetlr:matrix.org".to_owned()].into(),
            ["@stream:matrix.org".to_owned()].into(),
            [
                (
                    "hashed-henk-identity".to_owned(),
                    "@garboetlr:matrix.org".to_owned(),
                ),
                (
                    "hashed-stream-identity".to_owned(),
                    "@stream:matrix.org".to_owned(),
                ),
            ]
            .into(),
        );

        assert!(controller.is_participant_audio_muted("@garboetlr:matrix.org"));
        assert!(controller.is_participant_audio_muted("@garboetlr:matrix.org:9A0MbHbplk"));
        assert!(controller.is_participant_audio_muted("@garboetlr:matrix.org:SECOND_DEV"));
        assert!(controller.is_participant_audio_muted("hashed-henk-identity"));
        assert!(!controller.is_participant_audio_muted("@other:matrix.org:DEV1"));
        assert!(!controller.is_participant_capture_audio_muted("@garboetlr:matrix.org:9A0MbHbplk"));

        assert!(controller.is_participant_capture_audio_muted("@stream:matrix.org"));
        assert!(controller.is_participant_capture_audio_muted("@stream:matrix.org:DEV1"));
        assert!(controller.is_participant_capture_audio_muted("hashed-stream-identity"));
        assert!(!controller.is_participant_audio_muted("hashed-stream-identity"));

        assert!(controller.set_remote_user_muted("@garboetlr:matrix.org".to_owned(), false));
        assert!(!controller.is_participant_audio_muted("@garboetlr:matrix.org:9A0MbHbplk"));
        assert!(!controller.is_participant_audio_muted("hashed-henk-identity"));

        assert!(controller.set_remote_capture_audio_muted("@stream:matrix.org".to_owned(), false));
        assert!(!controller.is_participant_capture_audio_muted("@stream:matrix.org:DEV1"));
        assert!(!controller.is_participant_capture_audio_muted("hashed-stream-identity"));
    }

    #[test]
    fn jitter_buffer_floor_is_specific_to_screen_share_video() {
        assert_eq!(
            minimum_jitter_buffer_delay_for_source(TrackSource::Screenshare),
            Some(super::REMOTE_VIDEO_MINIMUM_JITTER_BUFFER_DELAY)
        );
        assert_eq!(
            minimum_jitter_buffer_delay_for_source(TrackSource::Camera),
            None
        );
    }

    #[tokio::test]
    async fn participant_disconnect_discards_only_that_participants_watch_and_decoder_state() {
        let mut controller = NativeRemoteVideoController::default();
        controller
            .watched
            .insert(RemoteVideoWatchKey::new("alice", "alice-screen"));
        controller
            .watched
            .insert(RemoteVideoWatchKey::new("bob", "bob-screen"));
        controller.decoders.insert(
            "alice-screen".to_owned(),
            RemoteVideoDecoderTask {
                participant_identity: "alice".to_owned(),
                receiver_id: None,
                rtc_track_id: "alice-rtc".to_owned(),
                track: None,
                decoded_task: tokio::spawn(pending()),
                #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
                presentation_worker: Default::default(),
            },
        );
        controller.decoders.insert(
            "bob-screen".to_owned(),
            RemoteVideoDecoderTask {
                participant_identity: "bob".to_owned(),
                receiver_id: None,
                rtc_track_id: "bob-rtc".to_owned(),
                track: None,
                decoded_task: tokio::spawn(pending()),
                #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
                presentation_worker: Default::default(),
            },
        );

        controller.remove_participant("alice");

        assert_eq!(
            controller.watched,
            [RemoteVideoWatchKey::new("bob", "bob-screen")].into()
        );
        assert!(!controller.decoders.contains_key("alice-screen"));
        assert!(controller.decoders.contains_key("bob-screen"));
    }

    #[tokio::test]
    async fn receiver_replacement_invalidates_the_existing_decoder() {
        let decoder = RemoteVideoDecoderTask {
            participant_identity: "alice".to_owned(),
            receiver_id: Some("receiver-1".to_owned()),
            rtc_track_id: "rtc-track".to_owned(),
            track: None,
            decoded_task: tokio::spawn(pending()),
            #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
            presentation_worker: Default::default(),
        };

        assert!(decoder_matches_receiver(
            &decoder,
            Some("receiver-1"),
            "rtc-track"
        ));
        assert!(!decoder_matches_receiver(
            &decoder,
            Some("receiver-2"),
            "rtc-track"
        ));
    }
}
