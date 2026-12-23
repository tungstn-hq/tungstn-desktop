//! Codec operations shared by worker backends. Capture, native surfaces, clocks and
//! transport remain with their existing owners; this interface does not pace frames.

use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};

use crate::{
    EncodedAccessUnit, EncodedFrameSender, EncodedFrameType, FrameEnqueueOutcome,
    ScreenShareStageTiming, VideoCodec, VideoResolution,
};

pub const MAX_PENDING_ENCODER_FRAMES: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EncoderConfig {
    pub codec: VideoCodec,
    pub resolution: VideoResolution,
    pub bitrate_bps: u64,
    pub fps_millihertz: u32,
}

impl EncoderConfig {
    pub fn valid_rate(bitrate_bps: u64, fps_millihertz: u32) -> bool {
        (1..=200_000_000).contains(&bitrate_bps) && (1_000..=240_000).contains(&fps_millihertz)
    }

    pub fn is_valid(self) -> bool {
        Self::valid_rate(self.bitrate_bps, self.fps_millihertz)
            && [self.resolution.width(), self.resolution.height()]
                .into_iter()
                .all(|size| (2..=16_384).contains(&size) && size % 2 == 0)
    }
}

/// A serial encoder owner. An accepted input must retain its native storage until
/// the codec releases it, including failure and shutdown. False means no admission;
/// callers retain the source PTS and must not retry it with a manufactured timestamp.
/// Output uses EncoderOutput, preserving the existing keyframe recovery channel.
pub trait EncoderSession {
    type Frame: ?Sized;
    type Error;

    fn config(&self) -> EncoderConfig;
    fn implementation_id(&self) -> &str;
    fn set_rate(&mut self, bitrate_bps: u64, fps_millihertz: u32) -> Result<(), Self::Error>;
    fn encode(
        &mut self,
        frame: &Self::Frame,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<bool, Self::Error>;
    /// Wait for accepted input to finish; does not terminate the session.
    fn complete(&self) -> Result<(), Self::Error>;
    fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming);
}

/// Decoding is a separate operation: no capture pacing, RTP scheduling or key
/// ownership belongs here. Native output leases must outlive reset and this owner.
/// Existing decoder adapters can adopt this boundary independently of encoding.
pub trait DecoderSession {
    type Frame;
    type Error;

    fn decode(&mut self, unit: EncodedAccessUnit) -> Result<bool, Self::Error>;
    fn receive(&mut self) -> Result<Option<Self::Frame>, Self::Error>;
    fn reset(&mut self) -> Result<(), Self::Error>;
}

#[derive(Default)]
pub struct EncoderStats {
    pub submitted: AtomicU64,
    pub encoded: AtomicU64,
    pub keyframes: AtomicU64,
    pub delivered: AtomicU64,
    pub dropped: AtomicU64,
    pub pending: AtomicU64,
}

pub struct EncoderOutput<E> {
    pub frames: EncodedFrameSender,
    pub stats: EncoderStats,
    pub force_keyframe: AtomicBool,
    pub stopped: AtomicBool,
    pub error: Mutex<Option<E>>,
}

impl<E> EncoderOutput<E> {
    pub fn new(frames: EncodedFrameSender) -> Self {
        Self {
            frames,
            stats: EncoderStats::default(),
            force_keyframe: AtomicBool::new(true),
            stopped: AtomicBool::new(false),
            error: Mutex::new(None),
        }
    }

    pub fn can_admit(&self) -> bool {
        self.stats.pending.load(Ordering::Acquire) < MAX_PENDING_ENCODER_FRAMES as u64
    }

    pub fn fail(&self, error: E) {
        let mut first = self.error.lock().expect("encoder error mutex poisoned");
        if first.is_none() {
            *first = Some(error);
        }
        self.stopped.store(true, Ordering::Release);
    }

    pub fn deliver(&self, unit: EncodedAccessUnit) {
        self.stats.encoded.fetch_add(1, Ordering::Relaxed);
        if unit.frame_type() == EncodedFrameType::Key {
            self.stats.keyframes.fetch_add(1, Ordering::Relaxed);
        }
        match self.frames.try_send(unit) {
            FrameEnqueueOutcome::Enqueued => {
                self.stats.delivered.fetch_add(1, Ordering::Relaxed);
            }
            FrameEnqueueOutcome::DroppedBackpressure
            | FrameEnqueueOutcome::DroppedAwaitingKeyframe => {
                self.stats.dropped.fetch_add(1, Ordering::Relaxed);
            }
            FrameEnqueueOutcome::Closed => self.stopped.store(true, Ordering::Release),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CodecConfigEpoch, MediaTimestamp, encoded_frame_channel};
    use bytes::Bytes;

    #[test]
    fn encoder_loss_recovers_through_the_existing_bounded_transport() {
        let (sender, mut receiver) = encoded_frame_channel(1).expect("channel");
        let output = EncoderOutput::<&str>::new(sender);
        let unit = |kind| {
            EncodedAccessUnit::new(
                VideoCodec::H264,
                Bytes::from_static(&[1]),
                MediaTimestamp::from_micros(1),
                kind,
                VideoResolution::new(2, 2).expect("size"),
                CodecConfigEpoch::INITIAL,
            )
            .expect("unit")
        };
        output.deliver(unit(EncodedFrameType::Key));
        output.deliver(unit(EncodedFrameType::Delta));
        assert!(output.frames.take_keyframe_request());
        receiver.receiver.try_recv().expect("first key");
        output.deliver(unit(EncodedFrameType::Delta));
        output.deliver(unit(EncodedFrameType::Key));
        assert!(!output.frames.is_awaiting_keyframe());
        assert_eq!(output.stats.delivered.load(Ordering::Relaxed), 2);
        assert_eq!(output.stats.dropped.load(Ordering::Relaxed), 2);
        output.fail("first");
        output.fail("second");
        assert_eq!(*output.error.lock().expect("error"), Some("first"));
        assert!(output.stopped.load(Ordering::Acquire));
    }
}
