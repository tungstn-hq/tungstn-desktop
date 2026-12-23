//! Single-owner lifecycle for a native LiveKit room-media session.

use std::{
    collections::{HashMap, HashSet},
    fmt,
    sync::Arc,
};

use livekit::{
    DataPacket,
    e2ee::{E2eeOptions, EncryptionType},
    options::{
        self, DegradationPreference, TrackPublishOptions, VideoEncoderBackend, VideoEncoding,
    },
    prelude::{
        ConnectionState, LocalTrack, LocalTrackPublication, Participant, RemoteTrack, Room,
        RoomError, RoomEvent, RoomOptions, TrackSource,
    },
    webrtc::stats::RtcStats,
};
use thiserror::Error;
use tokio::{
    sync::{Mutex, mpsc, oneshot, watch},
    task::{AbortHandle, JoinHandle},
};
use tokio_util::sync::CancellationToken;
use tungstn_media::{
    AudioDeviceInventory, AudioDeviceSelection, AudioProcessingConfig, AudioSessionConfig,
    MediaParticipantSnapshot, MediaSessionId, MediaSessionLifecycle, MediaSessionSnapshot,
    ScreenShareRuntimeSnapshot, SessionGeneration, VideoCodec, VideoStreamStats,
};
use zeroize::Zeroizing;

#[cfg(test)]
use super::connection_stats::TestConnectionStatsGate;
use super::{
    connection_stats::{ConnectionStatsSource, VoiceConnectionStats},
    e2ee::now_ms,
    livekit_audio::{LiveKitAudioError, LiveKitPlatformAudio, native_audio_devices},
    livekit_e2ee::MatrixRtcE2eeKeyProvider,
    livekit_media::{LiveKitEncodedVideoSource, to_livekit_publish_codec},
    livekit_room_state::{
        LiveKitRoomStateError, merge_multi_sfu_participants, project_remote_room_participants,
        project_room_participants,
    },
    livekit_screen_audio::LiveKitScreenAudioSource,
    livekit_soundboard_compat::{CompatSoundboardAudioSource, prepare_compat_frames},
    remote_video::{NativeRemoteVideoController, NativeRemoteVideoError},
    soundboard_transport::{
        MAX_PLAY_PACKET_BYTES, MAX_STOP_PACKET_BYTES, SOUNDBOARD_COMPAT_MAX_PCM_SAMPLES,
        SOUNDBOARD_COMPAT_TRACK_NAME,
    },
    video_stats::VideoStatsSource,
};
use crate::soundboard::{SOUNDBOARD_STOP_TOPIC, is_soundboard_play_topic};

const COMMAND_CAPACITY: usize = 32;
const SOUNDBOARD_INBOUND_CAPACITY: usize = 256;
const SOUNDBOARD_COMPAT_IDLE_UNPUBLISH_DELAY: std::time::Duration =
    std::time::Duration::from_secs(30);
pub(super) const SCREEN_SHARE_TRACK_NAME: &str = "screen_share";
const SCREEN_SHARE_AUDIO_TRACK_NAME: &str = "screen_share_audio";

/// Inbound soundboard data packet forwarded from primary or multi-SFU subscriber LiveKit rooms.
#[derive(Debug, Clone)]
pub(super) struct IncomingSoundboardPacket {
    pub topic: String,
    pub payload: Arc<Vec<u8>>,
    pub sender_identity: String,
    pub resolved_user_id: String,
    pub encryption_type: EncryptionType,
    pub is_encrypted_session: bool,
    pub received_at_ms: u64,
}

/// Secrets and stable identities required to connect one native LiveKit session.
pub struct MediaSessionConnectRequest {
    session_id: MediaSessionId,
    generation: SessionGeneration,
    url: Box<str>,
    access_token: Zeroizing<String>,
    expected_local_identity: Box<str>,
    encryption: MediaSessionEncryption,
    audio: AudioSessionConfig,
    microphone_transmission_enabled: bool,
    microphone_transmission_revision: u64,
    initial_muted_remote_user_ids: HashSet<String>,
    initial_muted_remote_capture_audio_user_ids: HashSet<String>,
    initial_participant_identity_aliases: HashMap<String, String>,
    initial_identity_user_ids: HashMap<String, String>,
}

enum MediaSessionEncryption {
    Disabled,
    MatrixRtc {
        initial_key_index: u8,
        initial_key_base64: Zeroizing<String>,
    },
}

impl MediaSessionConnectRequest {
    pub fn new(
        session_id: MediaSessionId,
        generation: SessionGeneration,
        url: impl Into<Box<str>>,
        access_token: impl Into<String>,
        expected_local_identity: impl Into<Box<str>>,
        initial_key_index: u8,
        initial_key_base64: impl Into<String>,
    ) -> Result<Self, MediaSessionError> {
        let initial_key_base64 = initial_key_base64.into();
        if initial_key_base64.is_empty() {
            return Err(MediaSessionError::InvalidConnectRequest(
                "empty MatrixRTC E2EE key",
            ));
        }
        Self::with_encryption(
            session_id,
            generation,
            url,
            access_token,
            expected_local_identity,
            MediaSessionEncryption::MatrixRtc {
                initial_key_index,
                initial_key_base64: Zeroizing::new(initial_key_base64),
            },
        )
    }

    pub fn new_unencrypted(
        session_id: MediaSessionId,
        generation: SessionGeneration,
        url: impl Into<Box<str>>,
        access_token: impl Into<String>,
        expected_local_identity: impl Into<Box<str>>,
    ) -> Result<Self, MediaSessionError> {
        Self::with_encryption(
            session_id,
            generation,
            url,
            access_token,
            expected_local_identity,
            MediaSessionEncryption::Disabled,
        )
    }

    fn with_encryption(
        session_id: MediaSessionId,
        generation: SessionGeneration,
        url: impl Into<Box<str>>,
        access_token: impl Into<String>,
        expected_local_identity: impl Into<Box<str>>,
        encryption: MediaSessionEncryption,
    ) -> Result<Self, MediaSessionError> {
        let url = url.into();
        let access_token = access_token.into();
        let expected_local_identity = expected_local_identity.into();

        if url.is_empty() {
            return Err(MediaSessionError::InvalidConnectRequest(
                "empty LiveKit URL",
            ));
        }
        if access_token.is_empty() {
            return Err(MediaSessionError::InvalidConnectRequest(
                "empty LiveKit access token",
            ));
        }
        if expected_local_identity.is_empty() {
            return Err(MediaSessionError::InvalidConnectRequest(
                "empty LiveKit participant identity",
            ));
        }
        Ok(Self {
            session_id,
            generation,
            url,
            access_token: Zeroizing::new(access_token),
            expected_local_identity,
            encryption,
            audio: AudioSessionConfig::default(),
            microphone_transmission_enabled: true,
            microphone_transmission_revision: 0,
            initial_muted_remote_user_ids: HashSet::new(),
            initial_muted_remote_capture_audio_user_ids: HashSet::new(),
            initial_participant_identity_aliases: HashMap::new(),
            initial_identity_user_ids: HashMap::new(),
        })
    }

    pub fn with_audio(mut self, audio: AudioSessionConfig) -> Self {
        self.audio = audio;
        self
    }

    pub fn with_microphone_transmission(mut self, enabled: bool, revision: u64) -> Self {
        self.microphone_transmission_enabled = enabled;
        self.microphone_transmission_revision = revision;
        self
    }

    pub fn with_initial_muted_remote_user_ids(
        mut self,
        muted_remote_user_ids: HashSet<String>,
    ) -> Self {
        self.initial_muted_remote_user_ids = muted_remote_user_ids;
        self
    }

    pub fn with_initial_muted_remote_capture_audio_user_ids(
        mut self,
        muted_remote_capture_audio_user_ids: HashSet<String>,
    ) -> Self {
        self.initial_muted_remote_capture_audio_user_ids = muted_remote_capture_audio_user_ids;
        self
    }

    pub fn with_initial_participant_identity_maps(
        mut self,
        aliases: HashMap<String, String>,
        identity_user_ids: HashMap<String, String>,
    ) -> Self {
        self.initial_participant_identity_aliases = aliases;
        self.initial_identity_user_ids = identity_user_ids;
        self
    }
}

impl fmt::Debug for MediaSessionConnectRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MediaSessionConnectRequest")
            .field("session_id", &self.session_id)
            .field("generation", &self.generation)
            .field("url", &self.url)
            .field("access_token", &"<redacted>")
            .field("expected_local_identity", &self.expected_local_identity)
            .field("encryption", &self.encryption)
            .field("audio", &self.audio)
            .field(
                "microphone_transmission_enabled",
                &self.microphone_transmission_enabled,
            )
            .field(
                "microphone_transmission_revision",
                &self.microphone_transmission_revision,
            )
            .finish()
    }
}

impl fmt::Debug for MediaSessionEncryption {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Disabled => formatter.write_str("Disabled"),
            Self::MatrixRtc {
                initial_key_index, ..
            } => formatter
                .debug_struct("MatrixRtc")
                .field("initial_key_index", initial_key_index)
                .field("initial_key_base64", &"<redacted>")
                .finish(),
        }
    }
}

/// Secrets and stable identities required to attach a subscribe-only LiveKit room
/// for a remote MatrixRTC multi-SFU focus.
pub(super) struct SubscriberRoomConnectRequest {
    pub focus_key: String,
    pub url: Box<str>,
    pub access_token: Zeroizing<String>,
    pub expected_local_identity: Box<str>,
}

impl fmt::Debug for SubscriberRoomConnectRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SubscriberRoomConnectRequest")
            .field("focus_key", &self.focus_key)
            .field("url", &self.url)
            .field("access_token", &"<redacted>")
            .field("expected_local_identity", &self.expected_local_identity)
            .finish()
    }
}

/// Cloneable command handle for the task that exclusively owns a LiveKit room.
#[derive(Clone)]
pub struct MediaSessionHandle {
    inner: Arc<MediaSessionHandleInner>,
}

struct MediaSessionHandleInner {
    command_tx: mpsc::Sender<MediaSessionCommand>,
    snapshot_rx: watch::Receiver<MediaSessionSnapshot>,
    soundboard_rx: std::sync::Mutex<Option<mpsc::Receiver<IncomingSoundboardPacket>>>,
    cancellation: CancellationToken,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl Drop for MediaSessionHandleInner {
    fn drop(&mut self) {
        self.cancellation.cancel();
    }
}

impl MediaSessionHandle {
    /// Connect with E2EE installed before LiveKit creates any encrypted sender or receiver.
    pub async fn connect(request: MediaSessionConnectRequest) -> Result<Self, MediaSessionError> {
        let (handle, ready_rx) = Self::spawn_connecting(request);
        match ready_rx.await {
            Ok(Ok(())) => Ok(handle),
            Ok(Err(error)) => {
                handle.await_task().await?;
                Err(error)
            }
            Err(_) => {
                handle.await_task().await?;
                Err(MediaSessionError::ActorUnavailable)
            }
        }
    }

