//! Portable media-domain contracts shared by Tungstn's room process and media workers.
//!
//! This crate intentionally has no dependency on LiveKit, Electron, Matrix, or a platform
//! capture API. Platform and transport adapters translate at their respective boundaries.

use std::sync::atomic::{AtomicBool, Ordering};

use bytes::Bytes;
use thiserror::Error;
use tokio::sync::mpsc;

pub mod admission;
mod audio;
#[cfg(feature = "av1-parser")]
pub mod av1;
pub mod codec;
mod room;
mod screen_audio;
pub mod screen_audio_framing;
mod screen_share;
mod session;
mod video;
mod video_stats;

pub use audio::{
    AudioContractError, AudioDeviceId, AudioDeviceInfo, AudioDeviceInventory, AudioDeviceKind,
    AudioDeviceSelection, AudioProcessingConfig, AudioSessionConfig,
};
pub use room::{
    MediaConnectionQuality, MediaParticipantId, MediaParticipantSnapshot, MediaParticipantState,
    MediaPublicationId, MediaPublicationKind, MediaPublicationSnapshot, MediaPublicationSource,
    MediaSubscriptionState, RoomContractError, ordered_participants,
};
pub use screen_audio::{
    SCREEN_AUDIO_CHANNELS, SCREEN_AUDIO_FADE_FRAMES, SCREEN_AUDIO_FRAME_DURATION_US,
    SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES, SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL,
    SCREEN_AUDIO_SAMPLE_RATE, ScreenAudioCandidate, ScreenAudioContractError, ScreenAudioSourceId,
    ScreenAudioSourceKind,
};
pub use screen_audio_framing::{
    FramedScreenAudioPacket, HostClockSilenceBridge, MAX_REJOIN_ADJUSTMENT_SAMPLE_FRAMES,
    MAX_SCREEN_AUDIO_CHUNK_INTERLEAVED_SAMPLES, RejoinAlignment,
    SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US, ScreenAudioFramer, ScreenAudioFramingError,
    ScreenAudioPushError, SilenceBridgeError, StereoFadeDirection, StereoFadeState,
    apply_fade_in_stereo_i16, apply_fade_out_stereo_i16, sample_frames_to_us, us_to_sample_frames,
};
pub use screen_share::{
    ScreenShareCaptureBackend, ScreenShareContractError, ScreenShareMacosMetrics,
    ScreenShareMemoryPath, ScreenSharePipelineMetrics, ScreenShareRuntimeSnapshot,
    ScreenShareSource, ScreenShareStageTiming,
};
pub use session::{
    MediaSessionId, MediaSessionLifecycle, MediaSessionSnapshot, SessionContractError,
    SessionGeneration,
};
pub use video::{
    VideoAccelerationKind, VideoCapabilityError, VideoCodecCapability, VideoCodecE2eeStatus,
    VideoCodecImplementationId, VideoCodecOperation, VideoCodecProfile,
};
pub use video_stats::{
    JitterBufferMinimumDelayState, VideoDecoderDiagnostics, VideoPresentationDiagnostics,
    VideoReceiveDiagnostics, VideoStreamDirection, VideoStreamStats,
};

/// A video codec supported by Tungstn's native encoded-media boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    H265,
    Vp8,
    Vp9,
    Av1,
}

/// Whether an encoded access unit can be decoded without an earlier frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncodedFrameType {
    Key,
    Delta,
}

/// The visible dimensions of one encoded video access unit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoResolution {
    width: u32,
    height: u32,
}

impl VideoResolution {
    pub fn new(width: u32, height: u32) -> Result<Self, MediaContractError> {
        if width == 0 || height == 0 {
            return Err(MediaContractError::EmptyVideoDimension);
        }

        Ok(Self { width, height })
    }

    pub const fn width(self) -> u32 {
        self.width
    }

    pub const fn height(self) -> u32 {
        self.height
    }
}

/// A timestamp in microseconds on the media session's monotonic clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct MediaTimestamp(u64);

impl MediaTimestamp {
    pub const fn from_micros(micros: u64) -> Self {
        Self(micros)
    }

    pub const fn as_micros(self) -> u64 {
        self.0
    }
}