    pub fn snapshot(&self) -> MediaSessionSnapshot {
        self.inner.snapshot_rx.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<MediaSessionSnapshot> {
        self.inner.snapshot_rx.clone()
    }

    pub(super) fn take_soundboard_receiver(
        &self,
    ) -> Option<mpsc::Receiver<IncomingSoundboardPacket>> {
        self.inner
            .soundboard_rx
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
    }

    pub(super) async fn publish_soundboard_signal(
        &self,
        topic: String,
        payload: Vec<u8>,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::PublishSoundboardSignal {
                generation: self.snapshot().generation(),
                topic,
                payload,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn play_soundboard_compat_audio(
        &self,
        play_id: String,
        pcm_i16: Vec<i16>,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::PlaySoundboardCompatAudio {
                generation: self.snapshot().generation(),
                play_id,
                pcm_i16,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn stop_soundboard_compat_audio(
        &self,
        play_id: Option<String>,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::StopSoundboardCompatAudio {
                generation: self.snapshot().generation(),
                play_id,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub fn audio_devices() -> Result<AudioDeviceInventory, MediaSessionError> {
        native_audio_devices().map_err(media_audio_error)
    }

    pub async fn set_microphone_muted(&self, muted: bool) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetMicrophoneMuted {
                generation: self.snapshot().generation(),
                muted,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn set_microphone_transmission_enabled(
        &self,
        enabled: bool,
        revision: u64,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetMicrophoneTransmissionEnabled {
                generation: self.snapshot().generation(),
                enabled,
                revision,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn set_deafened(&self, deafened: bool) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetDeafened {
                generation: self.snapshot().generation(),
                deafened,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn set_remote_video_watched(
        &self,
        participant_identity: String,
        track_sid: String,
        watched: bool,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetRemoteVideoWatched {
                generation: self.snapshot().generation(),
                participant_identity,
                track_sid,
                watched,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn video_stats(
        &self,
        participant_identity: String,
        track_sid: String,
    ) -> Result<Option<VideoStreamStats>, MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::GetVideoStats {
                generation: self.snapshot().generation(),
                participant_identity,
                track_sid,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn connection_stats(&self) -> Result<VoiceConnectionStats, MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::GetConnectionStats {
                generation: self.snapshot().generation(),
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn switch_input_device(
        &self,
        selection: AudioDeviceSelection,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SwitchInputDevice {
                generation: self.snapshot().generation(),
                selection,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn switch_output_device(
        &self,
        selection: AudioDeviceSelection,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SwitchOutputDevice {
                generation: self.snapshot().generation(),
                selection,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn set_audio_processing(
        &self,
        processing: AudioProcessingConfig,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetAudioProcessing {
                generation: self.snapshot().generation(),
                processing,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn set_local_key(
        &self,
        key_index: u8,
        key_base64: impl Into<String>,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetLocalKey {
                generation: self.snapshot().generation(),
                key_index,
                key_base64: Zeroizing::new(key_base64.into()),
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn set_remote_key(
        &self,
        user_id: String,
        identity_hints: Vec<String>,
        key_index: u8,
        sent_ts: u64,
        key_base64: impl Into<String>,
    ) -> Result<bool, MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetRemoteKey {
                user_id,
                generation: self.snapshot().generation(),
                identity_hints,
                key_index,
                sent_ts,
                key_base64: Zeroizing::new(key_base64.into()),
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn retain_remote_key_identities(
        &self,
        active: std::collections::HashMap<String, std::collections::HashSet<String>>,
    ) -> Result<(), MediaSessionError> {
        let (reply, result) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::RetainRemoteKeys {
                generation: self.snapshot().generation(),
                active,
                reply,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;
        result
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    /// Publish one pre-encoded screen-share source on the actor-owned LiveKit room.
    pub async fn publish_screen_share(
        &self,
        source: LiveKitEncodedVideoSource,
        codec: VideoCodec,
        target_bitrate_bps: u64,
        max_fps: u16,
        stream: String,
    ) -> Result<String, MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::PublishScreenShare {
                generation: self.snapshot().generation(),
                source,
                codec,
                target_bitrate_bps,
                max_fps,
                stream,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(crate) async fn publish_screen_share_audio(
        &self,
        source: LiveKitScreenAudioSource,
        stream: String,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::PublishScreenShareAudio {
                generation: self.snapshot().generation(),
                source,
                stream,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    /// Remove only the active screen-share audio track while preserving live screen-share video.
    pub(crate) async fn unpublish_screen_share_audio(&self) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::UnpublishScreenShareAudio {
                generation: self.snapshot().generation(),
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    /// Remove the active screen-share publication without affecting room voice.
    pub async fn unpublish_screen_share(&self) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::UnpublishScreenShare {
                generation: self.snapshot().generation(),
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub async fn update_screen_share_runtime(
        &self,
        runtime: Option<ScreenShareRuntimeSnapshot>,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::UpdateScreenShareRuntime {
                generation: self.snapshot().generation(),
                runtime: runtime.map(Box::new),
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn attach_subscriber_room(
        &self,
        request: SubscriberRoomConnectRequest,
    ) -> Result<(), MediaSessionError> {
        if request.focus_key.is_empty()
            || request.url.is_empty()
            || request.access_token.is_empty()
            || request.expected_local_identity.is_empty()
        {
            return Err(MediaSessionError::InvalidConnectRequest(
                "incomplete subscriber room connect request",
            ));
        }

        let generation = self.snapshot().generation();
        let (prep_tx, prep_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::PrepareSubscriberRoom {
                generation,
                focus_key: request.focus_key.clone(),
                reply: prep_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;
        let encryption = prep_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)??;

        let options = livekit_room_options_from_encryption(encryption);
        let connect_result = tokio::select! {
            biased;
            () = self.inner.cancellation.cancelled() => {
                let _ = self.detach_subscriber_room(request.focus_key.clone()).await;
                return Err(MediaSessionError::ActorUnavailable);
            }
            result = Room::connect(&request.url, &request.access_token, options) => result,
        };
        let (room, events) = match connect_result {
            Ok(connected) => connected,
            Err(error) => {
                let _ = self.detach_subscriber_room(request.focus_key.clone()).await;
                return Err(MediaSessionError::ConnectFailed(error.to_string()));
            }
        };

        let actual_identity = room.local_participant().identity();
        if actual_identity.as_str() != request.expected_local_identity.as_ref() {
            let _ = room.close().await;
            let _ = self.detach_subscriber_room(request.focus_key.clone()).await;
            return Err(MediaSessionError::LocalIdentityMismatch {
                expected: request.expected_local_identity.into(),
                actual: actual_identity.to_string(),
            });
        }

        let room = Arc::new(room);
        let (commit_tx, commit_rx) = oneshot::channel();
        if self
            .inner
            .command_tx
            .send(MediaSessionCommand::CommitSubscriberRoom {
                generation,
                focus_key: request.focus_key.clone(),
                room: room.clone(),
                events,
                reply: commit_tx,
            })
            .await
            .is_err()
        {
            let _ = room.close().await;
            return Err(MediaSessionError::ActorUnavailable);
        }

        match commit_rx.await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => {
                let _ = room.close().await;
                Err(error)
            }
            Err(_) => {
                let _ = room.close().await;
                Err(MediaSessionError::ActorUnavailable)
            }
        }
    }

    pub(super) async fn detach_subscriber_room(
        &self,
        focus_key: String,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::DetachSubscriberRoom {
                generation: self.snapshot().generation(),
                focus_key,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn attached_subscriber_keys(&self) -> Result<Vec<String>, MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::ListSubscriberKeys {
                generation: self.snapshot().generation(),
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn set_remote_participant_muted(
        &self,
        user_id: String,
        muted: bool,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetRemoteParticipantMuted {
                generation: self.snapshot().generation(),
                user_id,
                muted,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn set_remote_capture_audio_muted(
        &self,
        user_id: String,
        muted: bool,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::SetRemoteCaptureAudioMuted {
                generation: self.snapshot().generation(),
                user_id,
                muted,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    pub(super) async fn update_participant_identity_aliases(
        &self,
        aliases: HashMap<String, String>,
        identity_user_ids: HashMap<String, String>,
    ) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(MediaSessionCommand::UpdateParticipantIdentityAliases {
                generation: self.snapshot().generation(),
                aliases,
                identity_user_ids,
                reply: reply_tx,
            })
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?;

        reply_rx
            .await
            .map_err(|_| MediaSessionError::ActorUnavailable)?
    }

    /// Close the room and await actor termination. Repeated calls are safe.
    pub async fn shutdown(&self) -> Result<(), MediaSessionError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        let command_result = if self
            .inner
            .command_tx
            .send(MediaSessionCommand::Shutdown {
                generation: self.snapshot().generation(),
                reply: reply_tx,
            })
            .await
            .is_ok()
        {
            reply_rx
                .await
                .map_err(|_| MediaSessionError::ActorUnavailable)?
        } else if self.snapshot().lifecycle() == MediaSessionLifecycle::Closed {
            Ok(())
        } else {
            Err(MediaSessionError::ActorUnavailable)
        };

        let task_result = self.await_task().await;
        command_result.and(task_result)
    }

    fn spawn_connecting(
        request: MediaSessionConnectRequest,
    ) -> (Self, oneshot::Receiver<Result<(), MediaSessionError>>) {
        let initial_snapshot = MediaSessionSnapshot::new(
            request.session_id.clone(),
            request.generation,
            0,
            MediaSessionLifecycle::Connecting,
        )
        .with_audio(request.audio.clone());
        let (snapshot_tx, snapshot_rx) = watch::channel(initial_snapshot.clone());
        let (command_tx, command_rx) = mpsc::channel(COMMAND_CAPACITY);
        let (soundboard_tx, soundboard_rx) = mpsc::channel(SOUNDBOARD_INBOUND_CAPACITY);
        let (ready_tx, ready_rx) = oneshot::channel();
        let cancellation = CancellationToken::new();
        let actor_cancellation = cancellation.clone();
        let task = tokio::spawn(connect_and_run_media_session_actor(
            request,
            command_tx.clone(),
            command_rx,
            soundboard_tx,
            actor_cancellation,
            SessionStatePublisher::new(snapshot_tx, initial_snapshot),
            ready_tx,
        ));

        let handle = Self {
            inner: Arc::new(MediaSessionHandleInner {
                command_tx,
                snapshot_rx,
                soundboard_rx: std::sync::Mutex::new(Some(soundboard_rx)),
                cancellation,
                task: Mutex::new(Some(task)),
            }),
        };

        (handle, ready_rx)
    }

    #[cfg(test)]
    pub(super) fn connected_for_test(session_id: &str) -> (Self, mpsc::UnboundedSender<RoomEvent>) {
        use std::sync::atomic::{AtomicBool, AtomicI32, AtomicUsize};

        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let handle = Self::spawn_connected_for_test(
            MediaSessionId::new(session_id).expect("valid test session ID"),
            SessionGeneration::INITIAL,
            "local-device".into(),
            RoomDriver::Test {
                close_count: Arc::new(AtomicUsize::new(0)),
                local_cryptor_key_index: Arc::new(AtomicI32::new(-1)),
                connection_stats: VoiceConnectionStats::default(),
                connection_stats_gate: None,
                on_policy_applied: None,
                can_publish_data: Arc::new(AtomicBool::new(true)),
                published_data: Arc::new(std::sync::Mutex::new(Vec::new())),
                data_publish_gate: None,
                compat_audio_log: Arc::new(std::sync::Mutex::new(Vec::new())),
                screen_share_log: None,
                local_identity_override: None,
            },
            events_rx,
            MatrixRtcE2eeKeyProvider::new(),
            SessionAudioDriver::Test {
                microphone_muted: Arc::new(AtomicBool::new(false)),
                microphone_transmission_enabled: Arc::new(AtomicBool::new(true)),
            },
        );
        (handle, events_tx)
    }

    #[cfg(test)]
    pub(super) async fn abort_for_test(&self) {
        self.inner
            .task
            .lock()
            .await
            .as_ref()
            .expect("actor task")
            .abort();
    }

    #[cfg(test)]
    #[allow(
        clippy::type_complexity,
        reason = "test fixture helper returns media session handle alongside event sender and shared inspection logs"
    )]
    pub(super) fn spawn_connected_soundboard_test_with_publish_data(
        session_id: &str,
        can_publish_data: bool,
    ) -> (
        Self,
        mpsc::UnboundedSender<RoomEvent>,
        Arc<std::sync::Mutex<Vec<(Option<String>, Vec<u8>, bool)>>>,
        Arc<std::sync::Mutex<Vec<TestCompatAudioEvent>>>,
    ) {
        let published_data = Arc::new(std::sync::Mutex::new(Vec::new()));
        let compat_audio_log = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let handle = Self::spawn_connected_for_test(
            MediaSessionId::new(session_id).expect("valid test session id"),
            SessionGeneration::INITIAL,
            "local-device".into(),
            RoomDriver::Test {
                close_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                local_cryptor_key_index: Arc::new(std::sync::atomic::AtomicI32::new(-1)),
                connection_stats: VoiceConnectionStats::default(),
                connection_stats_gate: None,
                on_policy_applied: None,
                can_publish_data: Arc::new(std::sync::atomic::AtomicBool::new(can_publish_data)),
                published_data: published_data.clone(),
                data_publish_gate: None,
                compat_audio_log: compat_audio_log.clone(),
                screen_share_log: None,
                local_identity_override: None,
            },
            event_rx,
            MatrixRtcE2eeKeyProvider::new(),
            SessionAudioDriver::Test {
                microphone_muted: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                microphone_transmission_enabled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            },
        );
        (handle, event_tx, published_data, compat_audio_log)
    }

    #[cfg(test)]
    pub(super) fn spawn_connected_screen_share_test(
        session_id: &str,
    ) -> (Self, mpsc::UnboundedSender<RoomEvent>, TestScreenShareLog) {
        let screen_share_log = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let handle = Self::spawn_connected_for_test(
            MediaSessionId::new(session_id).expect("valid test session id"),
            SessionGeneration::INITIAL,
            "local-device".into(),
            RoomDriver::Test {
                close_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                local_cryptor_key_index: Arc::new(std::sync::atomic::AtomicI32::new(-1)),
                connection_stats: VoiceConnectionStats::default(),
                connection_stats_gate: None,
                on_policy_applied: None,
                can_publish_data: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                published_data: Arc::new(std::sync::Mutex::new(Vec::new())),
                data_publish_gate: None,
                compat_audio_log: Arc::new(std::sync::Mutex::new(Vec::new())),
                screen_share_log: Some(screen_share_log.clone()),
                local_identity_override: None,
            },
            event_rx,
            MatrixRtcE2eeKeyProvider::new(),
            SessionAudioDriver::Test {
                microphone_muted: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                microphone_transmission_enabled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            },
        );
        (handle, event_tx, screen_share_log)
    }

    #[cfg(test)]
    #[allow(
        clippy::type_complexity,
        reason = "test fixture helper returns media session handle alongside event sender and shared inspection logs"
    )]
    pub(super) fn spawn_connected_soundboard_test(
        session_id: &str,
    ) -> (
        Self,
        mpsc::UnboundedSender<RoomEvent>,
        Arc<std::sync::Mutex<Vec<(Option<String>, Vec<u8>, bool)>>>,
        Arc<std::sync::Mutex<Vec<TestCompatAudioEvent>>>,
    ) {
        Self::spawn_connected_soundboard_test_with_publish_data(session_id, true)
    }

    #[cfg(test)]
    fn spawn_connected_for_test(
        session_id: MediaSessionId,
        generation: SessionGeneration,
        local_identity: Box<str>,
        room: RoomDriver,
        events: mpsc::UnboundedReceiver<RoomEvent>,
        key_provider: MatrixRtcE2eeKeyProvider,
        audio: SessionAudioDriver,
    ) -> Self {
        let initial_can_publish_data = room.can_publish_data();
        let initial_snapshot =
            MediaSessionSnapshot::new(session_id, generation, 0, MediaSessionLifecycle::Joined)
                .with_can_publish_data(initial_can_publish_data);
        let (snapshot_tx, snapshot_rx) = watch::channel(initial_snapshot.clone());
        let (command_tx, command_rx) = mpsc::channel(COMMAND_CAPACITY);
        let (soundboard_tx, soundboard_rx) = mpsc::channel(SOUNDBOARD_INBOUND_CAPACITY);
        let cancellation = CancellationToken::new();
        let actor_cancellation = cancellation.clone();
        let (subscriber_events_tx, subscriber_events_rx) = mpsc::unbounded_channel();
        let mut video = SessionVideoDriver::default();
        video.remote.set_require_e2ee(true);
        let task = tokio::spawn(
            MediaSessionActor {
                room,
                events,
                subscribers: HashMap::new(),
                subscriber_events_tx,
                subscriber_events_rx,
                command_tx: command_tx.clone(),
                commands: command_rx,
                soundboard_tx,
                cancellation: actor_cancellation,
                state: SessionStatePublisher::new(snapshot_tx, initial_snapshot),
                local_identity,
                participant_identity_aliases: HashMap::new(),
                identity_user_ids: HashMap::new(),
                key_provider: Some(key_provider),
                audio,
                microphone_transmission_revision: 0,
                video,
                soundboard_compat: CompatSoundboardAudioDriver::default(),
            }
            .run(),
        );

        Self {
            inner: Arc::new(MediaSessionHandleInner {
                command_tx,
                snapshot_rx,
                soundboard_rx: std::sync::Mutex::new(Some(soundboard_rx)),
                cancellation,
                task: Mutex::new(Some(task)),
            }),
        }
    }

    async fn await_task(&self) -> Result<(), MediaSessionError> {
        let task = self.inner.task.lock().await.take();
        if let Some(task) = task {
            task.await
                .map_err(|error| MediaSessionError::ActorTaskFailed(error.to_string()))?;
        }

        Ok(())
    }
}

async fn connect_and_run_media_session_actor(
    request: MediaSessionConnectRequest,
    command_tx: mpsc::Sender<MediaSessionCommand>,
    commands: mpsc::Receiver<MediaSessionCommand>,
    soundboard_tx: mpsc::Sender<IncomingSoundboardPacket>,
    cancellation: CancellationToken,
    mut state: SessionStatePublisher,
    ready: oneshot::Sender<Result<(), MediaSessionError>>,
) {
    #[cfg(target_os = "linux")]
    super::remote_video_decoder::install();
    #[cfg(target_os = "windows")]
    super::remote_video_decoder_windows::install();
    let key_provider = match &request.encryption {
        MediaSessionEncryption::Disabled => None,
        MediaSessionEncryption::MatrixRtc {
            initial_key_index,
            initial_key_base64,
        } => {
            let mut provider = MatrixRtcE2eeKeyProvider::new();
            if let Err(error) = provider.set_local_key(
                &request.expected_local_identity,
                *initial_key_index,
                initial_key_base64,
            ) {
                state.transition(MediaSessionLifecycle::Failed);
                let _ = ready.send(Err(MediaSessionError::EncryptionKey(error.to_string())));
                return;
            }
            Some(provider)
        }
    };

    if let Err(error) = super::livekit_network::install() {
        state.transition(MediaSessionLifecycle::Failed);
        let _ = ready.send(Err(MediaSessionError::ConnectFailed(error.to_string())));
        return;
    }
    let options = livekit_room_options(key_provider.as_ref());
    let (room, events) = match Room::connect(&request.url, &request.access_token, options).await {
        Ok(connected) => connected,
        Err(error) => {
            state.transition(MediaSessionLifecycle::Failed);
            let _ = ready.send(Err(MediaSessionError::ConnectFailed(error.to_string())));
            return;
        }
    };

    let actual_identity = room.local_participant().identity();
    if actual_identity.as_str() != request.expected_local_identity.as_ref() {
        let driver = RoomDriver::LiveKit(Arc::new(room));
        let _ = driver.close().await;
        state.transition(MediaSessionLifecycle::Failed);
        let _ = ready.send(Err(MediaSessionError::LocalIdentityMismatch {
            expected: request.expected_local_identity.into(),
            actual: actual_identity.to_string(),
        }));
        return;
    }

    let audio = match LiveKitPlatformAudio::start(
        &room,
        &request.audio,
        request.microphone_transmission_enabled,
    )
    .await
    {
        Ok(audio) => audio,
        Err(error) => {
            let driver = RoomDriver::LiveKit(Arc::new(room));
            let _ = driver.close().await;
            state.transition(MediaSessionLifecycle::Failed);
            let _ = ready.send(Err(media_audio_error(error)));
            return;
        }
    };

    let room = RoomDriver::LiveKit(Arc::new(room));
    let mut video = SessionVideoDriver::default();
    video.remote.set_require_e2ee(key_provider.is_some());
    let initial_identity_user_ids = request.initial_identity_user_ids;
    video.remote.set_initial_remote_audio_mute_state(
        request.initial_muted_remote_user_ids,
        request.initial_muted_remote_capture_audio_user_ids,
        initial_identity_user_ids.clone(),
    );
    room.apply_remote_subscription_policy(&video, request.audio.deafened());
    let participants = match room.project_participants() {
        Ok(Some(participants)) => participants,
        Ok(None) => Vec::new(),
        Err(error) => {
            let _ = room.close().await;
            state.transition(MediaSessionLifecycle::Failed);
            let _ = ready.send(Err(error));
            return;
        }
    };
    state.update_can_publish_data(room.can_publish_data());
    state.update_room_state(audio.devices().clone(), participants);

    state.transition(MediaSessionLifecycle::Joined);
    if ready.send(Ok(())).is_err() {
        state.transition(MediaSessionLifecycle::Closing);
        if room.close().await.is_err() {
            state.transition(MediaSessionLifecycle::Failed);
        } else {
            state.transition(MediaSessionLifecycle::Closed);
        }
        return;
    }

    let (subscriber_events_tx, subscriber_events_rx) = mpsc::unbounded_channel();
    MediaSessionActor {
        room,
        events,
        subscribers: HashMap::new(),
        subscriber_events_tx,
        subscriber_events_rx,
        command_tx,
        commands,
        soundboard_tx,
        cancellation,
        state,
        local_identity: request.expected_local_identity,
        participant_identity_aliases: request.initial_participant_identity_aliases,
        identity_user_ids: initial_identity_user_ids,
        key_provider,
        audio: SessionAudioDriver::LiveKit(audio),
        microphone_transmission_revision: request.microphone_transmission_revision,
        video,
        soundboard_compat: CompatSoundboardAudioDriver::default(),
    }
    .run()
    .await;
}

enum MediaSessionCommand {
    SetMicrophoneMuted {
        generation: SessionGeneration,
        muted: bool,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    SetMicrophoneTransmissionEnabled {
        generation: SessionGeneration,
        enabled: bool,
        revision: u64,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    SetDeafened {
        generation: SessionGeneration,
        deafened: bool,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    SetRemoteVideoWatched {
        generation: SessionGeneration,
        participant_identity: String,
        track_sid: String,
        watched: bool,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    GetVideoStats {
        generation: SessionGeneration,
        participant_identity: String,
        track_sid: String,
        reply: oneshot::Sender<Result<Option<VideoStreamStats>, MediaSessionError>>,
    },
    GetConnectionStats {
        generation: SessionGeneration,
        reply: oneshot::Sender<Result<VoiceConnectionStats, MediaSessionError>>,
    },
    SwitchInputDevice {
        generation: SessionGeneration,
        selection: AudioDeviceSelection,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    SwitchOutputDevice {
        generation: SessionGeneration,
        selection: AudioDeviceSelection,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    SetAudioProcessing {
        generation: SessionGeneration,
        processing: AudioProcessingConfig,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    SetLocalKey {
        generation: SessionGeneration,
        key_index: u8,
        key_base64: Zeroizing<String>,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    RetainRemoteKeys {
        generation: SessionGeneration,
        active: std::collections::HashMap<String, std::collections::HashSet<String>>,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    SetRemoteKey {
        user_id: String,
        generation: SessionGeneration,
        identity_hints: Vec<String>,
        key_index: u8,
        sent_ts: u64,
        key_base64: Zeroizing<String>,
        reply: oneshot::Sender<Result<bool, MediaSessionError>>,
    },
    PublishScreenShare {
        generation: SessionGeneration,
        source: LiveKitEncodedVideoSource,
        codec: VideoCodec,
        target_bitrate_bps: u64,
        max_fps: u16,
        stream: String,
        reply: oneshot::Sender<Result<String, MediaSessionError>>,
    },
    PublishScreenShareAudio {
        generation: SessionGeneration,
        source: LiveKitScreenAudioSource,
        stream: String,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    UnpublishScreenShareAudio {
        generation: SessionGeneration,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    UnpublishScreenShare {
        generation: SessionGeneration,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    UpdateScreenShareRuntime {
        generation: SessionGeneration,
        runtime: Option<Box<ScreenShareRuntimeSnapshot>>,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    PrepareSubscriberRoom {
        generation: SessionGeneration,
        focus_key: String,
        reply: oneshot::Sender<Result<Option<E2eeOptions>, MediaSessionError>>,
    },
    CommitSubscriberRoom {
        generation: SessionGeneration,
        focus_key: String,
        room: Arc<Room>,
        events: mpsc::UnboundedReceiver<RoomEvent>,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    DetachSubscriberRoom {
        generation: SessionGeneration,
        focus_key: String,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    ListSubscriberKeys {
        generation: SessionGeneration,
        reply: oneshot::Sender<Result<Vec<String>, MediaSessionError>>,
    },
    SetRemoteParticipantMuted {
        generation: SessionGeneration,
        user_id: String,
        muted: bool,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    SetRemoteCaptureAudioMuted {
        generation: SessionGeneration,
        user_id: String,
        muted: bool,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    UpdateParticipantIdentityAliases {
        generation: SessionGeneration,
        aliases: HashMap<String, String>,
        identity_user_ids: HashMap<String, String>,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    PublishSoundboardSignal {
        generation: SessionGeneration,
        topic: String,
        payload: Vec<u8>,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    PlaySoundboardCompatAudio {
        generation: SessionGeneration,
        play_id: String,
        pcm_i16: Vec<i16>,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    StopSoundboardCompatAudio {
        generation: SessionGeneration,
        play_id: Option<String>,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
    UnpublishIdleSoundboardCompat {
        generation: SessionGeneration,
        token: u64,
    },
    Shutdown {
        generation: SessionGeneration,
        reply: oneshot::Sender<Result<(), MediaSessionError>>,
    },
}

struct SubscriberRoom {
    room: Arc<Room>,
    forwarder: AbortHandle,
}

enum ActorExit {
    Cancelled,
    Disconnected,
    Failed,
    Shutdown(oneshot::Sender<Result<(), MediaSessionError>>),
}

struct MediaSessionActor {
    room: RoomDriver,
    events: mpsc::UnboundedReceiver<RoomEvent>,
    subscribers: HashMap<String, SubscriberRoom>,
    subscriber_events_tx: mpsc::UnboundedSender<(String, RoomEvent)>,
    subscriber_events_rx: mpsc::UnboundedReceiver<(String, RoomEvent)>,
    command_tx: mpsc::Sender<MediaSessionCommand>,
    commands: mpsc::Receiver<MediaSessionCommand>,
    soundboard_tx: mpsc::Sender<IncomingSoundboardPacket>,
    cancellation: CancellationToken,
    state: SessionStatePublisher,
    local_identity: Box<str>,
    participant_identity_aliases: HashMap<String, String>,
    identity_user_ids: HashMap<String, String>,
    key_provider: Option<MatrixRtcE2eeKeyProvider>,
    audio: SessionAudioDriver,
    microphone_transmission_revision: u64,
    video: SessionVideoDriver,
    soundboard_compat: CompatSoundboardAudioDriver,
}

impl MediaSessionActor {
    async fn run(mut self) {
        let exit = loop {
            tokio::select! {
                biased;
                () = self.cancellation.cancelled() => {
                    self.state.transition(MediaSessionLifecycle::Closing);
                    break ActorExit::Cancelled;
                }
                command = self.commands.recv() => {
                    let Some(command) = command else {
                        self.state.transition(MediaSessionLifecycle::Closing);
                        break ActorExit::Cancelled;
                    };
                    if let Some(exit) = handle_command(command, &mut self).await {
                        break exit;
                    }
                }
                event = self.events.recv() => {
                    let Some(event) = event else {
                        self.state.transition(MediaSessionLifecycle::Failed);
                        break ActorExit::Failed;
                    };
                    if let Some(exit) = handle_room_event(
                        event,
                        &self.local_identity,
                        &self.participant_identity_aliases,
                        &self.identity_user_ids,
                        self.key_provider.as_ref(),
                        &self.room,
                        &self.subscribers,
                        &mut self.audio,
                        &mut self.video,
                        &mut self.soundboard_compat,
                        &mut self.state,
                        &self.soundboard_tx,
                    ) {
                        break exit;
                    }
                }
                Some((focus_key, event)) = self.subscriber_events_rx.recv() => {
                    handle_subscriber_room_event(
                        &focus_key,
                        event,
                        &mut self,
                    ).await;
                }
            }
        };

        self.soundboard_compat.shutdown();
        for (_, subscriber) in self.subscribers.drain() {
            subscriber.forwarder.abort();
            let _ = subscriber.room.close().await;
        }
        let close_result = self.room.close().await;
        match exit {
            ActorExit::Failed => {}
            ActorExit::Disconnected => {
                if close_result.is_err() {
                    self.state.transition(MediaSessionLifecycle::Failed);
                } else {
                    self.state.transition(MediaSessionLifecycle::Closed);
                }
            }
            ActorExit::Cancelled => {
                if close_result.is_err() {
                    self.state.transition(MediaSessionLifecycle::Failed);
                } else {
                    self.state.transition(MediaSessionLifecycle::Closed);
                }
            }
            ActorExit::Shutdown(reply) => {
                if close_result.is_err() {
                    self.state.transition(MediaSessionLifecycle::Failed);
                } else {
                    self.state.transition(MediaSessionLifecycle::Closed);
                }
                let _ = reply.send(close_result);
            }
        }
    }
}

async fn handle_command(
    command: MediaSessionCommand,
    actor: &mut MediaSessionActor,
) -> Option<ActorExit> {
    let MediaSessionActor {
        local_identity,
        participant_identity_aliases,
        identity_user_ids: actor_identity_user_ids,
        key_provider,
        room,
        subscribers,
        subscriber_events_tx,
        command_tx,
        audio,
        microphone_transmission_revision,
        video,
        soundboard_compat,
        state,
        ..
    } = actor;
    match command {
        MediaSessionCommand::SetMicrophoneMuted {
            generation,
            muted,
            reply,
        } => {
            let result = validate_generation(generation, state.snapshot.generation()).map(|()| {
                audio.set_microphone_muted(muted || state.snapshot.audio().deafened());
                state.update_audio(state.snapshot.audio().clone().with_microphone_muted(muted));
            });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SetMicrophoneTransmissionEnabled {
            generation,
            enabled,
            revision,
            reply,
        } => {
            let result = validate_generation(generation, state.snapshot.generation()).map(|()| {
                if revision > *microphone_transmission_revision {
                    audio.set_microphone_transmission_enabled(enabled);
                    *microphone_transmission_revision = revision;
                }
            });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SetDeafened {
            generation,
            deafened,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    audio.set_microphone_muted(
                        deafened || state.snapshot.audio().microphone_muted(),
                    );
                    room.apply_remote_subscription_policy(video, deafened);
                    for subscriber in subscribers.values() {
                        video
                            .remote
                            .apply_room_subscription_policy(&subscriber.room, deafened);
                    }
                    state.update_audio(state.snapshot.audio().clone().with_deafened(deafened));
                    refresh_all_room_participants(
                        room,
                        subscribers,
                        local_identity,
                        participant_identity_aliases,
                        state,
                    )
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SetRemoteVideoWatched {
            generation,
            participant_identity,
            track_sid,
            watched,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    room.set_remote_video_watched_with_subscribers(
                        subscribers,
                        video,
                        &participant_identity,
                        &track_sid,
                        watched,
                        state.snapshot.audio().deafened(),
                    )?;
                    refresh_all_room_participants(
                        room,
                        subscribers,
                        local_identity,
                        participant_identity_aliases,
                        state,
                    )
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::GetVideoStats {
            generation,
            participant_identity,
            track_sid,
            reply,
        } => {
            let source = validate_generation(generation, state.snapshot.generation()).map(|()| {
                video.video_stats_source(local_identity, &participant_identity, &track_sid)
            });
            match source {
                Ok(Some(source)) => {
                    tokio::spawn(async move {
                        let _ = reply.send(source.collect().await);
                    });
                }
                Ok(None) => {
                    let _ = reply.send(Ok(None));
                }
                Err(error) => {
                    let _ = reply.send(Err(error));
                }
            }
            None
        }
        MediaSessionCommand::GetConnectionStats { generation, reply } => {
            let source = validate_generation(generation, state.snapshot.generation())
                .map(|()| room.connection_stats_source());
            match source {
                Ok(source) => {
                    tokio::spawn(async move {
                        let _ = reply.send(source.collect().await);
                    });
                }
                Err(error) => {
                    let _ = reply.send(Err(error));
                }
            }
            None
        }
        MediaSessionCommand::SwitchInputDevice {
            generation,
            selection,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    audio.switch_input_device(&selection)?;
                    state.update_audio(state.snapshot.audio().clone().with_input(selection));
                    Ok(())
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SwitchOutputDevice {
            generation,
            selection,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    audio.switch_output_device(&selection)?;
                    state.update_audio(state.snapshot.audio().clone().with_output(selection));
                    Ok(())
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SetAudioProcessing {
            generation,
            processing,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    audio.set_processing(processing)?;
                    state.update_audio(state.snapshot.audio().clone().with_processing(processing));
                    Ok(())
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SetLocalKey {
            generation,
            key_index,
            key_base64,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    let provider = key_provider
                        .as_mut()
                        .ok_or(MediaSessionError::EncryptionDisabled)?;
                    provider
                        .set_local_key(local_identity, key_index, &key_base64)
                        .map_err(|error| MediaSessionError::EncryptionKey(error.to_string()))?;
                    room.set_local_frame_cryptor_key_index(local_identity, key_index);
                    Ok(())
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::RetainRemoteKeys {
            generation,
            active,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    key_provider
                        .as_mut()
                        .ok_or(MediaSessionError::EncryptionDisabled)?
                        .retain_remote_identities(&active)
                        .map_err(|error| MediaSessionError::EncryptionKey(error.to_string()))
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SetRemoteKey {
            user_id,
            generation,
            identity_hints,
            key_index,
            sent_ts,
            key_base64,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    let install = key_provider
                        .as_mut()
                        .ok_or(MediaSessionError::EncryptionDisabled)?
                        .set_remote_key(&user_id, &identity_hints, key_index, sent_ts, &key_base64)
                        .map_err(|error| MediaSessionError::EncryptionKey(error.to_string()))?;
                    for identity in &install.current_identities {
                        room.set_remote_frame_cryptor_key_index(identity.as_str(), key_index);
                        for subscriber in subscribers.values() {
                            set_room_remote_frame_cryptor_key_index(
                                &subscriber.room,
                                identity.as_str(),
                                key_index,
                            );
                        }
                    }
                    Ok(install.installed)
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::PublishScreenShare {
            generation,
            source,
            codec,
            target_bitrate_bps,
            max_fps,
            stream,
            reply,
        } => {
            let result = match validate_generation(generation, state.snapshot.generation()) {
                Ok(()) => {
                    video
                        .publish_screen_share(
                            room,
                            source,
                            codec,
                            target_bitrate_bps,
                            max_fps,
                            stream,
                        )
                        .await
                }
                Err(error) => Err(error),
            };
            let result = result.and_then(|track_sid| {
                synchronize_local_frame_cryptors(room, local_identity, key_provider.as_ref());
                refresh_all_room_participants(
                    room,
                    subscribers,
                    local_identity,
                    participant_identity_aliases,
                    state,
                )?;
                Ok(track_sid)
            });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::PublishScreenShareAudio {
            generation,
            source,
            stream,
            reply,
        } => {
            let mut result = match validate_generation(generation, state.snapshot.generation()) {
                Ok(()) => video.publish_screen_share_audio(room, source, stream).await,
                Err(error) => Err(error),
            };
            if result.is_ok() {
                synchronize_local_frame_cryptors(room, local_identity, key_provider.as_ref());
                result = refresh_all_room_participants(
                    room,
                    subscribers,
                    local_identity,
                    participant_identity_aliases,
                    state,
                );
            }
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::UnpublishScreenShareAudio { generation, reply } => {
            let mut result = match validate_generation(generation, state.snapshot.generation()) {
                Ok(()) => video.unpublish_screen_share_audio(room).await,
                Err(error) => Err(error),
            };
            if result.is_ok() {
                result = refresh_all_room_participants(
                    room,
                    subscribers,
                    local_identity,
                    participant_identity_aliases,
                    state,
                );
            }
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::UnpublishScreenShare { generation, reply } => {
            let mut result = match validate_generation(generation, state.snapshot.generation()) {
                Ok(()) => video.unpublish_screen_share(room).await,
                Err(error) => Err(error),
            };
            if result.is_ok() {
                state.update_screen_share(None);
                result = refresh_all_room_participants(
                    room,
                    subscribers,
                    local_identity,
                    participant_identity_aliases,
                    state,
                );
            }
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::UpdateScreenShareRuntime {
            generation,
            runtime,
            reply,
        } => {
            let result = validate_generation(generation, state.snapshot.generation()).map(|()| {
                state.update_screen_share(runtime.map(|runtime| *runtime));
            });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::PrepareSubscriberRoom {
            generation,
            focus_key,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    match key_provider.as_mut() {
                        Some(provider) => provider
                            .subscriber_encryption_options(&focus_key)
                            .map(Some)
                            .map_err(|error| MediaSessionError::EncryptionKey(error.to_string())),
                        None => Ok(None),
                    }
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::CommitSubscriberRoom {
            generation,
            focus_key,
            room: sub_room,
            mut events,
            reply,
        } => {
            let result = match validate_generation(generation, state.snapshot.generation()) {
                Ok(()) => {
                    if let Some(previous) = subscribers.remove(&focus_key) {
                        previous.forwarder.abort();
                        let _ = previous.room.close().await;
                    }
                    let deafened = state.snapshot.audio().deafened();
                    video
                        .remote
                        .apply_room_subscription_policy(&sub_room, deafened);
                    for participant in sub_room.remote_participants().into_values() {
                        synchronize_room_remote_frame_cryptors(
                            &sub_room,
                            participant.identity().as_str(),
                            key_provider.as_ref(),
                        );
                    }
                    let tx = subscriber_events_tx.clone();
                    let forward_key = focus_key.clone();
                    let forwarder = tokio::spawn(async move {
                        while let Some(event) = events.recv().await {
                            if tx.send((forward_key.clone(), event)).is_err() {
                                break;
                            }
                        }
                    })
                    .abort_handle();
                    subscribers.insert(
                        focus_key,
                        SubscriberRoom {
                            room: sub_room,
                            forwarder,
                        },
                    );
                    refresh_all_room_participants(
                        room,
                        subscribers,
                        local_identity,
                        participant_identity_aliases,
                        state,
                    )
                }
                Err(error) => Err(error),
            };
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::DetachSubscriberRoom {
            generation,
            focus_key,
            reply,
        } => {
            let result = match validate_generation(generation, state.snapshot.generation()) {
                Ok(()) => {
                    detach_subscriber_room_inner(
                        &focus_key,
                        room,
                        subscribers,
                        key_provider.as_mut(),
                        video,
                        local_identity,
                        participant_identity_aliases,
                        state,
                    )
                    .await
                }
                Err(error) => Err(error),
            };
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::ListSubscriberKeys { generation, reply } => {
            let result = validate_generation(generation, state.snapshot.generation())
                .map(|()| subscribers.keys().cloned().collect());
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SetRemoteParticipantMuted {
            generation,
            user_id,
            muted,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    if !video.remote.set_remote_user_muted(user_id, muted) {
                        return Ok(());
                    }
                    let deafened = state.snapshot.audio().deafened();
                    room.apply_remote_subscription_policy(video, deafened);
                    for subscriber in subscribers.values() {
                        video
                            .remote
                            .apply_room_subscription_policy(&subscriber.room, deafened);
                    }
                    refresh_all_room_participants(
                        room,
                        subscribers,
                        local_identity,
                        participant_identity_aliases,
                        state,
                    )
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::SetRemoteCaptureAudioMuted {
            generation,
            user_id,
            muted,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    if !video.remote.set_remote_capture_audio_muted(user_id, muted) {
                        return Ok(());
                    }
                    let deafened = state.snapshot.audio().deafened();
                    room.apply_remote_subscription_policy(video, deafened);
                    for subscriber in subscribers.values() {
                        video
                            .remote
                            .apply_room_subscription_policy(&subscriber.room, deafened);
                    }
                    refresh_all_room_participants(
                        room,
                        subscribers,
                        local_identity,
                        participant_identity_aliases,
                        state,
                    )
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::UpdateParticipantIdentityAliases {
            generation,
            aliases,
            identity_user_ids,
            reply,
        } => {
            let result =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    let aliases_changed = *participant_identity_aliases != aliases;
                    if aliases_changed {
                        *participant_identity_aliases = aliases;
                    }
                    *actor_identity_user_ids = identity_user_ids.clone();
                    let user_ids_changed = video.remote.set_identity_user_ids(identity_user_ids);
                    if user_ids_changed {
                        let deafened = state.snapshot.audio().deafened();
                        room.apply_remote_subscription_policy(video, deafened);
                        for subscriber in subscribers.values() {
                            video
                                .remote
                                .apply_room_subscription_policy(&subscriber.room, deafened);
                        }
                    }
                    if !aliases_changed && !user_ids_changed {
                        return Ok(());
                    }
                    refresh_all_room_participants(
                        room,
                        subscribers,
                        local_identity,
                        participant_identity_aliases,
                        state,
                    )
                });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::PublishSoundboardSignal {
            generation,
            topic,
            payload,
            reply,
        } => {
            let target =
                validate_generation(generation, state.snapshot.generation()).and_then(|()| {
                    if !state.snapshot.can_publish_data() || !room.can_publish_data() {
                        Err(MediaSessionError::PublishDataDenied)
                    } else {
                        Ok(room.data_publish_target())
                    }
                });
            match target {
                Ok(target) => {
                    tokio::spawn(async move {
                        let result = target
                            .publish(DataPacket {
                                payload,
                                topic: Some(topic),
                                reliable: true,
                                destination_identities: Vec::new(),
                            })
                            .await;
                        let _ = reply.send(result);
                    });
                }
                Err(error) => {
                    let _ = reply.send(Err(error));
                }
            }
            None
        }
        MediaSessionCommand::PlaySoundboardCompatAudio {
            generation,
            play_id,
            pcm_i16,
            reply,
        } => {
            let result = match validate_generation(generation, state.snapshot.generation()) {
                Ok(()) => {
                    soundboard_compat
                        .play(
                            room,
                            local_identity,
                            key_provider.as_ref(),
                            command_tx,
                            generation,
                            play_id,
                            pcm_i16,
                        )
                        .await
                }
                Err(error) => Err(error),
            };
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::StopSoundboardCompatAudio {
            generation,
            play_id,
            reply,
        } => {
            let result = validate_generation(generation, state.snapshot.generation()).map(|()| {
                soundboard_compat.stop(room, command_tx, generation, play_id.as_deref());
            });
            let _ = reply.send(result);
            None
        }
        MediaSessionCommand::UnpublishIdleSoundboardCompat { generation, token } => {
            if validate_generation(generation, state.snapshot.generation()).is_ok() {
                soundboard_compat.unpublish_if_idle(room, token).await;
            }
            None
        }
        MediaSessionCommand::Shutdown { generation, reply } => {
            if let Err(error) = validate_generation(generation, state.snapshot.generation()) {
                let _ = reply.send(Err(error));
                return None;
            }
            state.transition(MediaSessionLifecycle::Closing);
            Some(ActorExit::Shutdown(reply))
        }
    }
}

fn validate_generation(
    command: SessionGeneration,
    active: SessionGeneration,
) -> Result<(), MediaSessionError> {
    if command != active {
        return Err(MediaSessionError::StaleGeneration {
            active: active.get(),
            received: command.get(),
        });
    }

    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "shared soundboard data dispatch validates topic, size, fail-closed E2EE, strict call.member identity, and bounded delivery"
)]
fn dispatch_incoming_soundboard_data(
    source: &str,
    payload: Arc<Vec<u8>>,
    topic: Option<String>,
    sender_identity: Option<String>,
    encryption_type: EncryptionType,
    is_encrypted_session: bool,
    identity_user_ids: &HashMap<String, String>,
    soundboard_tx: &mpsc::Sender<IncomingSoundboardPacket>,
) {
    let Some(topic) = topic else {
        return;
    };
    let max_payload_bytes = if is_soundboard_play_topic(&topic) {
        MAX_PLAY_PACKET_BYTES
    } else if topic == SOUNDBOARD_STOP_TOPIC {
        MAX_STOP_PACKET_BYTES
    } else {
        return;
    };

    if payload.is_empty() || payload.len() > max_payload_bytes {
        tracing::warn!(
            source,
            topic = %topic,
            payload_bytes = payload.len(),
            max_payload_bytes,
            "Dropping empty or oversized soundboard data packet before queueing"
        );
        return;
    }

    if is_encrypted_session && encryption_type == EncryptionType::None {
        tracing::warn!(
            source,
            topic = %topic,
            "Dropping unencrypted soundboard data packet in E2EE room voice session"
        );
        return;
    }

    let Some(sender_identity) = sender_identity else {
        tracing::warn!(
            source,
            topic = %topic,
            "Dropping soundboard data packet without authenticated LiveKit participant"
        );
        return;
    };

    // Strict active `call.member` binding: never fall back to parsing unauthenticated
    // `@user:server:device` strings from LiveKit identities, which would allow an unencrypted
    // peer or rogue SFU to impersonate a non-call moderator.
    let Some(resolved_user_id) = identity_user_ids.get(&sender_identity).cloned() else {
        tracing::warn!(
            source,
            topic = %topic,
            sender_identity = %sender_identity,
            "Dropping soundboard data packet from LiveKit identity not bound to an active call.member"
        );
        return;
    };

    let packet = IncomingSoundboardPacket {
        topic,
        payload,
        sender_identity,
        resolved_user_id,
        encryption_type,
        is_encrypted_session,
        received_at_ms: now_ms(),
    };
    if let Err(error) = soundboard_tx.try_send(packet) {
        tracing::warn!(
            source,
            %error,
            "Dropping incoming soundboard packet because inbound queue is full or closed"
        );
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "room event dispatch updates primary and subscriber-merged actor state"
)]
fn handle_room_event(
    event: RoomEvent,
    local_identity: &str,
    participant_identity_aliases: &HashMap<String, String>,
    identity_user_ids: &HashMap<String, String>,
    key_provider: Option<&MatrixRtcE2eeKeyProvider>,
    room: &RoomDriver,
    subscribers: &HashMap<String, SubscriberRoom>,
    audio: &mut SessionAudioDriver,
    video: &mut SessionVideoDriver,
    soundboard_compat: &mut CompatSoundboardAudioDriver,
    state: &mut SessionStatePublisher,
    soundboard_tx: &mpsc::Sender<IncomingSoundboardPacket>,
) -> Option<ActorExit> {
    let deafened = state.snapshot.audio().deafened();
    let refresh_participants = match event {
        RoomEvent::Connected {
            participants_with_tracks,
        } => {
            for (participant, publications) in participants_with_tracks {
                video.remote.apply_publications_subscription_policy(
                    participant.identity().as_str(),
                    &publications,
                    deafened,
                );
            }
            synchronize_local_frame_cryptors(room, local_identity, key_provider);
            state.update_can_publish_data(room.can_publish_data());
            state.transition(MediaSessionLifecycle::Joined);
            true
        }
        RoomEvent::TrackPublished { participant, .. } => {
            video
                .remote
                .apply_participant_subscription_policy(&participant, deafened);
            true
        }
        RoomEvent::LocalTrackPublished { .. } => {
            synchronize_local_frame_cryptors(room, local_identity, key_provider);
            true
        }
        RoomEvent::LocalTrackRepublished { publication, .. } => {
            if !verify_local_identity(room, local_identity) {
                state.transition(MediaSessionLifecycle::Failed);
                return Some(ActorExit::Failed);
            }
            if publication.name() == SOUNDBOARD_COMPAT_TRACK_NAME {
                soundboard_compat.replace_publication(publication);
            } else if publication.source() == TrackSource::Microphone {
                audio.replace_microphone_publication(publication);
            }
            synchronize_local_frame_cryptors(room, local_identity, key_provider);
            true
        }
        RoomEvent::LocalTrackSubscribed { track } => {
            if track.source() == TrackSource::Screenshare {
                let track_sid = track.sid().to_string();
                tracing::info!(
                    %track_sid,
                    "LiveKit attached a screen-share subscriber; requesting a fresh keyframe"
                );
                video.request_subscription_keyframe();
                video.inspect_sender_after_subscription(track_sid);
            }
            true
        }
        RoomEvent::Reconnecting
        | RoomEvent::ConnectionStateChanged(ConnectionState::Reconnecting) => {
            state.transition(MediaSessionLifecycle::Reconnecting);
            false
        }
        RoomEvent::Reconnected | RoomEvent::ConnectionStateChanged(ConnectionState::Connected) => {
            if !verify_local_identity(room, local_identity) {
                state.transition(MediaSessionLifecycle::Failed);
                return Some(ActorExit::Failed);
            }
            synchronize_local_frame_cryptors(room, local_identity, key_provider);
            state.update_can_publish_data(room.can_publish_data());
            state.transition(MediaSessionLifecycle::Joined);
            true
        }
        RoomEvent::Disconnected { .. }
        | RoomEvent::ConnectionStateChanged(ConnectionState::Disconnected) => {
            return Some(ActorExit::Disconnected);
        }
        RoomEvent::TrackSubscribed {
            track,
            publication,
            participant,
        } => {
            if key_provider.is_some() && publication.encryption_type() == EncryptionType::None {
                tracing::warn!(
                    participant_identity = %participant.identity(),
                    track_sid = %publication.sid(),
                    "rejecting unencrypted remote track in E2EE session"
                );
                track.disable();
                publication.set_subscribed(false);
            } else {
                synchronize_remote_frame_cryptors(
                    room,
                    participant.identity().as_str(),
                    key_provider,
                );
                room.attach_subscribed_remote_video_track(
                    video,
                    participant.identity().as_str(),
                    track,
                    publication.mime_type(),
                );
            }
            true
        }
        RoomEvent::TrackUnsubscribed { track, .. } => {
            video.remote.detach_track(track.sid().as_str());
            true
        }
        RoomEvent::TrackUnpublished {
            publication,
            participant,
        } => {
            video
                .remote
                .remove_publication(participant.identity().as_str(), publication.sid().as_str());
            video
                .remote
                .apply_participant_subscription_policy(&participant, deafened);
            true
        }
        RoomEvent::ParticipantDisconnected(participant) => {
            let identity = participant.identity().to_string();
            if !participant_present_in_subscribers(subscribers, &identity, None) {
                video.remote.remove_participant(&identity);
            }
            true
        }
        RoomEvent::ParticipantPermissionChanged {
            participant,
            permission,
        } => {
            if matches!(participant, Participant::Local(_)) {
                state.update_can_publish_data(
                    permission.as_ref().is_none_or(|perm| perm.can_publish_data),
                );
            }
            true
        }
        RoomEvent::DataReceived {
            payload,
            topic,
            participant,
            encryption_type,
            ..
        } => {
            dispatch_incoming_soundboard_data(
                "primary",
                payload,
                topic,
                participant.map(|p| p.identity().to_string()),
                encryption_type,
                key_provider.is_some(),
                identity_user_ids,
                soundboard_tx,
            );
            false
        }
        RoomEvent::LocalTrackUnpublished { publication, .. } => {
            if publication.name() == SOUNDBOARD_COMPAT_TRACK_NAME {
                soundboard_compat.on_local_track_unpublished(&publication);
            }
            true
        }
        RoomEvent::ParticipantsUpdated { .. } => {
            if !verify_local_identity(room, local_identity) {
                state.transition(MediaSessionLifecycle::Failed);
                return Some(ActorExit::Failed);
            }
            true
        }
        RoomEvent::ParticipantConnected(_)
        | RoomEvent::ParticipantActive(_)
        | RoomEvent::TrackSubscriptionFailed { .. }
        | RoomEvent::TrackMuted { .. }
        | RoomEvent::TrackUnmuted { .. }
        | RoomEvent::ParticipantMetadataChanged { .. }
        | RoomEvent::ParticipantNameChanged { .. }
        | RoomEvent::ParticipantAttributesChanged { .. }
        | RoomEvent::ParticipantEncryptionStatusChanged { .. }
        | RoomEvent::ActiveSpeakersChanged { .. }
        | RoomEvent::ConnectionQualityChanged { .. }
        | RoomEvent::E2eeStateChanged { .. } => true,
        _ => false,
    };

    if refresh_participants
        && refresh_all_room_participants(
            room,
            subscribers,
            local_identity,
            participant_identity_aliases,
            state,
        )
        .is_err()
    {
        state.transition(MediaSessionLifecycle::Failed);
        return Some(ActorExit::Failed);
    }

    None
}

async fn handle_subscriber_room_event(
    focus_key: &str,
    event: RoomEvent,
    actor: &mut MediaSessionActor,
) {
    let Some(sub_room) = actor.subscribers.get(focus_key).map(|s| s.room.clone()) else {
        return;
    };
    let deafened = actor.state.snapshot.audio().deafened();
    let refresh_participants = match event {
        RoomEvent::Connected {
            participants_with_tracks,
        } => {
            for (participant, publications) in participants_with_tracks {
                actor.video.remote.apply_publications_subscription_policy(
                    participant.identity().as_str(),
                    &publications,
                    deafened,
                );
                synchronize_room_remote_frame_cryptors(
                    &sub_room,
                    participant.identity().as_str(),
                    actor.key_provider.as_ref(),
                );
            }
            true
        }
        RoomEvent::TrackPublished { participant, .. } => {
            actor
                .video
                .remote
                .apply_participant_subscription_policy(&participant, deafened);
            true
        }
        RoomEvent::TrackSubscribed {
            track,
            publication,
            participant,
        } => {
            if actor.key_provider.is_some() && publication.encryption_type() == EncryptionType::None
            {
                tracing::warn!(
                    %focus_key,
                    participant_identity = %participant.identity(),
                    track_sid = %publication.sid(),
                    "rejecting unencrypted remote track on subscriber SFU in E2EE session"
                );
                track.disable();
                publication.set_subscribed(false);
            } else {
                synchronize_room_remote_frame_cryptors(
                    &sub_room,
                    participant.identity().as_str(),
                    actor.key_provider.as_ref(),
                );
                actor.video.remote.attach_subscribed_track(
                    participant.identity().as_str(),
                    track,
                    publication.mime_type(),
                );
            }
            true
        }
        RoomEvent::TrackUnsubscribed { track, .. } => {
            actor.video.remote.detach_track(track.sid().as_str());
            true
        }
        RoomEvent::TrackUnpublished {
            publication,
            participant,
        } => {
            actor
                .video
                .remote
                .remove_publication(participant.identity().as_str(), publication.sid().as_str());
            actor
                .video
                .remote
                .apply_participant_subscription_policy(&participant, deafened);
            true
        }
        RoomEvent::ParticipantDisconnected(participant) => {
            let identity = participant.identity().to_string();
            if !participant_present_in_primary(&actor.room, &identity)
                && !participant_present_in_subscribers(
                    &actor.subscribers,
                    &identity,
                    Some(focus_key),
                )
            {
                actor.video.remote.remove_participant(&identity);
            }
            true
        }
        RoomEvent::Disconnected { .. }
        | RoomEvent::ConnectionStateChanged(ConnectionState::Disconnected) => {
            tracing::warn!(
                %focus_key,
                "multi-SFU subscriber room disconnected; detaching subscriber without ending call"
            );
            let _ = detach_subscriber_room_inner(
                focus_key,
                &actor.room,
                &mut actor.subscribers,
                actor.key_provider.as_mut(),
                &mut actor.video,
                &actor.local_identity,
                &actor.participant_identity_aliases,
                &mut actor.state,
            )
            .await;
            return;
        }
        RoomEvent::DataReceived {
            payload,
            topic,
            participant,
            encryption_type,
            ..
        } => {
            dispatch_incoming_soundboard_data(
                focus_key,
                payload,
                topic,
                participant.map(|p| p.identity().to_string()),
                encryption_type,
                actor.key_provider.is_some(),
                &actor.identity_user_ids,
                &actor.soundboard_tx,
            );
            false
        }
        RoomEvent::Reconnected
        | RoomEvent::ConnectionStateChanged(ConnectionState::Connected)
        | RoomEvent::ParticipantConnected(_)
        | RoomEvent::ParticipantActive(_)
        | RoomEvent::TrackSubscriptionFailed { .. }
        | RoomEvent::TrackMuted { .. }
        | RoomEvent::TrackUnmuted { .. }
        | RoomEvent::ParticipantMetadataChanged { .. }
        | RoomEvent::ParticipantNameChanged { .. }
        | RoomEvent::ParticipantAttributesChanged { .. }
        | RoomEvent::ParticipantEncryptionStatusChanged { .. }
        | RoomEvent::ParticipantPermissionChanged { .. }
        | RoomEvent::ActiveSpeakersChanged { .. }
        | RoomEvent::ConnectionQualityChanged { .. }
        | RoomEvent::E2eeStateChanged { .. }
        | RoomEvent::ParticipantsUpdated { .. } => true,
        _ => false,
    };

    if refresh_participants
        && let Err(error) = refresh_all_room_participants(
            &actor.room,
            &actor.subscribers,
            &actor.local_identity,
            &actor.participant_identity_aliases,
            &mut actor.state,
        )
    {
        tracing::warn!(%focus_key, %error, "failed to refresh merged multi-SFU participants");
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "subscriber detach tears down room, E2EE rings, remote video, and merged roster"
)]
async fn detach_subscriber_room_inner(
    focus_key: &str,
    primary_room: &RoomDriver,
    subscribers: &mut HashMap<String, SubscriberRoom>,
    key_provider: Option<&mut MatrixRtcE2eeKeyProvider>,
    video: &mut SessionVideoDriver,
    local_identity: &str,
    participant_identity_aliases: &HashMap<String, String>,
    state: &mut SessionStatePublisher,
) -> Result<(), MediaSessionError> {
    if let Some(subscriber) = subscribers.remove(focus_key) {
        subscriber.forwarder.abort();
        let identities: Vec<String> = subscriber
            .room
            .remote_participants()
            .into_values()
            .map(|p| p.identity().to_string())
            .collect();
        let _ = subscriber.room.close().await;
        for identity in identities {
            if !participant_present_in_primary(primary_room, &identity)
                && !participant_present_in_subscribers(subscribers, &identity, None)
            {
                video.remote.remove_participant(&identity);
            }
        }
    }
    if let Some(provider) = key_provider {
        provider.remove_subscriber_rings(focus_key);
    }
    refresh_all_room_participants(
        primary_room,
        subscribers,
        local_identity,
        participant_identity_aliases,
        state,
    )
}

fn participant_present_in_primary(room: &RoomDriver, identity: &str) -> bool {
    match room {
        RoomDriver::LiveKit(room) => room
            .remote_participants()
            .into_values()
            .any(|participant| participant.identity().as_str() == identity),
        #[cfg(test)]
        RoomDriver::Test { .. } => false,
    }
}

fn participant_present_in_subscribers(
    subscribers: &HashMap<String, SubscriberRoom>,
    identity: &str,
    exclude_focus_key: Option<&str>,
) -> bool {
    subscribers.iter().any(|(key, subscriber)| {
        exclude_focus_key != Some(key.as_str())
            && subscriber
                .room
                .remote_participants()
                .into_values()
                .any(|participant| participant.identity().as_str() == identity)
    })
}

fn verify_local_identity(room: &RoomDriver, expected_local_identity: &str) -> bool {
    let Some(actual) = room.local_identity() else {
        return true;
    };
    if actual != expected_local_identity {
        tracing::error!(
            expected = expected_local_identity,
            actual = %actual,
            "LiveKit SFU mutated local participant identity; failing media session closed"
        );
        return false;
    }
    true
}

fn synchronize_local_frame_cryptors(
    room: &RoomDriver,
    local_identity: &str,
    key_provider: Option<&MatrixRtcE2eeKeyProvider>,
) {
    let Some(key_index) = key_provider.and_then(MatrixRtcE2eeKeyProvider::latest_local_key_index)
    else {
        return;
    };
    room.set_local_frame_cryptor_key_index(local_identity, key_index);
}

fn synchronize_remote_frame_cryptors(
    room: &RoomDriver,
    participant_identity: &str,
    key_provider: Option<&MatrixRtcE2eeKeyProvider>,
) {
    let Some(key_index) =
        key_provider.and_then(|provider| provider.latest_remote_key_index(participant_identity))
    else {
        return;
    };
    room.set_remote_frame_cryptor_key_index(participant_identity, key_index);
}

fn synchronize_room_remote_frame_cryptors(
    room: &Room,
    participant_identity: &str,
    key_provider: Option<&MatrixRtcE2eeKeyProvider>,
) {
    let Some(key_index) =
        key_provider.and_then(|provider| provider.latest_remote_key_index(participant_identity))
    else {
        return;
    };
    set_room_remote_frame_cryptor_key_index(room, participant_identity, key_index);
}

fn set_room_remote_frame_cryptor_key_index(room: &Room, participant_identity: &str, key_index: u8) {
    for ((identity, _), cryptor) in room.e2ee_manager().frame_cryptors() {
        if identity.as_str() == participant_identity {
            cryptor.set_key_index(i32::from(key_index));
        }
    }
}

fn refresh_all_room_participants(
    room: &RoomDriver,
    subscribers: &HashMap<String, SubscriberRoom>,
    local_identity: &str,
    identity_aliases: &HashMap<String, String>,
    state: &mut SessionStatePublisher,
) -> Result<(), MediaSessionError> {
    let Some(primary) = room.project_participants()? else {
        return Ok(());
    };
    if subscribers.is_empty() && identity_aliases.is_empty() {
        state.update_participants(primary);
        return Ok(());
    }
    let mut subscriber_groups = Vec::with_capacity(subscribers.len());
    for subscriber in subscribers.values() {
        subscriber_groups.push(
            project_remote_room_participants(&subscriber.room).map_err(media_room_state_error)?,
        );
    }
    let merged =
        merge_multi_sfu_participants(primary, subscriber_groups, local_identity, identity_aliases);
    state.update_participants(merged);
    Ok(())
}

fn livekit_room_options(key_provider: Option<&MatrixRtcE2eeKeyProvider>) -> RoomOptions {
    livekit_room_options_from_encryption(
        key_provider.map(MatrixRtcE2eeKeyProvider::encryption_options),
    )
}

fn livekit_room_options_from_encryption(encryption: Option<E2eeOptions>) -> RoomOptions {
    let mut options = RoomOptions::default();
    options.auto_subscribe = false;
    options.adaptive_stream = false;
    options.dynacast = false;
    options.encryption = encryption;
    options
}

fn screen_share_publish_options(
    codec: VideoCodec,
    target_bitrate_bps: u64,
    max_fps: u16,
    stream: String,
) -> TrackPublishOptions {
    TrackPublishOptions {
        video_encoding: Some(VideoEncoding {
            max_bitrate: target_bitrate_bps,
            max_framerate: f64::from(max_fps),
        }),
        video_codec: to_livekit_publish_codec(codec),
        video_encoder: VideoEncoderBackend::PreEncoded,
        // The native pre-encoded path currently has one fixed-resolution layer. LiveKit's
        // screen-share default is MaintainResolution, which responds to congestion by asking the
        // external encoder for progressively lower frame rates. We cannot satisfy its preferred
        // spatial adaptation until the native resolution ladder lands, so preserve motion and
        // let the external encoder adapt its bitrate instead.
        degradation_preference: Some(DegradationPreference::MaintainFramerate),
        simulcast: false,
        source: TrackSource::Screenshare,
        stream,
        ..TrackPublishOptions::default()
    }
}

fn screen_share_audio_publish_options(stream: String) -> TrackPublishOptions {
    TrackPublishOptions {
        // Explicit 128 kbps stereo with DTX disabled avoids audible gating on quiet music/games
        // and keeps RTP/RTCP timing continuous for A/V synchronization.
        audio_encoding: Some(options::audio::MUSIC_HIGH_QUALITY_STEREO.encoding),
        dtx: false,
        source: TrackSource::ScreenshareAudio,
        stream,
        ..TrackPublishOptions::default()
    }
}

#[cfg(test)]
type PolicyProbe = Arc<dyn Fn(&NativeRemoteVideoController, bool) + Send + Sync>;

#[cfg(test)]
type PublishedDataLog = Arc<std::sync::Mutex<Vec<(Option<String>, Vec<u8>, bool)>>>;

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum TestCompatAudioEvent {
    Played {
        play_id: String,
        sample_count: usize,
        preempted: bool,
    },
    Stopped {
        play_id: Option<String>,
    },
}

#[cfg(test)]
type CompatAudioLog = Arc<std::sync::Mutex<Vec<TestCompatAudioEvent>>>;

#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TestScreenShareEvent {
    VideoPublished,
    VideoUnpublished,
    AudioPublished,
    AudioUnpublished,
}

#[cfg(test)]
pub(super) type TestScreenShareLog = Arc<std::sync::Mutex<Vec<TestScreenShareEvent>>>;

#[cfg(test)]
#[derive(Clone)]
struct TestDataPublishGate {
    started_tx: Arc<watch::Sender<bool>>,
    release_tx: Arc<watch::Sender<bool>>,
}

#[cfg(test)]
impl Default for TestDataPublishGate {
    fn default() -> Self {
        let (started_tx, _) = watch::channel(false);
        let (release_tx, _) = watch::channel(false);
        Self {
            started_tx: Arc::new(started_tx),
            release_tx: Arc::new(release_tx),
        }
    }
}

#[cfg(test)]
impl TestDataPublishGate {
    async fn enter(&self) {
        let mut release_rx = self.release_tx.subscribe();
        self.started_tx.send_replace(true);
        let _ = release_rx.wait_for(|released| *released).await;
    }

    async fn wait_until_started(&self) {
        let mut started_rx = self.started_tx.subscribe();
        let _ = started_rx.wait_for(|started| *started).await;
    }

    fn release(&self) {
        self.release_tx.send_replace(true);
    }
}

enum DataPublishTarget {
    LiveKit(Arc<Room>),
    #[cfg(test)]
    Test {
        can_publish_data: Arc<std::sync::atomic::AtomicBool>,
        published_data: PublishedDataLog,
        gate: Option<TestDataPublishGate>,
    },
}

impl DataPublishTarget {
    async fn publish(self, packet: DataPacket) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(room) => room
                .local_participant()
                .publish_data(packet)
                .await
                .map_err(|error| MediaSessionError::DataPublish(error.to_string())),
            #[cfg(test)]
            Self::Test {
                can_publish_data,
                published_data,
                gate,
            } => {
                if let Some(gate) = gate {
                    gate.enter().await;
                }
                if !can_publish_data.load(std::sync::atomic::Ordering::SeqCst) {
                    return Err(MediaSessionError::PublishDataDenied);
                }
                published_data
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push((packet.topic, packet.payload, packet.reliable));
                Ok(())
            }
        }
    }
}

enum RoomDriver {
    LiveKit(Arc<Room>),
    #[cfg(test)]
    Test {
        close_count: Arc<std::sync::atomic::AtomicUsize>,
        local_cryptor_key_index: Arc<std::sync::atomic::AtomicI32>,
        connection_stats: VoiceConnectionStats,
        connection_stats_gate: Option<TestConnectionStatsGate>,
        on_policy_applied: Option<PolicyProbe>,
        can_publish_data: Arc<std::sync::atomic::AtomicBool>,
        published_data: PublishedDataLog,
        data_publish_gate: Option<TestDataPublishGate>,
        compat_audio_log: CompatAudioLog,
        screen_share_log: Option<TestScreenShareLog>,
        local_identity_override: Option<Arc<std::sync::Mutex<String>>>,
    },
}

impl RoomDriver {
    fn local_identity(&self) -> Option<String> {
        match self {
            Self::LiveKit(room) => Some(room.local_participant().identity().to_string()),
            #[cfg(test)]
            Self::Test {
                local_identity_override,
                ..
            } => local_identity_override.as_ref().map(|identity| {
                identity
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone()
            }),
        }
    }

    fn can_publish_data(&self) -> bool {
        match self {
            Self::LiveKit(room) => room
                .local_participant()
                .permission()
                .is_none_or(|permission| permission.can_publish_data),
            #[cfg(test)]
            Self::Test {
                can_publish_data, ..
            } => can_publish_data.load(std::sync::atomic::Ordering::SeqCst),
        }
    }

    fn data_publish_target(&self) -> DataPublishTarget {
        match self {
            Self::LiveKit(room) => DataPublishTarget::LiveKit(room.clone()),
            #[cfg(test)]
            Self::Test {
                can_publish_data,
                published_data,
                data_publish_gate,
                ..
            } => DataPublishTarget::Test {
                can_publish_data: can_publish_data.clone(),
                published_data: published_data.clone(),
                gate: data_publish_gate.clone(),
            },
        }
    }

    fn connection_stats_source(&self) -> ConnectionStatsSource {
        match self {
            Self::LiveKit(room) => ConnectionStatsSource::livekit(room.clone()),
            #[cfg(test)]
            Self::Test {
                connection_stats,
                connection_stats_gate,
                ..
            } => ConnectionStatsSource::fixed(*connection_stats, connection_stats_gate.clone()),
        }
    }

    fn project_participants(
        &self,
    ) -> Result<Option<Vec<MediaParticipantSnapshot>>, MediaSessionError> {
        match self {
            Self::LiveKit(room) => project_room_participants(room)
                .map(Some)
                .map_err(media_room_state_error),
            #[cfg(test)]
            Self::Test { .. } => Ok(None),
        }
    }

    fn apply_remote_subscription_policy(&self, video: &SessionVideoDriver, deafened: bool) {
        match self {
            Self::LiveKit(room) => video.remote.apply_room_subscription_policy(room, deafened),
            #[cfg(test)]
            Self::Test {
                on_policy_applied: Some(probe),
                ..
            } => probe(&video.remote, deafened),
            #[cfg(test)]
            Self::Test {
                on_policy_applied: None,
                ..
            } => {}
        }
    }

    fn set_remote_video_watched_with_subscribers(
        &self,
        subscribers: &HashMap<String, SubscriberRoom>,
        video: &mut SessionVideoDriver,
        participant_identity: &str,
        track_sid: &str,
        watched: bool,
        deafened: bool,
    ) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(room) => {
                let rooms = std::iter::once(room.as_ref())
                    .chain(subscribers.values().map(|sub| sub.room.as_ref()));
                video
                    .remote
                    .set_watched_in_rooms(rooms, participant_identity, track_sid, watched, deafened)
                    .map_err(media_remote_video_error)
            }
            #[cfg(test)]
            Self::Test { .. } => Ok(()),
        }
    }

    fn attach_subscribed_remote_video_track(
        &self,
        video: &mut SessionVideoDriver,
        participant_identity: &str,
        track: RemoteTrack,
        mime_type: String,
    ) {
        match self {
            Self::LiveKit(_) => {
                video
                    .remote
                    .attach_subscribed_track(participant_identity, track, mime_type)
            }
            #[cfg(test)]
            Self::Test { .. } => {}
        }
    }

    /// Keep native sender cryptors on the locally selected MatrixRTC key index.
    ///
    /// `livekit-rust` installs participant key material through `KeyProvider`, but changing that
    /// provider does not advance already-created `FrameCryptor`s as the browser SDK's key-provider
    /// event path does.
    fn set_local_frame_cryptor_key_index(&self, local_identity: &str, key_index: u8) {
        match self {
            Self::LiveKit(room) => {
                for ((identity, _), cryptor) in room.e2ee_manager().frame_cryptors() {
                    if identity.as_str() == local_identity {
                        cryptor.set_key_index(i32::from(key_index));
                    }
                }
            }
            #[cfg(test)]
            Self::Test {
                local_cryptor_key_index,
                ..
            } => {
                local_cryptor_key_index
                    .store(i32::from(key_index), std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    /// Mirror the browser SDK's participant-scoped key-provider event for native receivers.
    ///
    /// Key material can arrive before or after a remote track is subscribed. Updating every
    /// cryptor for the participant handles both audio and video without coupling keys to track
    /// publication order.
    fn set_remote_frame_cryptor_key_index(&self, participant_identity: &str, key_index: u8) {
        match self {
            Self::LiveKit(room) => {
                for ((identity, _), cryptor) in room.e2ee_manager().frame_cryptors() {
                    if identity.as_str() == participant_identity {
                        cryptor.set_key_index(i32::from(key_index));
                    }
                }
            }
            #[cfg(test)]
            Self::Test { .. } => {}
        }
    }

    async fn publish_screen_share(
        &self,
        source: &LiveKitEncodedVideoSource,
        codec: VideoCodec,
        target_bitrate_bps: u64,
        max_fps: u16,
        stream: String,
    ) -> Result<Option<LocalTrackPublication>, MediaSessionError> {
        match self {
            Self::LiveKit(room) => {
                let track = source.create_track(SCREEN_SHARE_TRACK_NAME);
                let options =
                    screen_share_publish_options(codec, target_bitrate_bps, max_fps, stream);
                room.local_participant()
                    .publish_track(LocalTrack::Video(track), options)
                    .await
                    .map(Some)
                    .map_err(|error| MediaSessionError::VideoPublish(error.to_string()))
            }
            #[cfg(test)]
            Self::Test { .. } => {
                self.record_test_screen_share_event(TestScreenShareEvent::VideoPublished);
                Ok(None)
            }
        }
    }

    async fn publish_screen_share_audio(
        &self,
        source: &LiveKitScreenAudioSource,
        stream: String,
    ) -> Result<Option<LocalTrackPublication>, MediaSessionError> {
        match self {
            Self::LiveKit(room) => {
                let track = source.create_track(SCREEN_SHARE_AUDIO_TRACK_NAME);
                let options = screen_share_audio_publish_options(stream);
                room.local_participant()
                    .publish_track(LocalTrack::Audio(track), options)
                    .await
                    .map(Some)
                    .map_err(|error| MediaSessionError::AudioPublish(error.to_string()))
            }
            #[cfg(test)]
            Self::Test { .. } => {
                self.record_test_screen_share_event(TestScreenShareEvent::AudioPublished);
                Ok(None)
            }
        }
    }

    async fn unpublish_screen_share(
        &self,
        publication: &LocalTrackPublication,
    ) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(room) => room
                .local_participant()
                .unpublish_track(&publication.sid())
                .await
                .map(|_| ())
                .map_err(|error| MediaSessionError::VideoUnpublish(error.to_string())),
            #[cfg(test)]
            Self::Test { .. } => Ok(()),
        }
    }

    async fn unpublish_screen_share_audio(
        &self,
        publication: &LocalTrackPublication,
    ) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(room) => room
                .local_participant()
                .unpublish_track(&publication.sid())
                .await
                .map(|_| ())
                .map_err(|error| MediaSessionError::AudioUnpublish(error.to_string())),
            #[cfg(test)]
            Self::Test { .. } => Ok(()),
        }
    }

    async fn publish_soundboard_compat_audio(
        &self,
        source: &CompatSoundboardAudioSource,
    ) -> Result<Option<LocalTrackPublication>, MediaSessionError> {
        match self {
            Self::LiveKit(room) => {
                let track = source.create_track();
                // Separate Microphone-sourced track under `com.tungstn.soundboard.compat` so
                // legacy Element Call clients subscribe automatically without touching the real
                // microphone track, while Tungstn peers skip this name to avoid double playback.
                let options = TrackPublishOptions {
                    source: TrackSource::Microphone,
                    simulcast: false,
                    ..TrackPublishOptions::default()
                };
                room.local_participant()
                    .publish_track(LocalTrack::Audio(track), options)
                    .await
                    .map(Some)
                    .map_err(|error| MediaSessionError::AudioPublish(error.to_string()))
            }
            #[cfg(test)]
            Self::Test { .. } => Ok(None),
        }
    }

    async fn unpublish_soundboard_compat_audio(
        &self,
        publication: &LocalTrackPublication,
    ) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(room) => room
                .local_participant()
                .unpublish_track(&publication.sid())
                .await
                .map(|_| ())
                .map_err(|error| MediaSessionError::AudioUnpublish(error.to_string())),
            #[cfg(test)]
            Self::Test { .. } => Ok(()),
        }
    }

    #[cfg(test)]
    fn record_test_compat_event(&self, event: TestCompatAudioEvent) {
        if let Self::Test {
            compat_audio_log, ..
        } = self
        {
            compat_audio_log
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(event);
        }
    }

    #[cfg(test)]
    fn record_test_screen_share_event(&self, event: TestScreenShareEvent) {
        if let Self::Test {
            screen_share_log: Some(screen_share_log),
            ..
        } = self
        {
            screen_share_log
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(event);
        }
    }

    async fn close(&self) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(room) => match room.close().await {
                Ok(()) | Err(RoomError::AlreadyClosed) => Ok(()),
                Err(error) => Err(MediaSessionError::CloseFailed(error.to_string())),
            },
            #[cfg(test)]
            Self::Test { close_count, .. } => {
                close_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            }
        }
    }
}

#[derive(Default)]
struct CompatSoundboardAudioDriver {
    source: Option<CompatSoundboardAudioSource>,
    publication: Option<LocalTrackPublication>,
    active_play_id: Option<String>,
    playback_cancel: Option<CancellationToken>,
    playback_task: Option<AbortHandle>,
    idle_unpublish_task: Option<AbortHandle>,
    idle_token: u64,
}

impl CompatSoundboardAudioDriver {
    fn next_idle_token(&mut self) -> u64 {
        self.idle_token = self.idle_token.wrapping_add(1);
        self.idle_token
    }

    fn cancel_active_playback(&mut self) -> bool {
        let had_active = self.active_play_id.take().is_some();
        if let Some(cancel) = self.playback_cancel.take() {
            cancel.cancel();
        }
        if let Some(handle) = self.playback_task.take() {
            handle.abort();
        }
        if let Some(handle) = self.idle_unpublish_task.take() {
            handle.abort();
        }
        if let Some(source) = self.source.as_ref() {
            source.clear_buffer();
        }
        self.next_idle_token();
        had_active
    }

    fn schedule_idle_unpublish(
        &mut self,
        command_tx: &mpsc::Sender<MediaSessionCommand>,
        generation: SessionGeneration,
    ) {
        if self.publication.is_none() {
            return;
        }
        if let Some(handle) = self.idle_unpublish_task.take() {
            handle.abort();
        }
        let token = self.next_idle_token();
        let tx = command_tx.clone();
        let handle = tokio::spawn(async move {
            tokio::time::sleep(SOUNDBOARD_COMPAT_IDLE_UNPUBLISH_DELAY).await;
            let _ = tx
                .send(MediaSessionCommand::UnpublishIdleSoundboardCompat { generation, token })
                .await;
        });
        self.idle_unpublish_task = Some(handle.abort_handle());
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "compat audio playback needs room, E2EE cryptor context, command channel for idle cleanup, play_id, and bounded PCM"
    )]
    async fn play(
        &mut self,
        room: &RoomDriver,
        local_identity: &str,
        key_provider: Option<&MatrixRtcE2eeKeyProvider>,
        command_tx: &mpsc::Sender<MediaSessionCommand>,
        generation: SessionGeneration,
        play_id: String,
        pcm_i16: Vec<i16>,
    ) -> Result<(), MediaSessionError> {
        if pcm_i16.is_empty()
            || pcm_i16.len() > SOUNDBOARD_COMPAT_MAX_PCM_SAMPLES
            || !pcm_i16.len().is_multiple_of(2)
        {
            return Err(MediaSessionError::Audio(
                "invalid soundboard compatibility PCM buffer".to_owned(),
            ));
        }

        let preempted = self.cancel_active_playback();

        #[cfg(test)]
        if matches!(room, RoomDriver::Test { .. }) {
            let sample_count = pcm_i16.len();
            self.active_play_id = Some(play_id.clone());
            room.record_test_compat_event(TestCompatAudioEvent::Played {
                play_id,
                sample_count,
                preempted,
            });
            return Ok(());
        }

        let source = self
            .source
            .get_or_insert_with(CompatSoundboardAudioSource::new)
            .clone();
        if self.publication.is_none() {
            let publication = room.publish_soundboard_compat_audio(&source).await?;
            self.publication = publication;
            synchronize_local_frame_cryptors(room, local_identity, key_provider);
        }

        let frames = prepare_compat_frames(pcm_i16, preempted);
        if frames.is_empty() {
            self.schedule_idle_unpublish(command_tx, generation);
            return Ok(());
        }

        let cancel = CancellationToken::new();
        let task_cancel = cancel.clone();
        let task_source = source;
        let idle_tx = command_tx.clone();
        let idle_token = self.next_idle_token();
        let task_play_id = play_id.clone();

        let handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_millis(10));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            for frame in frames {
                tokio::select! {
                    biased;
                    () = task_cancel.cancelled() => {
                        task_source.clear_buffer();
                        return;
                    }
                    _ = ticker.tick() => {}
                }
                if let Err(error) = task_source.capture_10ms(&frame).await {
                    tracing::warn!(
                        play_id = %task_play_id,
                        %error,
                        "failed to capture soundboard compat audio frame"
                    );
                    break;
                }
            }
            if task_cancel.is_cancelled() {
                task_source.clear_buffer();
                return;
            }
            tokio::select! {
                biased;
                () = task_cancel.cancelled() => {}
                () = tokio::time::sleep(SOUNDBOARD_COMPAT_IDLE_UNPUBLISH_DELAY) => {
                    let _ = idle_tx
                        .send(MediaSessionCommand::UnpublishIdleSoundboardCompat {
                            generation,
                            token: idle_token,
                        })
                        .await;
                }
            }
        });

        self.active_play_id = Some(play_id);
        self.playback_cancel = Some(cancel);
        self.playback_task = Some(handle.abort_handle());
        Ok(())
    }

    fn stop(
        &mut self,
        room: &RoomDriver,
        command_tx: &mpsc::Sender<MediaSessionCommand>,
        generation: SessionGeneration,
        play_id: Option<&str>,
    ) {
        let should_stop = match play_id {
            None => self.active_play_id.is_some() || self.playback_task.is_some(),
            Some(target) => self.active_play_id.as_deref() == Some(target),
        };
        if !should_stop {
            return;
        }
        self.cancel_active_playback();
        #[cfg(test)]
        room.record_test_compat_event(TestCompatAudioEvent::Stopped {
            play_id: play_id.map(str::to_owned),
        });
        #[cfg(not(test))]
        let _ = room;
        self.schedule_idle_unpublish(command_tx, generation);
    }

    async fn unpublish_if_idle(&mut self, room: &RoomDriver, token: u64) {
        if token != self.idle_token {
            return;
        }
        self.active_play_id = None;
        self.playback_cancel = None;
        self.playback_task = None;
        self.idle_unpublish_task = None;
        if let Some(source) = self.source.as_ref() {
            source.clear_buffer();
        }
        if let Some(publication) = self.publication.take()
            && let Err(error) = room.unpublish_soundboard_compat_audio(&publication).await
        {
            tracing::warn!(%error, "failed to unpublish idle soundboard compat audio track");
        }
        self.source = None;
    }

    fn replace_publication(&mut self, publication: LocalTrackPublication) {
        self.publication = Some(publication);
    }

    fn on_local_track_unpublished(&mut self, publication: &LocalTrackPublication) {
        if self
            .publication
            .as_ref()
            .is_some_and(|current| current.sid() == publication.sid())
        {
            self.cancel_active_playback();
            self.publication = None;
        }
    }

    fn shutdown(&mut self) {
        self.cancel_active_playback();
        self.publication = None;
        self.source = None;
    }
}

#[derive(Default)]
struct SessionVideoDriver {
    remote: NativeRemoteVideoController,
    screen_share_active: bool,
    screen_share_audio_active: bool,
    publication: Option<LocalTrackPublication>,
    audio_publication: Option<LocalTrackPublication>,
    source: Option<LiveKitEncodedVideoSource>,
}

impl SessionVideoDriver {
    fn video_stats_source(
        &self,
        local_identity: &str,
        participant_identity: &str,
        track_sid: &str,
    ) -> Option<VideoStatsSource> {
        if participant_identity == local_identity {
            let track = self
                .publication
                .as_ref()
                .filter(|publication| publication.sid().as_str() == track_sid)
                .and_then(LocalTrackPublication::track)?;
            Some(VideoStatsSource::local(track))
        } else {
            self.remote.stats_source(participant_identity, track_sid)
        }
    }

    async fn publish_screen_share(
        &mut self,
        room: &RoomDriver,
        source: LiveKitEncodedVideoSource,
        codec: VideoCodec,
        target_bitrate_bps: u64,
        max_fps: u16,
        stream: String,
    ) -> Result<String, MediaSessionError> {
        if self.screen_share_active {
            return Err(MediaSessionError::ScreenShareAlreadyPublished);
        }
        if target_bitrate_bps == 0 || max_fps == 0 || stream.is_empty() {
            return Err(MediaSessionError::InvalidScreenSharePublishOptions);
        }

        self.publication = room
            .publish_screen_share(&source, codec, target_bitrate_bps, max_fps, stream)
            .await?;
        let track_sid = self
            .publication
            .as_ref()
            .map(|publication| publication.sid().to_string())
            .unwrap_or_else(|| "test-screen-share".to_owned());
        self.source = Some(source);
        self.screen_share_active = true;
        Ok(track_sid)
    }

    async fn unpublish_screen_share(&mut self, room: &RoomDriver) -> Result<(), MediaSessionError> {
        if !self.screen_share_active {
            return Ok(());
        }
        let had_publications = self.audio_publication.is_some() || self.publication.is_some();
        let mut first_error = None;
        if let Some(publication) = self.audio_publication.as_ref() {
            let track_sid = publication.sid().to_string();
            match room.unpublish_screen_share_audio(publication).await {
                Ok(()) => {
                    self.audio_publication = None;
                    self.screen_share_audio_active = false;
                    tracing::info!(%track_sid, "native screen-share audio unpublished");
                }
                Err(error) => first_error = Some(error),
            }
        } else if self.screen_share_audio_active {
            self.screen_share_audio_active = false;
            #[cfg(test)]
            room.record_test_screen_share_event(TestScreenShareEvent::AudioUnpublished);
        }
        if let Some(publication) = self.publication.as_ref() {
            let track_sid = publication.sid().to_string();
            match room.unpublish_screen_share(publication).await {
                Ok(()) => {
                    self.publication = None;
                    self.source = None;
                    tracing::info!(%track_sid, "native screen-share video unpublished");
                }
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        } else {
            self.source = None;
            #[cfg(test)]
            room.record_test_screen_share_event(TestScreenShareEvent::VideoUnpublished);
        }
        self.screen_share_active =
            had_publications && (self.audio_publication.is_some() || self.publication.is_some());
        first_error.map_or(Ok(()), Err)
    }

    async fn publish_screen_share_audio(
        &mut self,
        room: &RoomDriver,
        source: LiveKitScreenAudioSource,
        stream: String,
    ) -> Result<(), MediaSessionError> {
        if !self.screen_share_active
            || self.screen_share_audio_active
            || self.audio_publication.is_some()
            || stream.is_empty()
        {
            return Err(MediaSessionError::InvalidScreenSharePublishOptions);
        }
        self.audio_publication = room.publish_screen_share_audio(&source, stream).await?;
        self.screen_share_audio_active = true;
        Ok(())
    }

    async fn unpublish_screen_share_audio(
        &mut self,
        room: &RoomDriver,
    ) -> Result<(), MediaSessionError> {
        if !self.screen_share_audio_active && self.audio_publication.is_none() {
            return Ok(());
        }
        if let Some(publication) = self.audio_publication.as_ref() {
            let track_sid = publication.sid().to_string();
            room.unpublish_screen_share_audio(publication).await?;
            self.audio_publication = None;
            tracing::info!(%track_sid, "native screen-share audio unpublished");
        } else {
            #[cfg(test)]
            room.record_test_screen_share_event(TestScreenShareEvent::AudioUnpublished);
        }
        self.screen_share_audio_active = false;
        Ok(())
    }

    fn request_subscription_keyframe(&self) {
        if let Some(source) = self.source.as_ref() {
            source.request_subscription_keyframe();
        }
    }

    fn inspect_sender_after_subscription(&self, track_sid: String) {
        let Some(track) = self
            .publication
            .as_ref()
            .and_then(LocalTrackPublication::track)
        else {
            tracing::warn!(%track_sid, "screen-share publication has no local track for sender diagnostics");
            return;
        };

        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let stats = match track.get_stats().await {
                Ok(stats) => stats,
                Err(error) => {
                    tracing::warn!(%track_sid, %error, "could not read screen-share sender statistics");
                    return;
                }
            };
            let mut found = false;
            for stat in stats {
                let RtcStats::OutboundRtp(outbound) = stat else {
                    continue;
                };
                found = true;
                tracing::info!(
                    %track_sid,
                    packets_sent = outbound.sent.packets_sent,
                    bytes_sent = outbound.sent.bytes_sent,
                    frames_encoded = outbound.outbound.frames_encoded,
                    frames_sent = outbound.outbound.frames_sent,
                    key_frames_encoded = outbound.outbound.key_frames_encoded,
                    frames_per_second = outbound.outbound.frames_per_second,
                    active = outbound.outbound.active,
                    encoder = %outbound.outbound.encoder_implementation,
                    "screen-share LiveKit sender statistics after subscriber attachment"
                );
            }
            if !found {
                tracing::warn!(%track_sid, "screen-share sender exposed no outbound RTP statistics after subscriber attachment");
            }
        });
    }
}

enum SessionAudioDriver {
    LiveKit(LiveKitPlatformAudio),
    #[cfg(test)]
    Test {
        microphone_muted: Arc<std::sync::atomic::AtomicBool>,
        microphone_transmission_enabled: Arc<std::sync::atomic::AtomicBool>,
    },
}

impl SessionAudioDriver {
    fn set_microphone_muted(&mut self, muted: bool) {
        match self {
            Self::LiveKit(audio) => audio.set_microphone_muted(muted),
            #[cfg(test)]
            Self::Test {
                microphone_muted, ..
            } => {
                microphone_muted.store(muted, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    fn set_microphone_transmission_enabled(&self, enabled: bool) {
        match self {
            Self::LiveKit(audio) => audio.set_microphone_transmission_enabled(enabled),
            #[cfg(test)]
            Self::Test {
                microphone_transmission_enabled,
                ..
            } => {
                microphone_transmission_enabled.store(enabled, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    fn switch_input_device(
        &self,
        selection: &AudioDeviceSelection,
    ) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(audio) => audio
                .switch_input_device(selection)
                .map_err(media_audio_error),
            #[cfg(test)]
            Self::Test { .. } => Ok(()),
        }
    }

    fn switch_output_device(
        &self,
        selection: &AudioDeviceSelection,
    ) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(audio) => audio
                .switch_output_device(selection)
                .map_err(media_audio_error),
            #[cfg(test)]
            Self::Test { .. } => Ok(()),
        }
    }

    fn set_processing(&self, processing: AudioProcessingConfig) -> Result<(), MediaSessionError> {
        match self {
            Self::LiveKit(audio) => audio.set_processing(processing).map_err(media_audio_error),
            #[cfg(test)]
            Self::Test { .. } => Ok(()),
        }
    }

    fn replace_microphone_publication(&mut self, publication: LocalTrackPublication) {
        match self {
            Self::LiveKit(audio) => audio.replace_microphone_publication(publication),
            #[cfg(test)]
            Self::Test { .. } => {}
        }
    }
}

fn media_audio_error(error: LiveKitAudioError) -> MediaSessionError {
    MediaSessionError::Audio(error.to_string())
}

fn media_room_state_error(error: LiveKitRoomStateError) -> MediaSessionError {
    MediaSessionError::RoomState(error.to_string())
}

fn media_remote_video_error(error: NativeRemoteVideoError) -> MediaSessionError {
    MediaSessionError::RemoteVideo(error.to_string())
}

struct SessionStatePublisher {
    tx: watch::Sender<MediaSessionSnapshot>,
    snapshot: MediaSessionSnapshot,
}

impl SessionStatePublisher {
    fn new(tx: watch::Sender<MediaSessionSnapshot>, snapshot: MediaSessionSnapshot) -> Self {
        Self { tx, snapshot }
    }

    fn transition(&mut self, lifecycle: MediaSessionLifecycle) {
        if self.snapshot.lifecycle() == lifecycle {
            return;
        }

        let snapshot = self.next_snapshot(lifecycle);
        self.publish(snapshot);
    }

    fn update_audio(&mut self, audio: AudioSessionConfig) {
        if self.snapshot.audio() == &audio {
            return;
        }

        let snapshot = self
            .next_snapshot(self.snapshot.lifecycle())
            .with_audio(audio);
        self.publish(snapshot);
    }

    fn update_room_state(
        &mut self,
        audio_devices: AudioDeviceInventory,
        participants: Vec<MediaParticipantSnapshot>,
    ) {
        if self.snapshot.audio_devices() == &audio_devices
            && self.snapshot.participants() == participants
        {
            return;
        }

        let snapshot = self
            .next_snapshot(self.snapshot.lifecycle())
            .with_audio_devices(audio_devices)
            .with_participants(participants);
        self.publish(snapshot);
    }

    fn update_participants(&mut self, participants: Vec<MediaParticipantSnapshot>) {
        if self.snapshot.participants() == participants {
            return;
        }

        let snapshot = self
            .next_snapshot(self.snapshot.lifecycle())
            .with_participants(participants);
        self.publish(snapshot);
    }

    fn update_screen_share(&mut self, screen_share: Option<ScreenShareRuntimeSnapshot>) {
        if self.snapshot.screen_share() == screen_share.as_ref() {
            return;
        }

        let snapshot = self
            .next_snapshot(self.snapshot.lifecycle())
            .with_screen_share(screen_share);
        self.publish(snapshot);
    }

    fn update_can_publish_data(&mut self, can_publish_data: bool) {
        if self.snapshot.can_publish_data() == can_publish_data {
            return;
        }

        let snapshot = self
            .next_snapshot(self.snapshot.lifecycle())
            .with_can_publish_data(can_publish_data);
        self.publish(snapshot);
    }

    fn next_snapshot(&self, lifecycle: MediaSessionLifecycle) -> MediaSessionSnapshot {
        MediaSessionSnapshot::new(
            self.snapshot.session_id().clone(),
            self.snapshot.generation(),
            self.snapshot.revision().saturating_add(1),
            lifecycle,
        )
        .with_audio(self.snapshot.audio().clone())
        .with_audio_devices(self.snapshot.audio_devices().clone())
        .with_participants(self.snapshot.participants().to_vec())
        .with_screen_share(self.snapshot.screen_share().cloned())
        .with_can_publish_data(self.snapshot.can_publish_data())
    }

    fn publish(&mut self, snapshot: MediaSessionSnapshot) {
        self.snapshot = snapshot;
        self.tx.send_replace(self.snapshot.clone());
    }
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum MediaSessionError {
    #[error("invalid native media connect request: {0}")]
    InvalidConnectRequest(&'static str),
    #[error("failed to configure native media encryption: {0}")]
    EncryptionKey(String),
    #[error("native media encryption is disabled for this session")]
    EncryptionDisabled,
    #[error("failed to connect native LiveKit room: {0}")]
    ConnectFailed(String),
    #[error("LiveKit token identity mismatch: expected {expected}, received {actual}")]
    LocalIdentityMismatch { expected: String, actual: String },
    #[error("native media command targeted generation {received}, but {active} is active")]
    StaleGeneration { active: u64, received: u64 },
    #[error("native media actor is unavailable")]
    ActorUnavailable,
    #[error("native media actor task failed: {0}")]
    ActorTaskFailed(String),
    #[error("failed to close native LiveKit room: {0}")]
    CloseFailed(String),
    #[error("native audio operation failed: {0}")]
    Audio(String),
    #[error("a native screen-share publication is already active")]
    ScreenShareAlreadyPublished,
    #[error("invalid native screen-share publication options")]
    InvalidScreenSharePublishOptions,
    #[error("failed to publish native screen share: {0}")]
    VideoPublish(String),
    #[error("failed to unpublish native screen share: {0}")]
    VideoUnpublish(String),
    #[error("failed to read native video statistics: {0}")]
    VideoStats(String),
    #[error("failed to read native voice connection statistics: {0}")]
    ConnectionStats(String),
    #[error("failed to publish native screen-share audio: {0}")]
    AudioPublish(String),
    #[error("failed to unpublish native screen-share audio: {0}")]
    AudioUnpublish(String),
    #[error("native room-state projection failed: {0}")]
    RoomState(String),
    #[error("native remote-video operation failed: {0}")]
    RemoteVideo(String),
    #[error("voice server denied data publishing for this participant")]
    PublishDataDenied,
    #[error("failed to publish native data packet: {0}")]
    DataPublish(String),
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use livekit::{
        options::{self, DegradationPreference, VideoEncoderBackend},
        prelude::{RoomEvent, TrackSource},
    };
    use tokio::sync::{mpsc, watch};
    use tungstn_media::{
        AudioDeviceId, AudioDeviceInfo, AudioDeviceInventory, AudioDeviceKind,
        AudioDeviceSelection, AudioProcessingConfig, MediaConnectionQuality, MediaParticipantId,
        MediaParticipantSnapshot, MediaParticipantState, MediaSessionId, MediaSessionLifecycle,
        MediaSessionSnapshot, ScreenShareCaptureBackend, ScreenShareMemoryPath,
        ScreenShareRuntimeSnapshot, SessionGeneration, VideoAccelerationKind, VideoCodec,
        VideoCodecImplementationId, VideoResolution,
    };

    use super::{
        MatrixRtcE2eeKeyProvider, MediaSessionConnectRequest, MediaSessionError,
        MediaSessionHandle, PolicyProbe, RoomDriver, SessionAudioDriver, SessionStatePublisher,
        TestScreenShareEvent, livekit_room_options, screen_share_audio_publish_options,
        screen_share_publish_options, validate_generation,
    };
    use crate::voip::{
        connection_stats::{TestConnectionStatsGate, VoiceConnectionStats},
        livekit_media::LiveKitEncodedVideoSource,
        livekit_screen_audio::LiveKitScreenAudioSource,
    };

    #[test]
    fn connect_request_debug_output_redacts_credentials_and_keys() {
        let request = MediaSessionConnectRequest::new(
            MediaSessionId::new("session").expect("valid session"),
            SessionGeneration::INITIAL,
            "wss://livekit.example",
            "super-secret-token",
            "local-device",
            0,
            "super-secret-key",
        )
        .expect("valid request");
        let debug = format!("{request:?}");

        assert!(!debug.contains("super-secret-token"));
        assert!(!debug.contains("super-secret-key"));
        assert!(debug.contains("<redacted>"));
    }

    #[test]
    fn room_options_disable_automatic_media_and_enable_e2ee() {
        let key_provider = MatrixRtcE2eeKeyProvider::new();
        let options = livekit_room_options(Some(&key_provider));

        assert!(!options.auto_subscribe);
        assert!(!options.adaptive_stream);
        assert!(!options.dynacast);
        assert!(options.encryption.is_some());

        let unencrypted = livekit_room_options(None);
        assert!(unencrypted.encryption.is_none());
    }

    #[test]
    fn screen_share_publishes_pre_encoded_access_units_without_reencoding() {
        let options =
            screen_share_publish_options(VideoCodec::H264, 12_000_000, 60, "screen".to_owned());

        assert_eq!(options.video_encoder, VideoEncoderBackend::PreEncoded);
        assert_eq!(
            options.degradation_preference,
            Some(DegradationPreference::MaintainFramerate)
        );
        assert_eq!(options.source, TrackSource::Screenshare);
        assert!(!options.simulcast);
        assert_eq!(options.stream, "screen");
        assert_eq!(
            options
                .video_encoding
                .map(|encoding| (encoding.max_bitrate, encoding.max_framerate)),
            Some((12_000_000, 60.0))
        );
    }

    #[test]
    fn screen_share_audio_publishes_high_quality_stereo_without_dtx() {
        let options = screen_share_audio_publish_options("tungstn-screen-share-1".to_owned());

        assert_eq!(options.source, TrackSource::ScreenshareAudio);
        assert_eq!(options.stream, "tungstn-screen-share-1");
        assert!(!options.dtx);
        assert_eq!(
            options.audio_encoding.map(|encoding| encoding.max_bitrate),
            Some(
                options::audio::MUSIC_HIGH_QUALITY_STEREO
                    .encoding
                    .max_bitrate
            )
        );
        assert_eq!(
            options::audio::MUSIC_HIGH_QUALITY_STEREO
                .encoding
                .max_bitrate,
            128_000
        );
    }

    #[test]
    fn stale_session_generations_are_rejected() {
        let active = SessionGeneration::new(2).expect("valid generation");

        assert_eq!(
            validate_generation(SessionGeneration::INITIAL, active),
            Err(MediaSessionError::StaleGeneration {
                active: 2,
                received: 1,
            })
        );
    }

    #[test]
    fn lifecycle_transitions_preserve_portable_room_state() {
        let session_id = MediaSessionId::new("session").expect("valid session ID");
        let initial = MediaSessionSnapshot::new(
            session_id,
            SessionGeneration::INITIAL,
            0,
            MediaSessionLifecycle::Joined,
        );
        let (snapshot_tx, _snapshot_rx) = watch::channel(initial.clone());
        let mut state = SessionStatePublisher::new(snapshot_tx, initial);
        let devices = AudioDeviceInventory::new(
            vec![AudioDeviceInfo::new(
                AudioDeviceId::new("microphone").expect("valid device ID"),
                "Microphone",
                AudioDeviceKind::Input,
            )],
            Vec::new(),
        )
        .expect("valid inventory");
        let participant = MediaParticipantSnapshot::new(
            MediaParticipantId::new("participant").expect("valid participant ID"),
            "@user:example.org:DEVICE",
            "User",
            false,
            MediaParticipantState::Active,
            MediaConnectionQuality::Excellent,
            true,
            true,
            Vec::new(),
        );

        state.update_room_state(devices.clone(), vec![participant.clone()]);
        state.transition(MediaSessionLifecycle::Reconnecting);

        assert_eq!(state.snapshot.revision(), 2);
        assert_eq!(state.snapshot.audio_devices(), &devices);
        assert_eq!(state.snapshot.participants(), &[participant]);
    }

    #[tokio::test]
    async fn actor_tracks_reconnect_and_closes_exactly_once() {
        let (
            handle,
            event_tx,
            close_count,
            _microphone_muted,
            _microphone_transmission_enabled,
            _local_key_index,
        ) = spawn_test_actor();
        let mut snapshots = handle.subscribe();

        event_tx
            .send(RoomEvent::Reconnecting)
            .expect("actor receives reconnect");
        wait_for_lifecycle(&mut snapshots, MediaSessionLifecycle::Reconnecting).await;

        event_tx
            .send(RoomEvent::Reconnected)
            .expect("actor receives reconnected");
        wait_for_lifecycle(&mut snapshots, MediaSessionLifecycle::Joined).await;

        handle.shutdown().await.expect("clean shutdown");
        assert_eq!(handle.snapshot().lifecycle(), MediaSessionLifecycle::Closed);
        assert_eq!(close_count.load(Ordering::SeqCst), 1);

        handle.shutdown().await.expect("idempotent shutdown");
        assert_eq!(close_count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn actor_applies_keys_and_rejects_malformed_material() {
        let (
            handle,
            _event_tx,
            _close_count,
            _microphone_muted,
            _microphone_transmission_enabled,
            local_key_index,
        ) = spawn_test_actor();
        let key = URL_SAFE_NO_PAD.encode(b"key-material");

        handle
            .set_local_key(1, key.clone())
            .await
            .expect("valid local key");
        assert_eq!(local_key_index.load(Ordering::SeqCst), 1);
        assert!(
            handle
                .set_remote_key(
                    "@remote:example.org".into(),
                    vec!["remote-device".to_owned()],
                    1,
                    5,
                    key
                )
                .await
                .expect("valid remote key")
        );
        assert_eq!(
            handle.set_local_key(1, "not base64!").await,
            Err(MediaSessionError::EncryptionKey(
                "MatrixRTC key material is invalid".to_owned()
            ))
        );

        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_owns_audio_controls_and_projects_latest_state() {
        let (
            handle,
            _event_tx,
            _close_count,
            microphone_muted,
            microphone_transmission_enabled,
            _local_key_index,
        ) = spawn_test_actor();
        let input = AudioDeviceSelection::Device(
            AudioDeviceId::new("input-1").expect("valid input device"),
        );
        let output = AudioDeviceSelection::Device(
            AudioDeviceId::new("output-1").expect("valid output device"),
        );
        let processing = AudioProcessingConfig::new(false, true, false);

        handle
            .set_microphone_muted(true)
            .await
            .expect("mute applied");
        let revision_before_gate = handle.snapshot().revision();
        handle
            .set_microphone_transmission_enabled(false, 2)
            .await
            .expect("transmission gate closed");
        handle
            .set_microphone_transmission_enabled(true, 1)
            .await
            .expect("stale transmission update ignored");
        handle
            .set_microphone_transmission_enabled(true, 2)
            .await
            .expect("conflicting duplicate transmission update ignored");
        assert!(!microphone_transmission_enabled.load(Ordering::SeqCst));
        assert_eq!(handle.snapshot().revision(), revision_before_gate);
        handle.set_deafened(true).await.expect("deafen applied");
        handle
            .switch_input_device(input.clone())
            .await
            .expect("input switched");
        handle
            .switch_output_device(output.clone())
            .await
            .expect("output switched");
        handle
            .set_audio_processing(processing)
            .await
            .expect("processing applied");

        let snapshot = handle.snapshot();
        assert!(microphone_muted.load(Ordering::SeqCst));
        assert!(snapshot.audio().microphone_muted());
        assert!(snapshot.audio().deafened());
        assert_eq!(snapshot.audio().input(), &input);
        assert_eq!(snapshot.audio().output(), &output);
        assert_eq!(snapshot.audio().processing(), processing);

        handle.set_deafened(false).await.expect("undeafen applied");
        assert!(microphone_muted.load(Ordering::SeqCst));
        assert!(handle.snapshot().audio().microphone_muted());
        assert!(!handle.snapshot().audio().deafened());

        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_deafen_temporarily_mutes_an_unmuted_microphone() {
        let (
            handle,
            _event_tx,
            _close_count,
            microphone_muted,
            _microphone_transmission_enabled,
            _local_key_index,
        ) = spawn_test_actor();

        handle.set_deafened(true).await.expect("deafen applied");

        assert!(microphone_muted.load(Ordering::SeqCst));
        assert!(!handle.snapshot().audio().microphone_muted());
        assert!(handle.snapshot().audio().deafened());

        handle.set_deafened(false).await.expect("undeafen applied");

        assert!(!microphone_muted.load(Ordering::SeqCst));
        assert!(!handle.snapshot().audio().microphone_muted());
        assert!(!handle.snapshot().audio().deafened());

        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_connection_stats_query_does_not_mutate_structural_state() {
        let (
            handle,
            _event_tx,
            _close_count,
            _microphone_muted,
            _microphone_transmission_enabled,
            _local_key_index,
        ) = spawn_test_actor();
        let snapshot_before = handle.snapshot();

        assert_eq!(
            handle
                .connection_stats()
                .await
                .expect("connection stats collected"),
            VoiceConnectionStats {
                latency_ms: Some(42),
                packet_loss_percent: Some(1.25),
            }
        );
        assert_eq!(handle.snapshot(), snapshot_before);

        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_connection_stats_collection_does_not_block_control_commands() {
        let gate = TestConnectionStatsGate::default();
        let (
            handle,
            _event_tx,
            _close_count,
            _microphone_muted,
            _microphone_transmission_enabled,
            _local_key_index,
        ) = spawn_test_actor_with_connection_stats_gate(Some(gate.clone()));
        let stats_handle = handle.clone();
        let stats_task = tokio::spawn(async move { stats_handle.connection_stats().await });
        gate.wait_until_started().await;

        tokio::time::timeout(Duration::from_secs(1), handle.set_deafened(true))
            .await
            .expect("control command was not blocked by stats collection")
            .expect("deafen applied");
        assert!(handle.snapshot().audio().deafened());

        gate.release();
        assert_eq!(
            stats_task.await.expect("stats task completed"),
            Ok(VoiceConnectionStats {
                latency_ms: Some(42),
                packet_loss_percent: Some(1.25),
            })
        );
        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_owns_one_idempotently_stoppable_screen_share_publication() {
        let (
            handle,
            _event_tx,
            _close_count,
            _microphone_muted,
            _microphone_transmission_enabled,
            _local_key_index,
        ) = spawn_test_actor();
        let source = || {
            LiveKitEncodedVideoSource::new(
                VideoResolution::new(1920, 1080).expect("valid resolution"),
            )
        };

        handle
            .publish_screen_share(
                source(),
                VideoCodec::H264,
                4_000_000,
                60,
                "screen-share-1".to_owned(),
            )
            .await
            .expect("screen share published");
        assert_eq!(
            handle
                .publish_screen_share(
                    source(),
                    VideoCodec::H264,
                    4_000_000,
                    60,
                    "screen-share-2".to_owned(),
                )
                .await,
            Err(MediaSessionError::ScreenShareAlreadyPublished)
        );
        handle
            .publish_screen_share_audio(
                LiveKitScreenAudioSource::new(),
                "screen-share-1".to_owned(),
            )
            .await
            .expect("screen-share audio published");

        handle
            .unpublish_screen_share()
            .await
            .expect("screen share unpublished");
        handle
            .unpublish_screen_share()
            .await
            .expect("repeated unpublish is safe");
        assert_eq!(
            handle
                .publish_screen_share_audio(
                    LiveKitScreenAudioSource::new(),
                    "screen-share-1".to_owned(),
                )
                .await,
            Err(MediaSessionError::InvalidScreenSharePublishOptions)
        );
        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_unpublishes_screen_share_audio_without_stopping_active_video() {
        let (handle, _event_tx, screen_share_log) =
            MediaSessionHandle::spawn_connected_screen_share_test("audio-only-unpublish");
        let resolution = VideoResolution::new(1920, 1080).expect("valid resolution");
        let source = || LiveKitEncodedVideoSource::new(resolution);
        let runtime = ScreenShareRuntimeSnapshot::new(
            ScreenShareCaptureBackend::MacScreenCaptureKit,
            ScreenShareMemoryPath::NativeSurface,
            VideoCodecImplementationId::new("videotoolbox").expect("valid implementation"),
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
            resolution,
            60,
        )
        .expect("valid screen-share runtime");

        handle
            .publish_screen_share(
                source(),
                VideoCodec::H264,
                4_000_000,
                60,
                "tungstn-screen-share-1".to_owned(),
            )
            .await
            .expect("screen share video published");
        handle
            .update_screen_share_runtime(Some(runtime.clone()))
            .await
            .expect("runtime updated");
        handle
            .publish_screen_share_audio(
                LiveKitScreenAudioSource::new(),
                "tungstn-screen-share-1".to_owned(),
            )
            .await
            .expect("screen share audio published");

        handle
            .unpublish_screen_share_audio()
            .await
            .expect("audio-only unpublish succeeds");
        handle
            .unpublish_screen_share_audio()
            .await
            .expect("repeated audio-only unpublish is idempotent");

        // Video publication and runtime snapshot remain intact after audio unpublish.
        assert_eq!(handle.snapshot().screen_share(), Some(&runtime));
        assert_eq!(
            handle
                .publish_screen_share(
                    source(),
                    VideoCodec::H264,
                    4_000_000,
                    60,
                    "tungstn-screen-share-2".to_owned(),
                )
                .await,
            Err(MediaSessionError::ScreenShareAlreadyPublished)
        );
        assert_eq!(
            *screen_share_log.lock().expect("screen-share log"),
            vec![
                TestScreenShareEvent::VideoPublished,
                TestScreenShareEvent::AudioPublished,
                TestScreenShareEvent::AudioUnpublished,
            ]
        );

        handle
            .unpublish_screen_share()
            .await
            .expect("video unpublish succeeds afterward");
        assert!(handle.snapshot().screen_share().is_none());
        assert_eq!(
            *screen_share_log.lock().expect("screen-share log"),
            vec![
                TestScreenShareEvent::VideoPublished,
                TestScreenShareEvent::AudioPublished,
                TestScreenShareEvent::AudioUnpublished,
                TestScreenShareEvent::VideoUnpublished,
            ]
        );
        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_applies_remote_local_mute_and_identity_updates_to_subscription_policy() {
        let observed = Arc::new(std::sync::Mutex::new(Vec::<(bool, bool, bool)>::new()));
        let probe_observed = observed.clone();
        let probe: PolicyProbe = Arc::new(move |controller, deafened| {
            probe_observed.lock().expect("probe lock").push((
                deafened,
                controller.is_participant_audio_muted("hashed-henk-subject"),
                controller.is_participant_audio_muted("@henk:matrix.org:DEV1"),
            ));
        });
        let (
            handle,
            _event_tx,
            _close_count,
            _microphone_muted,
            _microphone_transmission_enabled,
            _local_key_index,
        ) = spawn_test_actor_with_hooks(None, Some(probe));

        handle
            .set_remote_participant_muted("@henk:matrix.org".into(), true)
            .await
            .expect("mute applied");
        // Repeated identical mute state is a no-op and must not re-apply policy.
        handle
            .set_remote_participant_muted("@henk:matrix.org".into(), true)
            .await
            .expect("idempotent mute applied");
        assert_eq!(
            *observed.lock().expect("probe lock"),
            vec![(false, false, true)]
        );

        let mut aliases = HashMap::new();
        aliases.insert(
            "hashed-henk-subject".to_owned(),
            "@henk:matrix.org:DEV1".to_owned(),
        );
        let mut identity_user_ids = HashMap::new();
        identity_user_ids.insert(
            "hashed-henk-subject".to_owned(),
            "@henk:matrix.org".to_owned(),
        );
        handle
            .update_participant_identity_aliases(aliases, identity_user_ids)
            .await
            .expect("identity user IDs updated");
        assert_eq!(
            *observed.lock().expect("probe lock"),
            vec![(false, false, true), (false, true, true)]
        );

        handle.set_deafened(true).await.expect("deafen applied");
        handle.set_deafened(false).await.expect("undeafen applied");
        handle
            .set_remote_participant_muted("@henk:matrix.org".into(), false)
            .await
            .expect("unmute applied");

        assert_eq!(
            *observed.lock().expect("probe lock"),
            vec![
                (false, false, true),
                (false, true, true),
                (true, true, true),
                (false, true, true),
                (false, false, false),
            ]
        );
        handle.shutdown().await.expect("clean shutdown");
    }

    type TestActor = (
        MediaSessionHandle,
        mpsc::UnboundedSender<RoomEvent>,
        Arc<AtomicUsize>,
        Arc<AtomicBool>,
        Arc<AtomicBool>,
        Arc<std::sync::atomic::AtomicI32>,
    );

    fn spawn_test_actor() -> TestActor {
        spawn_test_actor_with_hooks(None, None)
    }

    fn spawn_test_actor_with_connection_stats_gate(
        connection_stats_gate: Option<TestConnectionStatsGate>,
    ) -> TestActor {
        spawn_test_actor_with_hooks(connection_stats_gate, None)
    }

    fn spawn_test_actor_with_hooks(
        connection_stats_gate: Option<TestConnectionStatsGate>,
        on_policy_applied: Option<PolicyProbe>,
    ) -> TestActor {
        let session_id = MediaSessionId::new("local-device").expect("valid session");
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let close_count = Arc::new(AtomicUsize::new(0));
        let microphone_muted = Arc::new(AtomicBool::new(false));
        let microphone_transmission_enabled = Arc::new(AtomicBool::new(true));
        let local_cryptor_key_index = Arc::new(std::sync::atomic::AtomicI32::new(-1));
        let handle = MediaSessionHandle::spawn_connected_for_test(
            session_id,
            SessionGeneration::INITIAL,
            "local-device".into(),
            RoomDriver::Test {
                close_count: close_count.clone(),
                local_cryptor_key_index: local_cryptor_key_index.clone(),
                connection_stats: VoiceConnectionStats {
                    latency_ms: Some(42),
                    packet_loss_percent: Some(1.25),
                },
                connection_stats_gate,
                on_policy_applied,
                can_publish_data: Arc::new(AtomicBool::new(true)),
                published_data: Arc::new(std::sync::Mutex::new(Vec::new())),
                data_publish_gate: None,
                compat_audio_log: Arc::new(std::sync::Mutex::new(Vec::new())),
                screen_share_log: None,
                local_identity_override: None,
            },
            event_rx,
            MatrixRtcE2eeKeyProvider::new(),
            SessionAudioDriver::Test {
                microphone_muted: microphone_muted.clone(),
                microphone_transmission_enabled: microphone_transmission_enabled.clone(),
            },
        );

        (
            handle,
            event_tx,
            close_count,
            microphone_muted,
            microphone_transmission_enabled,
            local_cryptor_key_index,
        )
    }

    #[test]
    fn state_publisher_preserves_can_publish_data_across_updates() {
        let session_id = MediaSessionId::new("session").expect("valid session ID");
        let initial = MediaSessionSnapshot::new(
            session_id,
            SessionGeneration::INITIAL,
            0,
            MediaSessionLifecycle::Joined,
        );
        let (snapshot_tx, _snapshot_rx) = watch::channel(initial.clone());
        let mut state = SessionStatePublisher::new(snapshot_tx, initial);

        assert!(state.snapshot.can_publish_data());
        state.update_can_publish_data(false);
        assert!(!state.snapshot.can_publish_data());
        state.transition(MediaSessionLifecycle::Reconnecting);
        assert!(!state.snapshot.can_publish_data());
        state.update_audio(state.snapshot.audio().clone().with_microphone_muted(true));
        assert!(!state.snapshot.can_publish_data());
        state.update_can_publish_data(true);
        assert!(state.snapshot.can_publish_data());
    }

    #[tokio::test]
    async fn actor_propagates_can_publish_data_and_rejects_publish_when_denied() {
        let session_id = MediaSessionId::new("sb-perm").expect("valid session");
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let can_publish_data = Arc::new(AtomicBool::new(false));
        let published_data = Arc::new(std::sync::Mutex::new(Vec::new()));
        let handle = MediaSessionHandle::spawn_connected_for_test(
            session_id,
            SessionGeneration::INITIAL,
            "local-device".into(),
            RoomDriver::Test {
                close_count: Arc::new(AtomicUsize::new(0)),
                local_cryptor_key_index: Arc::new(std::sync::atomic::AtomicI32::new(-1)),
                connection_stats: VoiceConnectionStats::default(),
                connection_stats_gate: None,
                on_policy_applied: None,
                can_publish_data: can_publish_data.clone(),
                published_data: published_data.clone(),
                data_publish_gate: None,
                compat_audio_log: Arc::new(std::sync::Mutex::new(Vec::new())),
                screen_share_log: None,
                local_identity_override: None,
            },
            event_rx,
            MatrixRtcE2eeKeyProvider::new(),
            SessionAudioDriver::Test {
                microphone_muted: Arc::new(AtomicBool::new(false)),
                microphone_transmission_enabled: Arc::new(AtomicBool::new(true)),
            },
        );

        assert!(!handle.snapshot().can_publish_data());
        assert_eq!(
            handle
                .publish_soundboard_signal(
                    crate::soundboard::SOUNDBOARD_PLAY_TOPIC.to_owned(),
                    br#"{"url":"mxc://example.org/a","shortcode":"horn"}"#.to_vec(),
                )
                .await,
            Err(MediaSessionError::PublishDataDenied)
        );
        assert!(published_data.lock().expect("lock").is_empty());

        // Flipping permission to true and reconnecting refreshes snapshot & enables publishing.
        let mut snapshots = handle.subscribe();
        can_publish_data.store(true, Ordering::SeqCst);
        event_tx
            .send(RoomEvent::Reconnected)
            .expect("send reconnected");
        while !snapshots.borrow().can_publish_data() {
            snapshots.changed().await.expect("actor alive");
        }

        let payload = br#"{"url":"mxc://example.org/a","shortcode":"horn"}"#.to_vec();
        handle
            .publish_soundboard_signal(
                crate::soundboard::SOUNDBOARD_PLAY_TOPIC.to_owned(),
                payload.clone(),
            )
            .await
            .expect("publish succeeds once permitted");
        {
            let recorded = published_data.lock().expect("lock");
            assert_eq!(recorded.len(), 1);
            assert_eq!(
                recorded[0].0.as_deref(),
                Some(crate::soundboard::SOUNDBOARD_PLAY_TOPIC)
            );
            assert_eq!(recorded[0].1, payload);
            assert!(recorded[0].2, "soundboard data packets must be reliable");
        }

        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_drops_incoming_data_received_without_participant() {
        let (handle, event_tx, ..) = spawn_test_actor();
        let mut soundboard_rx = handle
            .take_soundboard_receiver()
            .expect("soundboard receiver should be available once");
        assert!(handle.take_soundboard_receiver().is_none());

        event_tx
            .send(RoomEvent::DataReceived {
                payload: Arc::new(br#"{"url":"mxc://example.org/a","shortcode":"horn"}"#.to_vec()),
                topic: Some(crate::soundboard::SOUNDBOARD_PLAY_TOPIC.to_owned()),
                kind: livekit::DataPacketKind::Reliable,
                participant: None,
                encryption_type: livekit::e2ee::EncryptionType::Gcm,
            })
            .expect("send data event");

        // Synchronize with actor loop by sending a benign command.
        handle
            .set_deafened(false)
            .await
            .expect("actor processed event");
        assert!(soundboard_rx.try_recv().is_err());

        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_soundboard_publish_does_not_block_control_commands_or_shutdown() {
        let gate = super::TestDataPublishGate::default();
        let session_id = MediaSessionId::new("sb-nonblock").expect("valid session");
        let (_event_tx, event_rx) = mpsc::unbounded_channel();
        let published_data = Arc::new(std::sync::Mutex::new(Vec::new()));
        let handle = MediaSessionHandle::spawn_connected_for_test(
            session_id,
            SessionGeneration::INITIAL,
            "local-device".into(),
            RoomDriver::Test {
                close_count: Arc::new(AtomicUsize::new(0)),
                local_cryptor_key_index: Arc::new(std::sync::atomic::AtomicI32::new(-1)),
                connection_stats: VoiceConnectionStats::default(),
                connection_stats_gate: None,
                on_policy_applied: None,
                can_publish_data: Arc::new(AtomicBool::new(true)),
                published_data: published_data.clone(),
                data_publish_gate: Some(gate.clone()),
                compat_audio_log: Arc::new(std::sync::Mutex::new(Vec::new())),
                screen_share_log: None,
                local_identity_override: None,
            },
            event_rx,
            MatrixRtcE2eeKeyProvider::new(),
            SessionAudioDriver::Test {
                microphone_muted: Arc::new(AtomicBool::new(false)),
                microphone_transmission_enabled: Arc::new(AtomicBool::new(true)),
            },
        );

        let publish_handle = handle.clone();
        let publish_task = tokio::spawn(async move {
            publish_handle
                .publish_soundboard_signal(
                    crate::soundboard::SOUNDBOARD_PLAY_TOPIC.to_owned(),
                    br#"{"url":"mxc://example.org/a","shortcode":"horn"}"#.to_vec(),
                )
                .await
        });
        gate.wait_until_started().await;

        // While publish_data is blocked (e.g. awaiting LiveKit reconnection), control commands
        // and actor shutdown MUST complete immediately without stalling behind the publish.
        tokio::time::timeout(Duration::from_secs(1), handle.set_deafened(true))
            .await
            .expect("control command must not block on pending soundboard publish")
            .expect("deafen applied");
        assert!(handle.snapshot().audio().deafened());

        tokio::time::timeout(Duration::from_secs(1), handle.shutdown())
            .await
            .expect("shutdown must not block on pending soundboard publish")
            .expect("clean shutdown");

        gate.release();
        publish_task
            .await
            .expect("publish task finished")
            .expect("released test publish succeeded");
        assert_eq!(published_data.lock().expect("lock").len(), 1);
    }

    #[test]
    fn incoming_soundboard_dispatch_enforces_e2ee_strict_identity_size_cap_and_multi_sfu() {
        use super::{
            MAX_PLAY_PACKET_BYTES, MAX_STOP_PACKET_BYTES, dispatch_incoming_soundboard_data,
        };
        use crate::soundboard::{
            SOUNDBOARD_PLAY_TOPIC, SOUNDBOARD_PLAY_TOPIC_STABLE, SOUNDBOARD_STOP_TOPIC,
        };
        use livekit::e2ee::EncryptionType;

        let (tx, mut rx) = mpsc::channel(4);
        let mut identity_user_ids = HashMap::new();
        identity_user_ids.insert(
            "hashed-remote-subject".to_owned(),
            "@alice:remote.example".to_owned(),
        );
        identity_user_ids.insert(
            "@bob:example.org:DEV1".to_owned(),
            "@bob:example.org".to_owned(),
        );
        let payload = Arc::new(br#"{"url":"mxc://example.org/a","shortcode":"horn"}"#.to_vec());

        // Plaintext in encrypted session is DROPPED for both primary and multi-SFU subscriber.
        for source in ["primary", "https://remote-sfu.example|!room:example.org"] {
            dispatch_incoming_soundboard_data(
                source,
                payload.clone(),
                Some(SOUNDBOARD_PLAY_TOPIC.to_owned()),
                Some("hashed-remote-subject".to_owned()),
                EncryptionType::None,
                true,
                &identity_user_ids,
                &tx,
            );
            assert!(rx.try_recv().is_err(), "plaintext must drop for {source}");
        }

        // Unmapped LiveKit identity (even matching legacy `@user:server:device` syntax) MUST be
        // DROPPED in both encrypted and unencrypted sessions so a peer/SFU cannot spoof a
        // non-call moderator.
        for (encrypted, enc_type) in [(true, EncryptionType::Gcm), (false, EncryptionType::None)] {
            dispatch_incoming_soundboard_data(
                "primary",
                payload.clone(),
                Some(SOUNDBOARD_PLAY_TOPIC.to_owned()),
                Some("@moderator:example.org:SPOOFED".to_owned()),
                enc_type,
                encrypted,
                &identity_user_ids,
                &tx,
            );
            assert!(
                rx.try_recv().is_err(),
                "unmapped identity must drop (encrypted={encrypted})"
            );
        }

        // Empty and oversized play/stop packets are DROPPED before queueing.
        dispatch_incoming_soundboard_data(
            "primary",
            Arc::new(Vec::new()),
            Some(SOUNDBOARD_PLAY_TOPIC.to_owned()),
            Some("hashed-remote-subject".to_owned()),
            EncryptionType::Gcm,
            true,
            &identity_user_ids,
            &tx,
        );
        dispatch_incoming_soundboard_data(
            "primary",
            Arc::new(vec![b'x'; MAX_PLAY_PACKET_BYTES + 1]),
            Some(SOUNDBOARD_PLAY_TOPIC.to_owned()),
            Some("hashed-remote-subject".to_owned()),
            EncryptionType::Gcm,
            true,
            &identity_user_ids,
            &tx,
        );
        dispatch_incoming_soundboard_data(
            "primary",
            Arc::new(vec![b'x'; MAX_STOP_PACKET_BYTES + 1]),
            Some(SOUNDBOARD_STOP_TOPIC.to_owned()),
            Some("hashed-remote-subject".to_owned()),
            EncryptionType::Gcm,
            true,
            &identity_user_ids,
            &tx,
        );
        assert!(rx.try_recv().is_err());

        // Missing participant is DROPPED.
        dispatch_incoming_soundboard_data(
            "https://remote-sfu.example|!room:example.org",
            payload.clone(),
            Some(SOUNDBOARD_PLAY_TOPIC.to_owned()),
            None,
            EncryptionType::Gcm,
            true,
            &identity_user_ids,
            &tx,
        );
        assert!(rx.try_recv().is_err());

        // Unrelated topic is IGNORED.
        dispatch_incoming_soundboard_data(
            "primary",
            payload.clone(),
            Some("other.topic".to_owned()),
            Some("hashed-remote-subject".to_owned()),
            EncryptionType::Gcm,
            true,
            &identity_user_ids,
            &tx,
        );
        assert!(rx.try_recv().is_err());

        // Encrypted packet from secondary multi-SFU subscriber is DELIVERED with resolved user ID.
        dispatch_incoming_soundboard_data(
            "https://remote-sfu.example|!room:example.org",
            payload.clone(),
            Some(SOUNDBOARD_PLAY_TOPIC.to_owned()),
            Some("hashed-remote-subject".to_owned()),
            EncryptionType::Gcm,
            true,
            &identity_user_ids,
            &tx,
        );
        let sub_pkt = rx
            .try_recv()
            .expect("encrypted subscriber packet delivered");
        assert_eq!(sub_pkt.topic, SOUNDBOARD_PLAY_TOPIC);
        assert_eq!(sub_pkt.sender_identity, "hashed-remote-subject");
        assert_eq!(sub_pkt.resolved_user_id, "@alice:remote.example");
        assert_eq!(sub_pkt.encryption_type, EncryptionType::Gcm);
        assert!(sub_pkt.is_encrypted_session);

        // Encrypted stop packet from primary with active call.member identity is DELIVERED.
        let stop_payload = Arc::new(br#"{"all":true}"#.to_vec());
        dispatch_incoming_soundboard_data(
            "primary",
            stop_payload,
            Some(SOUNDBOARD_STOP_TOPIC.to_owned()),
            Some("@bob:example.org:DEV1".to_owned()),
            EncryptionType::Gcm,
            true,
            &identity_user_ids,
            &tx,
        );
        let stop_pkt = rx.try_recv().expect("encrypted stop packet delivered");
        assert_eq!(stop_pkt.topic, SOUNDBOARD_STOP_TOPIC);
        assert_eq!(stop_pkt.resolved_user_id, "@bob:example.org");

        // Plaintext in UNENCRYPTED session passes cleanly for an active call.member identity.
        dispatch_incoming_soundboard_data(
            "primary",
            payload.clone(),
            Some(SOUNDBOARD_PLAY_TOPIC.to_owned()),
            Some("@bob:example.org:DEV1".to_owned()),
            EncryptionType::None,
            false,
            &identity_user_ids,
            &tx,
        );
        let unenc_pkt = rx.try_recv().expect("unencrypted session packet delivered");
        assert_eq!(unenc_pkt.encryption_type, EncryptionType::None);
        assert!(!unenc_pkt.is_encrypted_session);
        assert_eq!(unenc_pkt.resolved_user_id, "@bob:example.org");

        // Stable MSC4577 play topic (`m.soundboard.play`) is accepted alongside unstable topic.
        dispatch_incoming_soundboard_data(
            "primary",
            payload,
            Some(SOUNDBOARD_PLAY_TOPIC_STABLE.to_owned()),
            Some("hashed-remote-subject".to_owned()),
            EncryptionType::Gcm,
            true,
            &identity_user_ids,
            &tx,
        );
        let stable_pkt = rx
            .try_recv()
            .expect("stable m.soundboard.play packet delivered");
        assert_eq!(stable_pkt.topic, SOUNDBOARD_PLAY_TOPIC_STABLE);
        assert_eq!(stable_pkt.resolved_user_id, "@alice:remote.example");
    }

    #[tokio::test]
    async fn actor_soundboard_compat_audio_play_preempt_and_targeted_stop() {
        use super::TestCompatAudioEvent;
        use crate::voip::soundboard_transport::{
            LiveKitSoundboardTransport, SoundboardStopSignal, SoundboardTransport,
        };

        let session_id = MediaSessionId::new("sb-compat").expect("valid session");
        let (_event_tx, event_rx) = mpsc::unbounded_channel();
        let published_data = Arc::new(std::sync::Mutex::new(Vec::new()));
        let compat_audio_log = Arc::new(std::sync::Mutex::new(Vec::new()));
        let handle = MediaSessionHandle::spawn_connected_for_test(
            session_id,
            SessionGeneration::INITIAL,
            "local-device".into(),
            RoomDriver::Test {
                close_count: Arc::new(AtomicUsize::new(0)),
                local_cryptor_key_index: Arc::new(std::sync::atomic::AtomicI32::new(-1)),
                connection_stats: VoiceConnectionStats::default(),
                connection_stats_gate: None,
                on_policy_applied: None,
                can_publish_data: Arc::new(AtomicBool::new(true)),
                published_data: published_data.clone(),
                data_publish_gate: None,
                compat_audio_log: compat_audio_log.clone(),
                screen_share_log: None,
                local_identity_override: None,
            },
            event_rx,
            MatrixRtcE2eeKeyProvider::new(),
            SessionAudioDriver::Test {
                microphone_muted: Arc::new(AtomicBool::new(false)),
                microphone_transmission_enabled: Arc::new(AtomicBool::new(true)),
            },
        );

        let transport = LiveKitSoundboardTransport::new(handle.clone());

        // First compat playback starts cleanly without preemption.
        transport
            .play_compat_audio("play-1", vec![100i16; 1920])
            .await
            .expect("first compat play succeeds");

        // Second compat playback preempts the active one.
        transport
            .play_compat_audio("play-2", vec![200i16; 960])
            .await
            .expect("preempting compat play succeeds");

        // Targeted stop for an older/non-active play_id is a no-op for the active compat stream.
        handle
            .stop_soundboard_compat_audio(Some("play-1".to_owned()))
            .await
            .expect("non-matching targeted stop succeeds");

        // publish_stop for the active play_id stops compat audio AND publishes the data stop packet.
        transport
            .publish_stop(&SoundboardStopSignal::PlayId("play-2".to_owned()))
            .await
            .expect("publish_stop play-2 succeeds");

        // Subsequent play starts cleanly without preemption, and Stop::All stops it.
        transport
            .play_compat_audio("play-3", vec![300i16; 960])
            .await
            .expect("third compat play succeeds");
        transport
            .publish_stop(&SoundboardStopSignal::All)
            .await
            .expect("publish_stop all succeeds");

        let events = compat_audio_log.lock().expect("lock").clone();
        assert_eq!(
            events,
            vec![
                TestCompatAudioEvent::Played {
                    play_id: "play-1".to_owned(),
                    sample_count: 1920,
                    preempted: false,
                },
                TestCompatAudioEvent::Played {
                    play_id: "play-2".to_owned(),
                    sample_count: 960,
                    preempted: true,
                },
                TestCompatAudioEvent::Stopped {
                    play_id: Some("play-2".to_owned()),
                },
                TestCompatAudioEvent::Played {
                    play_id: "play-3".to_owned(),
                    sample_count: 960,
                    preempted: false,
                },
                TestCompatAudioEvent::Stopped { play_id: None },
            ]
        );
        assert_eq!(
            published_data.lock().expect("lock").len(),
            2,
            "both publish_stop calls must emit stop packets"
        );

        handle.shutdown().await.expect("clean shutdown");
    }

    #[tokio::test]
    async fn actor_fails_closed_when_local_identity_mutates_on_reconnect_or_participant_update() {
        for (label, event) in [
            ("reconnected", RoomEvent::Reconnected),
            (
                "connected_state",
                RoomEvent::ConnectionStateChanged(livekit::prelude::ConnectionState::Connected),
            ),
            (
                "participants_updated",
                RoomEvent::ParticipantsUpdated {
                    participants: Vec::new(),
                },
            ),
        ] {
            let session_id = MediaSessionId::new(format!("id-pin-{label}")).expect("valid session");
            let (event_tx, event_rx) = mpsc::unbounded_channel();
            let close_count = Arc::new(AtomicUsize::new(0));
            let local_identity_override =
                Arc::new(std::sync::Mutex::new("local-device".to_owned()));
            let handle = MediaSessionHandle::spawn_connected_for_test(
                session_id,
                SessionGeneration::INITIAL,
                "local-device".into(),
                RoomDriver::Test {
                    close_count: close_count.clone(),
                    local_cryptor_key_index: Arc::new(std::sync::atomic::AtomicI32::new(-1)),
                    connection_stats: VoiceConnectionStats::default(),
                    connection_stats_gate: None,
                    on_policy_applied: None,
                    can_publish_data: Arc::new(AtomicBool::new(true)),
                    published_data: Arc::new(std::sync::Mutex::new(Vec::new())),
                    data_publish_gate: None,
                    compat_audio_log: Arc::new(std::sync::Mutex::new(Vec::new())),
                    screen_share_log: None,
                    local_identity_override: Some(local_identity_override.clone()),
                },
                event_rx,
                MatrixRtcE2eeKeyProvider::new(),
                SessionAudioDriver::Test {
                    microphone_muted: Arc::new(AtomicBool::new(false)),
                    microphone_transmission_enabled: Arc::new(AtomicBool::new(true)),
                },
            );
            let mut snapshots = handle.subscribe();

            // Simulate SFU mutating local participant identity prior to reconnect/update event.
            *local_identity_override.lock().expect("lock") = "spoofed-identity".to_owned();
            event_tx.send(event).expect("actor receives event");

            tokio::time::timeout(
                Duration::from_secs(2),
                wait_for_lifecycle(&mut snapshots, MediaSessionLifecycle::Failed),
            )
            .await
            .unwrap_or_else(|_| panic!("actor must transition to Failed on {label}"));

            handle.await_task().await.expect("actor exited cleanly");
            assert_eq!(
                close_count.load(Ordering::SeqCst),
                1,
                "actor must close room on identity mismatch ({label})"
            );
            assert_eq!(handle.snapshot().lifecycle(), MediaSessionLifecycle::Failed);
        }
    }

    async fn wait_for_lifecycle(
        snapshots: &mut tokio::sync::watch::Receiver<tungstn_media::MediaSessionSnapshot>,
        expected: MediaSessionLifecycle,
    ) {
        while snapshots.borrow().lifecycle() != expected {
            snapshots.changed().await.expect("actor remains alive");
        }
    }
}