/// Identifies the encoder configuration that produced an access unit.
///
/// A change in parameter sets, profile, or resolution starts a new epoch. Consumers reject
/// delayed units from an older epoch after the transition has been observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct CodecConfigEpoch(u32);

impl CodecConfigEpoch {
    pub const INITIAL: Self = Self(0);

    pub const fn new(value: u32) -> Self {
        Self(value)
    }

    pub const fn get(self) -> u32 {
        self.0
    }
}

/// One complete encoded video access unit owned by the receiving task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedAccessUnit {
    codec: VideoCodec,
    payload: Bytes,
    timestamp: MediaTimestamp,
    frame_type: EncodedFrameType,
    resolution: VideoResolution,
    codec_config_epoch: CodecConfigEpoch,
}

impl EncodedAccessUnit {
    pub fn new(
        codec: VideoCodec,
        payload: Bytes,
        timestamp: MediaTimestamp,
        frame_type: EncodedFrameType,
        resolution: VideoResolution,
        codec_config_epoch: CodecConfigEpoch,
    ) -> Result<Self, MediaContractError> {
        if payload.is_empty() {
            return Err(MediaContractError::EmptyEncodedPayload);
        }

        Ok(Self {
            codec,
            payload,
            timestamp,
            frame_type,
            resolution,
            codec_config_epoch,
        })
    }

    pub const fn codec(&self) -> VideoCodec {
        self.codec
    }

    pub fn payload(&self) -> &[u8] {
        &self.payload
    }

    pub const fn timestamp(&self) -> MediaTimestamp {
        self.timestamp
    }

    pub const fn frame_type(&self) -> EncodedFrameType {
        self.frame_type
    }

    pub const fn resolution(&self) -> VideoResolution {
        self.resolution
    }

    pub const fn codec_config_epoch(&self) -> CodecConfigEpoch {
        self.codec_config_epoch
    }

    pub fn into_payload(self) -> Bytes {
        self.payload
    }
}

/// Congestion-control target that should be applied by the native encoder.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RateControlRequest {
    target_bitrate_bps: u64,
    target_framerate_fps: f64,
}

impl RateControlRequest {
    pub const fn new(target_bitrate_bps: u64, target_framerate_fps: f64) -> Self {
        Self {
            target_bitrate_bps,
            target_framerate_fps,
        }
    }

    pub const fn target_bitrate_bps(self) -> u64 {
        self.target_bitrate_bps
    }

    pub const fn target_framerate_fps(self) -> f64 {
        self.target_framerate_fps
    }
}

/// Control requests collected from the native LiveKit encoded source.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct PublisherControlRequests {
    force_keyframe: bool,
    rate_control: Option<RateControlRequest>,
}

impl PublisherControlRequests {
    pub const fn new(force_keyframe: bool, rate_control: Option<RateControlRequest>) -> Self {
        Self {
            force_keyframe,
            rate_control,
        }
    }

    pub const fn force_keyframe(self) -> bool {
        self.force_keyframe
    }

    pub const fn rate_control(self) -> Option<RateControlRequest> {
        self.rate_control
    }

    pub const fn is_empty(self) -> bool {
        !self.force_keyframe && self.rate_control.is_none()
    }
}

/// The result of submitting a frame to the bounded publication path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameEnqueueOutcome {
    Enqueued,
    /// The bounded queue was full. The access unit was dropped and the encoder must produce a
    /// new keyframe before delta units are accepted again.
    DroppedBackpressure,
    /// A prior drop made subsequent delta units undecodable. They remain suppressed until a
    /// keyframe is successfully queued.
    DroppedAwaitingKeyframe,
    Closed,
}

/// The capture/worker side of a bounded encoded-frame channel.
///
/// This type deliberately does not implement `Clone`: an encoded publication has one ordered
/// producer. It uses atomics rather than a shared frame deque or a hot-path mutex.
#[derive(Debug)]
pub struct EncodedFrameSender {
    sender: mpsc::Sender<EncodedAccessUnit>,
    awaiting_keyframe: AtomicBool,
    keyframe_request_pending: AtomicBool,
}

impl EncodedFrameSender {
    pub fn try_send(&self, access_unit: EncodedAccessUnit) -> FrameEnqueueOutcome {
        let is_keyframe = access_unit.frame_type() == EncodedFrameType::Key;
        if !is_keyframe && self.awaiting_keyframe.load(Ordering::Acquire) {
            return FrameEnqueueOutcome::DroppedAwaitingKeyframe;
        }

        match self.sender.try_send(access_unit) {
            Ok(()) => {
                if is_keyframe {
                    self.awaiting_keyframe.store(false, Ordering::Release);
                    self.keyframe_request_pending
                        .store(false, Ordering::Release);
                }
                FrameEnqueueOutcome::Enqueued
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.require_keyframe();
                FrameEnqueueOutcome::DroppedBackpressure
            }
            Err(mpsc::error::TrySendError::Closed(_)) => FrameEnqueueOutcome::Closed,
        }
    }

    /// Mark a lost encoded reference, including drops reported by an asynchronous encoder.
    /// Call from the same serialized producer as `try_send`; deltas stay gated until a keyframe
    /// is actually queued, not merely requested from the encoder.
    pub fn require_keyframe(&self) {
        self.awaiting_keyframe.store(true, Ordering::Release);
        self.keyframe_request_pending.store(true, Ordering::Release);
    }

    /// Return one edge-triggered request for an encoder keyframe after a queue drop.
    pub fn take_keyframe_request(&self) -> bool {
        self.keyframe_request_pending.swap(false, Ordering::AcqRel)
    }

    pub fn is_awaiting_keyframe(&self) -> bool {
        self.awaiting_keyframe.load(Ordering::Acquire)
    }
}

/// The LiveKit publication side of a bounded encoded-frame channel.
#[derive(Debug)]
pub struct EncodedFrameReceiver {
    receiver: mpsc::Receiver<EncodedAccessUnit>,
}

impl EncodedFrameReceiver {
    /// Nonblocking output polling for native codec owners that do not run a Tokio loop.
    pub fn try_recv(&mut self) -> Result<EncodedAccessUnit, mpsc::error::TryRecvError> {
        self.receiver.try_recv()
    }

    pub async fn recv(&mut self) -> Option<EncodedAccessUnit> {
        self.receiver.recv().await
    }

    pub fn close(&mut self) {
        self.receiver.close();
    }
}

/// Create the bounded SPSC channel used between a video-worker client and LiveKit publication.
pub fn encoded_frame_channel(
    capacity: usize,
) -> Result<(EncodedFrameSender, EncodedFrameReceiver), MediaContractError> {
    if capacity == 0 {
        return Err(MediaContractError::EmptyFrameQueue);
    }

    let (sender, receiver) = mpsc::channel(capacity);
    Ok((
        EncodedFrameSender {
            sender,
            awaiting_keyframe: AtomicBool::new(false),
            keyframe_request_pending: AtomicBool::new(false),
        },
        EncodedFrameReceiver { receiver },
    ))
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum MediaContractError {
    #[error("video dimensions must both be non-zero")]
    EmptyVideoDimension,
    #[error("encoded access-unit payload must not be empty")]
    EmptyEncodedPayload,
    #[error("encoded frame queue capacity must be non-zero")]
    EmptyFrameQueue,
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;

    use super::{
        CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, FrameEnqueueOutcome,
        MediaContractError, MediaTimestamp, PublisherControlRequests, RateControlRequest,
        VideoCodec, VideoResolution, encoded_frame_channel,
    };

    fn access_unit(frame_type: EncodedFrameType, timestamp_us: u64) -> EncodedAccessUnit {
        EncodedAccessUnit::new(
            VideoCodec::H264,
            Bytes::from_static(&[0, 0, 0, 1, 0x65]),
            MediaTimestamp::from_micros(timestamp_us),
            frame_type,
            VideoResolution::new(1920, 1080).expect("valid dimensions"),
            CodecConfigEpoch::INITIAL,
        )
        .expect("non-empty access unit")
    }

    #[test]
    fn rejects_empty_video_dimensions() {
        for dimensions in [(0, 1080), (1920, 0), (0, 0)] {
            assert_eq!(
                VideoResolution::new(dimensions.0, dimensions.1),
                Err(MediaContractError::EmptyVideoDimension)
            );
        }
    }

    #[test]
    fn encoded_access_unit_preserves_media_metadata() {
        let resolution = VideoResolution::new(1920, 1080).expect("valid dimensions");
        let unit = EncodedAccessUnit::new(
            VideoCodec::H264,
            Bytes::from_static(&[0, 0, 0, 1, 0x65]),
            MediaTimestamp::from_micros(123_456),
            EncodedFrameType::Key,
            resolution,
            CodecConfigEpoch::new(7),
        )
        .expect("non-empty access unit");

        assert_eq!(unit.codec(), VideoCodec::H264);
        assert_eq!(unit.timestamp().as_micros(), 123_456);
        assert_eq!(unit.frame_type(), EncodedFrameType::Key);
        assert_eq!(unit.resolution(), resolution);
        assert_eq!(unit.codec_config_epoch().get(), 7);
        assert_eq!(unit.payload(), [0, 0, 0, 1, 0x65]);
    }

    #[test]
    fn rejects_empty_encoded_payload() {
        let result = EncodedAccessUnit::new(
            VideoCodec::Vp9,
            Bytes::new(),
            MediaTimestamp::from_micros(1),
            EncodedFrameType::Delta,
            VideoResolution::new(1280, 720).expect("valid dimensions"),
            CodecConfigEpoch::INITIAL,
        );

        assert_eq!(result, Err(MediaContractError::EmptyEncodedPayload));
    }

    #[test]
    fn control_batch_can_carry_keyframe_and_rate_requests_together() {
        let rate = RateControlRequest::new(4_000_000, 53.0);
        let requests = PublisherControlRequests::new(true, Some(rate));

        assert!(requests.force_keyframe());
        assert_eq!(requests.rate_control(), Some(rate));
        assert!(!requests.is_empty());
        assert!(PublisherControlRequests::default().is_empty());
    }

    #[test]
    fn frame_channel_stays_bounded_and_recovers_only_on_a_queued_keyframe() {
        let (sender, mut receiver) = encoded_frame_channel(1).expect("non-zero capacity");
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Key, 1)),
            FrameEnqueueOutcome::Enqueued
        );
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Delta, 2)),
            FrameEnqueueOutcome::DroppedBackpressure
        );
        assert!(sender.is_awaiting_keyframe());
        assert!(sender.take_keyframe_request());
        assert!(!sender.take_keyframe_request());

        let first = receiver.receiver.try_recv().expect("queued first keyframe");
        assert_eq!(first.timestamp().as_micros(), 1);
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Delta, 3)),
            FrameEnqueueOutcome::DroppedAwaitingKeyframe
        );
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Key, 4)),
            FrameEnqueueOutcome::Enqueued
        );
        assert!(!sender.is_awaiting_keyframe());

        let recovery = receiver
            .receiver
            .try_recv()
            .expect("queued recovery keyframe");
        assert_eq!(recovery.timestamp().as_micros(), 4);
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Delta, 5)),
            FrameEnqueueOutcome::Enqueued
        );
    }

    #[test]
    fn asynchronous_encoder_loss_gates_deltas_until_recovery_is_queued() {
        let (sender, mut receiver) = encoded_frame_channel(2).expect("capacity");
        sender.require_keyframe();
        assert!(sender.take_keyframe_request());
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Delta, 1)),
            FrameEnqueueOutcome::DroppedAwaitingKeyframe
        );
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Key, 2)),
            FrameEnqueueOutcome::Enqueued
        );
        assert!(!sender.is_awaiting_keyframe());
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Delta, 3)),
            FrameEnqueueOutcome::Enqueued
        );
        assert_eq!(
            receiver.receiver.try_recv().expect("key").frame_type(),
            EncodedFrameType::Key
        );
    }

    #[test]
    fn frame_channel_rejects_zero_capacity_and_reports_closed_receiver() {
        assert!(matches!(
            encoded_frame_channel(0),
            Err(MediaContractError::EmptyFrameQueue)
        ));

        let (sender, receiver) = encoded_frame_channel(1).expect("non-zero capacity");
        drop(receiver);
        assert_eq!(
            sender.try_send(access_unit(EncodedFrameType::Key, 1)),
            FrameEnqueueOutcome::Closed
        );
    }
}
