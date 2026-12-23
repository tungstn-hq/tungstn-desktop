//! Pure-Rust, zero-dependency 10 ms stereo `i16` framing, crossfade, and
//! host-clock-paced silence-bridge helpers for native screen-audio backends.

use std::f64::consts::PI;

use thiserror::Error;

pub use crate::screen_audio::{
    SCREEN_AUDIO_CHANNELS, SCREEN_AUDIO_FADE_FRAMES, SCREEN_AUDIO_FRAME_DURATION_US,
    SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES, SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL,
    SCREEN_AUDIO_SAMPLE_RATE,
};

/// Upper bound on a single pushed chunk (1 second of 48 kHz interleaved stereo PCM).
pub const MAX_SCREEN_AUDIO_CHUNK_INTERLEAVED_SAMPLES: usize =
    (SCREEN_AUDIO_SAMPLE_RATE as usize) * (SCREEN_AUDIO_CHANNELS as usize);

/// Default bounded rebuild budget for seamless device/sample-rate switches (2,000 ms).
pub const SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US: u64 = 2_000_000;

/// Maximum single-rejoin discard or zero-pad adjustment (1 second of stereo sample-frames).
///
/// Bounding rejoin adjustments prevents huge allocations or sample-count overflow if a
/// rebuilt backend reports a corrupt or distant timestamp.
pub const MAX_REJOIN_ADJUSTMENT_SAMPLE_FRAMES: usize = SCREEN_AUDIO_SAMPLE_RATE as usize;

/// Safety cap on silence frames emitted in a single `poll_silence_frames` call.
const MAX_SILENCE_FRAMES_PER_POLL: usize = 500;

const MICROS_PER_SECOND: u128 = 1_000_000;
const HALF_SAMPLE_RATE: u128 = (SCREEN_AUDIO_SAMPLE_RATE as u128) / 2;
const HALF_MICROS_PER_SECOND: u128 = MICROS_PER_SECOND / 2;

/// Convert a count of stereo sample-frames at 48 kHz into nearest whole microseconds.
pub const fn sample_frames_to_us(sample_frames: usize) -> u64 {
    let numerator = (sample_frames as u128)
        .saturating_mul(MICROS_PER_SECOND)
        .saturating_add(HALF_SAMPLE_RATE);
    let micros = numerator / (SCREEN_AUDIO_SAMPLE_RATE as u128);
    if micros > u64::MAX as u128 {
        u64::MAX
    } else {
        micros as u64
    }
}

/// Convert a microsecond duration into the nearest count of stereo sample-frames at 48 kHz.
pub const fn us_to_sample_frames(duration_us: u64) -> u64 {
    let numerator = (duration_us as u128)
        .saturating_mul(SCREEN_AUDIO_SAMPLE_RATE as u128)
        .saturating_add(HALF_MICROS_PER_SECOND);
    let frames = numerator / MICROS_PER_SECOND;
    if frames > u64::MAX as u128 {
        u64::MAX
    } else {
        frames as u64
    }
}

/// One framed 10 ms (480 stereo sample-frames = 960 interleaved `i16`) screen-audio packet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FramedScreenAudioPacket {
    sequence: u64,
    capture_timestamp_us: u64,
    samples: Box<[i16]>,
}

impl FramedScreenAudioPacket {
    /// Construct a validated 10 ms stereo PCM packet.
    pub fn new(
        sequence: u64,
        capture_timestamp_us: u64,
        samples: Box<[i16]>,
    ) -> Result<Self, ScreenAudioFramingError> {
        if sequence == 0 {
            return Err(ScreenAudioFramingError::InvalidSequence);
        }
        if samples.len() != SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES {
            return Err(ScreenAudioFramingError::InvalidFrameLength(samples.len()));
        }
        Ok(Self {
            sequence,
            capture_timestamp_us,
            samples,
        })
    }

    /// Construct a zero-filled 10 ms silence packet.
    pub fn silence(
        sequence: u64,
        capture_timestamp_us: u64,
    ) -> Result<Self, ScreenAudioFramingError> {
        if sequence == 0 {
            return Err(ScreenAudioFramingError::InvalidSequence);
        }
        Ok(Self {
            sequence,
            capture_timestamp_us,
            samples: vec![0_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES].into_boxed_slice(),
        })
    }

    pub const fn sequence(&self) -> u64 {
        self.sequence
    }

    pub const fn capture_timestamp_us(&self) -> u64 {
        self.capture_timestamp_us
    }

    pub fn samples(&self) -> &[i16] {
        &self.samples
    }

    pub fn samples_mut(&mut self) -> &mut [i16] {
        &mut self.samples
    }

    pub const fn sample_rate(&self) -> u32 {
        SCREEN_AUDIO_SAMPLE_RATE
    }

    pub const fn channels(&self) -> u32 {
        SCREEN_AUDIO_CHANNELS
    }

    pub const fn samples_per_channel(&self) -> u32 {
        SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL
    }

    /// Consume the packet and return `(sequence, capture_timestamp_us, samples)`.
    pub fn into_parts(self) -> (u64, u64, Box<[i16]>) {
        (self.sequence, self.capture_timestamp_us, self.samples)
    }
}

/// Errors produced by `ScreenAudioFramer` and `FramedScreenAudioPacket`.
#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum ScreenAudioFramingError {
    #[error("screen-audio PCM chunk has odd sample count {0} for stereo interleaved input")]
    OddSampleCount(usize),
    #[error("screen-audio PCM chunk has {samples} samples, exceeding maximum {max_samples}")]
    ChunkTooLarge { samples: usize, max_samples: usize },
    #[error("screen-audio frame sequence must be non-zero")]
    InvalidSequence,
    #[error("screen-audio frame sequence counter was exhausted")]
    SequenceExhausted,
    #[error(
        "screen-audio packet has {0} interleaved samples, expected {SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES}"
    )]
    InvalidFrameLength(usize),
}

/// Error returned by `ScreenAudioFramer::push_with`, separating framing faults from consumer errors.
#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum ScreenAudioPushError<E> {
    #[error(transparent)]
    Framing(#[from] ScreenAudioFramingError),
    #[error(transparent)]
    Emit(E),
}

/// Deterministic 10 ms stereo `i16` framer with per-frame timestamp interpolation.
///
/// Accepts arbitrary even-length interleaved stereo PCM slices paired with their chunk start
/// timestamp and emits fixed 960-sample (`480` frames/channel) packets with strictly contiguous
/// 1-based sequence numbers.
#[derive(Clone, Debug)]
pub struct ScreenAudioFramer {
    pending: Vec<i16>,
    pending_start_timestamp_us: Option<u64>,
    next_sequence: u64,
}

impl Default for ScreenAudioFramer {
    fn default() -> Self {
        Self::new()
    }
}

impl ScreenAudioFramer {
    /// Create a framer whose first emitted packet has sequence `1`.
    pub fn new() -> Self {
        Self {
            pending: Vec::with_capacity(SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES),
            pending_start_timestamp_us: None,
            next_sequence: 1,
        }
    }

    /// The sequence number that will be assigned to the next emitted packet.
    pub const fn next_sequence(&self) -> u64 {
        self.next_sequence
    }

    /// Mutable access to the monotonic sequence counter so a `HostClockSilenceBridge`
    /// shares the exact same contiguous numbering across transitions.
    pub fn next_sequence_mut(&mut self) -> &mut u64 {
        &mut self.next_sequence
    }

    /// Total packets emitted so far across this framer and any bridge sharing its sequence counter.
    pub const fn emitted_frames(&self) -> u64 {
        self.next_sequence.saturating_sub(1)
    }

    /// Number of leftover interleaved `i16` samples buffered below one 10 ms frame.
    pub fn pending_samples(&self) -> usize {
        self.pending.len()
    }

    /// Number of leftover stereo sample-frames buffered below one 10 ms frame.
    pub fn pending_sample_frames(&self) -> usize {
        self.pending.len() / (SCREEN_AUDIO_CHANNELS as usize)
    }

    /// Drop any partial sub-10 ms tail (for example during an output-device rebuild)
    /// while preserving the monotonic sequence counter.
    pub fn reset_pending(&mut self) {
        self.pending.clear();
        self.pending_start_timestamp_us = None;
    }

    /// Push an arbitrary interleaved stereo `i16` chunk and collect all completed 10 ms packets.
    pub fn push(
        &mut self,
        samples: &[i16],
        capture_timestamp_us: u64,
    ) -> Result<Vec<FramedScreenAudioPacket>, ScreenAudioFramingError> {
        let mut out = Vec::new();
        self.push_into(samples, capture_timestamp_us, &mut out)?;
        Ok(out)
    }

    /// Push an interleaved stereo `i16` chunk, appending completed 10 ms packets into `out`.
    pub fn push_into(
        &mut self,
        samples: &[i16],
        capture_timestamp_us: u64,
        out: &mut Vec<FramedScreenAudioPacket>,
    ) -> Result<usize, ScreenAudioFramingError> {
        let mut emitted = 0_usize;
        match self.push_with(samples, capture_timestamp_us, |packet| -> Result<(), ()> {
            out.push(packet);
            emitted += 1;
            Ok(())
        }) {
            Ok(()) => Ok(emitted),
            Err(ScreenAudioPushError::Framing(error)) => Err(error),
            Err(ScreenAudioPushError::Emit(())) => unreachable!("infallible push_into closure"),
        }
    }

    /// Push an interleaved stereo `i16` chunk and emit each completed 10 ms packet via `emit`.
    pub fn push_with<E>(
        &mut self,
        samples: &[i16],
        capture_timestamp_us: u64,
        mut emit: impl FnMut(FramedScreenAudioPacket) -> Result<(), E>,
    ) -> Result<(), ScreenAudioPushError<E>> {
        let channels = SCREEN_AUDIO_CHANNELS as usize;
        if !samples.len().is_multiple_of(channels) {
            return Err(ScreenAudioPushError::Framing(
                ScreenAudioFramingError::OddSampleCount(samples.len()),
            ));
        }
        if samples.len() > MAX_SCREEN_AUDIO_CHUNK_INTERLEAVED_SAMPLES {
            return Err(ScreenAudioPushError::Framing(
                ScreenAudioFramingError::ChunkTooLarge {
                    samples: samples.len(),
                    max_samples: MAX_SCREEN_AUDIO_CHUNK_INTERLEAVED_SAMPLES,
                },
            ));
        }
        if self.next_sequence == 0 {
            return Err(ScreenAudioPushError::Framing(
                ScreenAudioFramingError::InvalidSequence,
            ));
        }
        if samples.is_empty() {
            return Ok(());
        }

        let mut chunk_offset_samples = 0_usize;

        if !self.pending.is_empty() {
            let needed = SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES - self.pending.len();
            if samples.len() < needed {
                self.pending.extend_from_slice(samples);
                return Ok(());
            }

            let sequence = self.allocate_sequence()?;
            let frame_timestamp_us = self
                .pending_start_timestamp_us
                .unwrap_or(capture_timestamp_us);
            let mut frame_samples = Vec::with_capacity(SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES);
            frame_samples.extend_from_slice(&self.pending);
            frame_samples.extend_from_slice(&samples[..needed]);
            self.pending.clear();
            self.pending_start_timestamp_us = None;
            chunk_offset_samples = needed;

            emit(FramedScreenAudioPacket {
                sequence,
                capture_timestamp_us: frame_timestamp_us,
                samples: frame_samples.into_boxed_slice(),
            })
            .map_err(ScreenAudioPushError::Emit)?;
        }

        while samples.len() - chunk_offset_samples >= SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES {
            let sequence = self.allocate_sequence()?;
            let chunk_frame_offset = chunk_offset_samples / channels;
            let frame_timestamp_us =
                capture_timestamp_us.saturating_add(sample_frames_to_us(chunk_frame_offset));
            let end = chunk_offset_samples + SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES;
            let frame_samples: Box<[i16]> = samples[chunk_offset_samples..end].into();
            chunk_offset_samples = end;

            emit(FramedScreenAudioPacket {
                sequence,
                capture_timestamp_us: frame_timestamp_us,
                samples: frame_samples,
            })
            .map_err(ScreenAudioPushError::Emit)?;
        }

        if chunk_offset_samples < samples.len() {
            let tail_frame_offset = chunk_offset_samples / channels;
            self.pending
                .extend_from_slice(&samples[chunk_offset_samples..]);
            self.pending_start_timestamp_us =
                Some(capture_timestamp_us.saturating_add(sample_frames_to_us(tail_frame_offset)));
        }

        Ok(())
    }

    fn allocate_sequence<E>(&mut self) -> Result<u64, ScreenAudioPushError<E>> {
        let sequence = self.next_sequence;
        self.next_sequence = sequence
            .checked_add(1)
            .ok_or(ScreenAudioPushError::Framing(
                ScreenAudioFramingError::SequenceExhausted,
            ))?;
        Ok(sequence)
    }
}

/// Apply a zero-allocation raised-cosine fade-in to the start of an interleaved stereo `i16` slice.
///
/// Uses `0.5 * (1.0 - cos(pi * t))` over `min(fade_frames, samples.len() / 2)` stereo sample-frames
/// so the first sample begins at silence (`0.0`) and reaches unity (`1.0`) with zero slope at both
/// ends. Any samples after the fade region are untouched.
pub fn apply_fade_in_stereo_i16(samples: &mut [i16], fade_frames: usize) {
    let available_frames = samples.len() / (SCREEN_AUDIO_CHANNELS as usize);
    let effective_frames = available_frames.min(fade_frames);
    if effective_frames == 0 {
        return;
    }
    for frame_index in 0..effective_frames {
        let gain = raised_cosine_fade_in_gain(frame_index, effective_frames);
        let sample_offset = frame_index * (SCREEN_AUDIO_CHANNELS as usize);
        samples[sample_offset] = scale_sample_i16(samples[sample_offset], gain);
        samples[sample_offset + 1] = scale_sample_i16(samples[sample_offset + 1], gain);
    }
}

/// Apply a zero-allocation raised-cosine fade-out to the end of an interleaved stereo `i16` slice.
///
/// Uses `0.5 * (1.0 + cos(pi * t))` over the trailing `min(fade_frames, samples.len() / 2)` stereo
/// sample-frames so the ramp leaves unity (`1.0`) smoothly and lands at exact silence (`0.0`) on
/// the final stereo frame. Any samples preceding the fade region are untouched.
pub fn apply_fade_out_stereo_i16(samples: &mut [i16], fade_frames: usize) {
    let channels = SCREEN_AUDIO_CHANNELS as usize;
    let available_frames = samples.len() / channels;
    let effective_frames = available_frames.min(fade_frames);
    if effective_frames == 0 {
        return;
    }
    let start_frame = available_frames - effective_frames;
    for ramp_index in 0..effective_frames {
        let gain = raised_cosine_fade_out_gain(ramp_index, effective_frames);
        let sample_offset = (start_frame + ramp_index) * channels;
        samples[sample_offset] = scale_sample_i16(samples[sample_offset], gain);
        samples[sample_offset + 1] = scale_sample_i16(samples[sample_offset + 1], gain);
    }
}

/// Direction of a stateful raised-cosine stereo fade.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StereoFadeDirection {
    FadeIn,
    FadeOut,
}

/// Stateful raised-cosine stereo envelope that can span across arbitrary chunk or frame boundaries
/// without heap allocation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StereoFadeState {
    direction: StereoFadeDirection,
    total_frames: usize,
    processed_frames: usize,
}

impl StereoFadeState {
    /// Start a new fade-in spanning `fade_frames` stereo sample-frames.
    pub const fn fade_in(fade_frames: usize) -> Self {
        Self {
            direction: StereoFadeDirection::FadeIn,
            total_frames: fade_frames,
            processed_frames: 0,
        }
    }

    /// Start a new fade-out spanning `fade_frames` stereo sample-frames.
    pub const fn fade_out(fade_frames: usize) -> Self {
        Self {
            direction: StereoFadeDirection::FadeOut,
            total_frames: fade_frames,
            processed_frames: 0,
        }
    }

    /// Convenience constructor for the standard 5 ms (`240` stereo sample-frame) fade-in.
    pub const fn standard_fade_in() -> Self {
        Self::fade_in(SCREEN_AUDIO_FADE_FRAMES)
    }

    /// Convenience constructor for the standard 5 ms (`240` stereo sample-frame) fade-out.
    pub const fn standard_fade_out() -> Self {
        Self::fade_out(SCREEN_AUDIO_FADE_FRAMES)
    }

    pub const fn direction(self) -> StereoFadeDirection {
        self.direction
    }

    pub const fn total_frames(self) -> usize {
        self.total_frames
    }

    pub const fn processed_frames(self) -> usize {
        self.processed_frames
    }

    pub const fn remaining_frames(self) -> usize {
        self.total_frames.saturating_sub(self.processed_frames)
    }

    pub const fn is_complete(self) -> bool {
        self.processed_frames >= self.total_frames
    }

    /// Apply the next portion of the fade in place to `samples`.
    ///
    /// For `FadeIn`, samples after the ramp finishes are left at full scale.
    /// For `FadeOut`, samples after the ramp finishes are zeroed to maintain silence.
    /// Returns `true` when the fade ramp has completed.
    pub fn apply(&mut self, samples: &mut [i16]) -> bool {
        let channels = SCREEN_AUDIO_CHANNELS as usize;
        let available_frames = samples.len() / channels;
        if available_frames == 0 {
            return self.is_complete();
        }

        let remaining = self.remaining_frames();
        let active_frames = available_frames.min(remaining);
        for offset in 0..active_frames {
            let frame_index = self.processed_frames + offset;
            let gain = match self.direction {
                StereoFadeDirection::FadeIn => {
                    raised_cosine_fade_in_gain(frame_index, self.total_frames)
                }
                StereoFadeDirection::FadeOut => {
                    raised_cosine_fade_out_gain(frame_index, self.total_frames)
                }
            };
            let sample_offset = offset * channels;
            samples[sample_offset] = scale_sample_i16(samples[sample_offset], gain);
            samples[sample_offset + 1] = scale_sample_i16(samples[sample_offset + 1], gain);
        }
        self.processed_frames += active_frames;

        if self.direction == StereoFadeDirection::FadeOut && active_frames < available_frames {
            let mute_start = active_frames * channels;
            let mute_end = available_frames * channels;
            samples[mute_start..mute_end].fill(0);
        }

        self.is_complete()
    }
}

fn raised_cosine_fade_in_gain(frame_index: usize, total_frames: usize) -> f64 {
    if total_frames <= 1 {
        return 0.0;
    }
    let t = (frame_index as f64) / ((total_frames - 1) as f64);
    0.5 * (1.0 - (PI * t).cos())
}

fn raised_cosine_fade_out_gain(frame_index: usize, total_frames: usize) -> f64 {
    if total_frames <= 1 {
        return 0.0;
    }
    let t = (frame_index as f64) / ((total_frames - 1) as f64);
    0.5 * (1.0 + (PI * t).cos())
}

fn scale_sample_i16(sample: i16, gain: f64) -> i16 {
    let scaled = (f64::from(sample) * gain).round();
    scaled.clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16
}

/// Phase alignment computed when live audio resumes after a silence bridge.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RejoinAlignment {
    /// Leading stereo sample-frames to discard from the resumed live buffer because
    /// `live_host_us < target_us` (overlap with already-emitted bridge silence).
    pub discard_sample_frames: usize,
    /// Leading zero stereo sample-frames to prepend before the resumed live buffer because
    /// `live_host_us > target_us` (short gap between last bridge frame and first live sample).
    pub zero_pad_sample_frames: usize,
    /// Signed offset `live_host_us - target_us` in microseconds (saturated to `i64`).
    pub offset_us: i64,
    /// `true` if the raw offset exceeded `MAX_REJOIN_ADJUSTMENT_SAMPLE_FRAMES` and was clamped.
    pub clamped: bool,
}

impl RejoinAlignment {
    /// Number of interleaved `i16` samples to discard from the front of the resumed live buffer.
    pub const fn discard_interleaved_samples(self) -> usize {
        self.discard_sample_frames * (SCREEN_AUDIO_CHANNELS as usize)
    }

    /// Number of interleaved `i16` zero samples to prepend before the resumed live buffer.
    pub const fn zero_pad_interleaved_samples(self) -> usize {
        self.zero_pad_sample_frames * (SCREEN_AUDIO_CHANNELS as usize)
    }
}

/// Errors produced by `HostClockSilenceBridge`.
#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum SilenceBridgeError {
    #[error("silence bridge is not currently active")]
    NotInBridge,
    #[error("bounded silence-bridge rebuild budget was exceeded")]
    BudgetExceeded,
    #[error("silence-bridge sequence counter must be non-zero")]
    InvalidSequence,
    #[error("silence-bridge sequence counter was exhausted")]
    SequenceExhausted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ActiveBridge {
    started_at_us: u64,
    budget_us: Option<u64>,
}

/// Host-clock-paced silence bridge for gapless device-switch rebuilds and idle-app standby.
///
/// Tracks the monotonic host-clock frame cursor `target_us = origin_host_us + emitted_frames * 10_000`
/// during bridge operation, re-syncs to the live capture clock on each live frame so multi-hour
/// hardware crystal skew never accumulates into bridge latency, and computes exact sample-phase
/// rejoin alignment when live capture resumes.
#[derive(Clone, Debug)]
pub struct HostClockSilenceBridge {
    origin_host_us: Option<u64>,
    cursor_frames: u64,
    total_emitted_frames: u64,
    rebuild_budget_us: u64,
    active_bridge: Option<ActiveBridge>,
}

impl Default for HostClockSilenceBridge {
    fn default() -> Self {
        Self::new(SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US)
    }
}

impl HostClockSilenceBridge {
    /// Create a silence bridge with the given default bounded rebuild budget in microseconds.
    pub const fn new(rebuild_budget_us: u64) -> Self {
        Self {
            origin_host_us: None,
            cursor_frames: 0,
            total_emitted_frames: 0,
            rebuild_budget_us,
            active_bridge: None,
        }
    }

    /// Configured default rebuild budget in microseconds.
    pub const fn rebuild_budget_us(&self) -> u64 {
        self.rebuild_budget_us
    }

    /// Current bridge anchor origin in host microseconds, if anchored.
    pub const fn origin_host_us(&self) -> Option<u64> {
        self.origin_host_us
    }

    /// Total 10 ms frames accounted for across live capture and bridge silence.
    pub const fn emitted_frames(&self) -> u64 {
        self.total_emitted_frames
    }

    /// Next expected 10 ms frame timestamp (`origin_host_us + cursor_frames * 10_000`).
    pub const fn target_us(&self) -> Option<u64> {
        match self.origin_host_us {
            Some(origin) => Some(
                origin.saturating_add(
                    self.cursor_frames
                        .saturating_mul(SCREEN_AUDIO_FRAME_DURATION_US),
                ),
            ),
            None => None,
        }
    }

    /// Whether the bridge is currently actively pacing silence frames.
    pub const fn is_in_bridge(&self) -> bool {
        self.active_bridge.is_some()
    }

    /// Anchor or advance the cursor after a live 10 ms frame at `host_timestamp_us` is emitted.
    ///
    /// Re-anchoring to each live frame's timestamp ensures hardware crystal skew (±100 ppm) over
    /// multi-hour sessions never causes `target_us` to drift away from real time before a future
    /// device switch.
    pub fn advance_live_frame(&mut self, host_timestamp_us: u64) {
        self.origin_host_us = Some(host_timestamp_us);
        self.cursor_frames = 1;
        self.total_emitted_frames = self.total_emitted_frames.saturating_add(1);
        self.active_bridge = None;
    }

    /// Enter a bounded silence bridge (e.g. during an output-device or sample-rate rebuild)
    /// using the bridge's configured `rebuild_budget_us`.
    pub fn enter_bridge(&mut self, now_host_us: u64) {
        self.enter_bridge_with_budget(now_host_us, Some(self.rebuild_budget_us));
    }

    /// Enter an unbounded silence bridge (e.g. `PendingApp` idle-app standby before an app opens
    /// an audio output stream).
    pub fn enter_standby_bridge(&mut self, now_host_us: u64) {
        self.enter_bridge_with_budget(now_host_us, None);
    }

    /// Enter a silence bridge with an explicit optional budget (`None` = unlimited).
    pub fn enter_bridge_with_budget(&mut self, now_host_us: u64, budget_us: Option<u64>) {
        if self.origin_host_us.is_none() {
            self.origin_host_us = Some(now_host_us);
            self.cursor_frames = 0;
        }
        self.active_bridge = Some(ActiveBridge {
            started_at_us: now_host_us,
            budget_us,
        });
    }

    /// Emit all zero-filled 10 ms silence packets due at `now_host_us` (`now_host_us >= target_us`),
    /// assigning contiguous sequence numbers from `next_sequence`.
    pub fn poll_silence_frames(
        &mut self,
        now_host_us: u64,
        next_sequence: &mut u64,
    ) -> Result<Vec<FramedScreenAudioPacket>, SilenceBridgeError> {
        let Some(bridge) = self.active_bridge else {
            return Err(SilenceBridgeError::NotInBridge);
        };
        if *next_sequence == 0 {
            return Err(SilenceBridgeError::InvalidSequence);
        }
        if let Some(budget_us) = bridge.budget_us
            && now_host_us.saturating_sub(bridge.started_at_us) > budget_us
        {
            return Err(SilenceBridgeError::BudgetExceeded);
        }

        let mut packets = Vec::new();
        while packets.len() < MAX_SILENCE_FRAMES_PER_POLL {
            let Some(target_us) = self.target_us() else {
                break;
            };
            if now_host_us < target_us {
                break;
            }
            let sequence = *next_sequence;
            let next_seq = sequence
                .checked_add(1)
                .ok_or(SilenceBridgeError::SequenceExhausted)?;
            *next_sequence = next_seq;
            self.cursor_frames = self.cursor_frames.saturating_add(1);
            self.total_emitted_frames = self.total_emitted_frames.saturating_add(1);
            packets.push(FramedScreenAudioPacket {
                sequence,
                capture_timestamp_us: target_us,
                samples: vec![0_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES].into_boxed_slice(),
            });
        }
        Ok(packets)
    }

    /// Compute the exact sample-frame discard or zero-pad offset required to align a newly
    /// resumed live buffer at `live_host_us` onto the bridge's `target_us` cursor.
    pub fn compute_rejoin_alignment(&self, live_host_us: u64) -> RejoinAlignment {
        let Some(target_us) = self.target_us() else {
            return RejoinAlignment::default();
        };
        match live_host_us.cmp(&target_us) {
            std::cmp::Ordering::Equal => RejoinAlignment::default(),
            std::cmp::Ordering::Less => {
                let overlap_us = target_us - live_host_us;
                let raw_frames = us_to_sample_frames(overlap_us);
                let max_frames = MAX_REJOIN_ADJUSTMENT_SAMPLE_FRAMES as u64;
                let clamped = raw_frames > max_frames;
                let discard_sample_frames = raw_frames.min(max_frames) as usize;
                let offset_us = i64::try_from(overlap_us)
                    .map(|delta| -delta)
                    .unwrap_or(i64::MIN);
                RejoinAlignment {
                    discard_sample_frames,
                    zero_pad_sample_frames: 0,
                    offset_us,
                    clamped,
                }
            }
            std::cmp::Ordering::Greater => {
                let gap_us = live_host_us - target_us;
                let raw_frames = us_to_sample_frames(gap_us);
                let max_frames = MAX_REJOIN_ADJUSTMENT_SAMPLE_FRAMES as u64;
                let clamped = raw_frames > max_frames;
                let zero_pad_sample_frames = raw_frames.min(max_frames) as usize;
                let offset_us = i64::try_from(gap_us).unwrap_or(i64::MAX);
                RejoinAlignment {
                    discard_sample_frames: 0,
                    zero_pad_sample_frames,
                    offset_us,
                    clamped,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        FramedScreenAudioPacket, HostClockSilenceBridge, MAX_REJOIN_ADJUSTMENT_SAMPLE_FRAMES,
        MAX_SCREEN_AUDIO_CHUNK_INTERLEAVED_SAMPLES, RejoinAlignment, ScreenAudioFramer,
        ScreenAudioFramingError, ScreenAudioPushError, SilenceBridgeError, StereoFadeDirection,
        StereoFadeState, apply_fade_in_stereo_i16, apply_fade_out_stereo_i16, sample_frames_to_us,
        us_to_sample_frames,
    };
    use crate::screen_audio::{
        SCREEN_AUDIO_CHANNELS, SCREEN_AUDIO_FADE_FRAMES, SCREEN_AUDIO_FRAME_DURATION_US,
        SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES, SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL,
        SCREEN_AUDIO_SAMPLE_RATE,
    };

    #[test]
    fn shared_format_constants_match_ten_millisecond_stereo_contract() {
        assert_eq!(SCREEN_AUDIO_SAMPLE_RATE, 48_000);
        assert_eq!(SCREEN_AUDIO_CHANNELS, 2);
        assert_eq!(SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL, 480);
        assert_eq!(SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES, 960);
        assert_eq!(SCREEN_AUDIO_FRAME_DURATION_US, 10_000);
        assert_eq!(SCREEN_AUDIO_FADE_FRAMES, 240);
        assert_eq!(sample_frames_to_us(480), 10_000);
        assert_eq!(sample_frames_to_us(240), 5_000);
        assert_eq!(us_to_sample_frames(10_000), 480);
        assert_eq!(us_to_sample_frames(5_000), 240);
    }

    #[test]
    fn framer_preserves_pcm_and_interpolates_timestamps_across_odd_chunk_sizes() {
        let mut framer = ScreenAudioFramer::new();
        assert_eq!(framer.next_sequence(), 1);
        assert_eq!(framer.emitted_frames(), 0);

        let base_us = 1_000_000_u64;
        // Push chunks of 100, 700, 160 stereo sample-frames (total = 960 stereo sample-frames = 2 packets).
        let chunk1: Vec<i16> = (0..200).map(|i| i as i16).collect();
        let chunk2: Vec<i16> = (200..1600).map(|i| i as i16).collect();
        let chunk3: Vec<i16> = (1600..1920).map(|i| i as i16).collect();

        let p1 = framer.push(&chunk1, base_us).expect("chunk 1 valid");
        assert!(p1.is_empty());
        assert_eq!(framer.pending_samples(), 200);
        assert_eq!(framer.pending_sample_frames(), 100);

        let t2 = base_us + sample_frames_to_us(100);
        let p2 = framer.push(&chunk2, t2).expect("chunk 2 valid");
        assert_eq!(p2.len(), 1);
        assert_eq!(p2[0].sequence(), 1);
        assert_eq!(p2[0].capture_timestamp_us(), base_us);
        assert_eq!(p2[0].samples().len(), 960);
        assert_eq!(p2[0].samples()[0], 0);
        assert_eq!(p2[0].samples()[199], 199);
        assert_eq!(p2[0].samples()[200], 200);
        assert_eq!(p2[0].samples()[959], 959);
        assert_eq!(framer.pending_sample_frames(), 320);

        let t3 = base_us + sample_frames_to_us(800);
        let p3 = framer.push(&chunk3, t3).expect("chunk 3 valid");
        assert_eq!(p3.len(), 1);
        assert_eq!(p3[0].sequence(), 2);
        assert_eq!(
            p3[0].capture_timestamp_us(),
            base_us + SCREEN_AUDIO_FRAME_DURATION_US
        );
        assert_eq!(p3[0].samples()[0], 960);
        assert_eq!(p3[0].samples()[959], 1919);
        assert_eq!(framer.pending_samples(), 0);
        assert_eq!(framer.next_sequence(), 3);
        assert_eq!(framer.emitted_frames(), 2);
    }

    #[test]
    fn framer_interpolates_multiple_packets_inside_one_large_chunk_after_pending_tail() {
        let mut framer = ScreenAudioFramer::new();
        let base_us = 5_000_000_u64;

        // 50 sample-frames pending, then 1500 sample-frames in one chunk:
        // emits 3 full packets (50+430, 480, 480) and leaves 110 sample-frames pending.
        let _ = framer
            .push(&[10; 100], base_us)
            .expect("initial partial chunk");
        let t2 = base_us + sample_frames_to_us(50);
        let packets = framer
            .push(&vec![20; 3000], t2)
            .expect("multi-frame chunk after pending");

        assert_eq!(packets.len(), 3);
        assert_eq!(packets[0].sequence(), 1);
        assert_eq!(packets[1].sequence(), 2);
        assert_eq!(packets[2].sequence(), 3);
        assert_eq!(packets[0].capture_timestamp_us(), base_us);
        assert_eq!(packets[1].capture_timestamp_us(), base_us + 10_000);
        assert_eq!(packets[2].capture_timestamp_us(), base_us + 20_000);
        assert_eq!(&packets[0].samples()[..100], &[10; 100]);
        assert_eq!(&packets[0].samples()[100..], &[20; 860]);
        assert_eq!(framer.pending_sample_frames(), 110);
    }

    #[test]
    fn framer_validates_alignment_bounds_and_preserves_sequence_on_reset_pending() {
        let mut framer = ScreenAudioFramer::new();
        assert_eq!(
            framer.push(&[0_i16; 3], 1_000),
            Err(ScreenAudioFramingError::OddSampleCount(3))
        );
        assert_eq!(
            framer.push(
                &vec![0_i16; MAX_SCREEN_AUDIO_CHUNK_INTERLEAVED_SAMPLES + 2],
                1_000
            ),
            Err(ScreenAudioFramingError::ChunkTooLarge {
                samples: MAX_SCREEN_AUDIO_CHUNK_INTERLEAVED_SAMPLES + 2,
                max_samples: MAX_SCREEN_AUDIO_CHUNK_INTERLEAVED_SAMPLES,
            })
        );
        assert!(framer.push(&[], 1_000).expect("empty chunk").is_empty());

        let emitted = framer
            .push(&vec![7; 1200], 2_000_000)
            .expect("one frame plus pending tail");
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].sequence(), 1);
        assert_eq!(framer.pending_samples(), 240);

        framer.reset_pending();
        assert_eq!(framer.pending_samples(), 0);
        assert_eq!(framer.next_sequence(), 2);

        let after_reset = framer
            .push(&vec![9; 960], 3_000_000)
            .expect("next frame after reset");
        assert_eq!(after_reset.len(), 1);
        assert_eq!(after_reset[0].sequence(), 2);
        assert_eq!(after_reset[0].capture_timestamp_us(), 3_000_000);
        assert_eq!(after_reset[0].samples(), &[9; 960]);

        let err = framer.push_with(&[0; 960], 3_010_000, |_| Err("downstream full"));
        assert_eq!(err, Err(ScreenAudioPushError::Emit("downstream full")));
    }

    #[test]
    fn framed_packet_constructor_validates_invariants() {
        assert_eq!(
            FramedScreenAudioPacket::new(0, 100, vec![0; 960].into_boxed_slice()),
            Err(ScreenAudioFramingError::InvalidSequence)
        );
        assert_eq!(
            FramedScreenAudioPacket::new(1, 100, vec![0; 958].into_boxed_slice()),
            Err(ScreenAudioFramingError::InvalidFrameLength(958))
        );
        let silence = FramedScreenAudioPacket::silence(4, 42_000).expect("valid silence");
        assert_eq!(silence.sequence(), 4);
        assert_eq!(silence.capture_timestamp_us(), 42_000);
        assert_eq!(silence.samples().len(), 960);
        assert!(silence.samples().iter().all(|&sample| sample == 0));
    }

    #[test]
    fn raised_cosine_fade_in_and_out_have_exact_endpoints_and_smooth_steps() {
        let mut frame = vec![20_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES];
        apply_fade_in_stereo_i16(&mut frame, SCREEN_AUDIO_FADE_FRAMES);

        // Start at exact silence, smoothly reach unity at frame 239, leave trailing 240 frames intact.
        assert_eq!(frame[0], 0);
        assert_eq!(frame[1], 0);
        assert_eq!(frame[(SCREEN_AUDIO_FADE_FRAMES - 1) * 2], 20_000);
        assert_eq!(frame[(SCREEN_AUDIO_FADE_FRAMES - 1) * 2 + 1], 20_000);
        assert_eq!(frame[SCREEN_AUDIO_FADE_FRAMES * 2], 20_000);
        assert_eq!(frame[SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES - 1], 20_000);

        // Check monotonicity and C1 smoothness across the 5 ms fade-in ramp.
        for i in 1..SCREEN_AUDIO_FADE_FRAMES {
            let prev = frame[(i - 1) * 2];
            let curr = frame[i * 2];
            assert!(curr >= prev, "fade-in must be non-decreasing at frame {i}");
            assert!(
                curr - prev <= 150,
                "fade-in step too steep at frame {i}: {} -> {}",
                prev,
                curr
            );
            assert_eq!(frame[i * 2], frame[i * 2 + 1]);
        }

        // Fade-out operates on the trailing 240 frames, keeping the leading 240 frames untouched.
        let mut out_frame = vec![-20_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES];
        apply_fade_out_stereo_i16(&mut out_frame, SCREEN_AUDIO_FADE_FRAMES);
        assert_eq!(out_frame[0], -20_000);
        assert_eq!(out_frame[(SCREEN_AUDIO_FADE_FRAMES - 1) * 2], -20_000);
        assert_eq!(out_frame[SCREEN_AUDIO_FADE_FRAMES * 2], -20_000);
        assert_eq!(out_frame[SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES - 2], 0);
        assert_eq!(out_frame[SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES - 1], 0);
        for i in (SCREEN_AUDIO_FADE_FRAMES + 1)..480 {
            let prev = out_frame[(i - 1) * 2];
            let curr = out_frame[i * 2];
            assert!(curr >= prev, "negative fade-out must move toward 0 at {i}");
            assert!(curr - prev <= 150);
        }
    }

    #[test]
    fn fade_helpers_handle_short_slices_extremes_and_multi_frame_stateful_ramps() {
        // Short slice smaller than fade_frames * 2 and extreme i16::MIN/MAX clamping.
        let mut short_in = vec![i16::MIN, i16::MAX, i16::MIN, i16::MAX, i16::MIN, i16::MAX];
        apply_fade_in_stereo_i16(&mut short_in, SCREEN_AUDIO_FADE_FRAMES);
        assert_eq!(short_in[0], 0);
        assert_eq!(short_in[1], 0);
        assert_eq!(short_in[4], i16::MIN);
        assert_eq!(short_in[5], i16::MAX);

        let mut short_out = vec![i16::MIN, i16::MAX, i16::MIN, i16::MAX, i16::MIN, i16::MAX];
        apply_fade_out_stereo_i16(&mut short_out, SCREEN_AUDIO_FADE_FRAMES);
        assert_eq!(short_out[0], i16::MIN);
        assert_eq!(short_out[1], i16::MAX);
        assert_eq!(short_out[4], 0);
        assert_eq!(short_out[5], 0);

        let mut single_frame = vec![12_345, -12_345];
        apply_fade_in_stereo_i16(&mut single_frame, 1);
        assert_eq!(single_frame, vec![0, 0]);

        // Stateful fade-in spanning across two chunks (100 + 200 frames for a 240-frame ramp).
        let mut fade_in = StereoFadeState::standard_fade_in();
        assert_eq!(fade_in.direction(), StereoFadeDirection::FadeIn);
        assert_eq!(fade_in.total_frames(), 240);
        let mut part_a = vec![16_000_i16; 200];
        let mut part_b = vec![16_000_i16; 400];
        assert!(!fade_in.apply(&mut part_a));
        assert_eq!(fade_in.processed_frames(), 100);
        assert_eq!(fade_in.remaining_frames(), 140);
        assert!(fade_in.apply(&mut part_b));
        assert!(fade_in.is_complete());
        assert_eq!(part_a[0], 0);
        assert_eq!(part_b[139 * 2], 16_000);
        assert_eq!(part_b[199 * 2], 16_000);

        // Stateful fade-out spanning across two chunks mutes trailing samples after completion.
        let mut fade_out = StereoFadeState::standard_fade_out();
        let mut out_a = vec![16_000_i16; 200];
        let mut out_b = vec![16_000_i16; 400];
        assert!(!fade_out.apply(&mut out_a));
        assert!(fade_out.apply(&mut out_b));
        assert_eq!(out_a[0], 16_000);
        assert_eq!(out_b[139 * 2], 0);
        assert!(out_b[140 * 2..].iter().all(|&sample| sample == 0));
    }

    #[test]
    fn silence_bridge_paces_contiguous_frames_and_enforces_rebuild_budget() {
        let mut bridge = HostClockSilenceBridge::new(50_000);
        let mut next_seq = 1_u64;

        assert_eq!(
            bridge.poll_silence_frames(1_000_000, &mut next_seq),
            Err(SilenceBridgeError::NotInBridge)
        );

        bridge.advance_live_frame(1_000_000);
        bridge.advance_live_frame(1_010_000);
        assert_eq!(bridge.target_us(), Some(1_020_000));
        assert_eq!(bridge.emitted_frames(), 2);
        next_seq = 3;

        bridge.enter_bridge(1_020_000);
        assert!(bridge.is_in_bridge());

        // Before target_us, no silence frames are due yet.
        let early = bridge
            .poll_silence_frames(1_019_999, &mut next_seq)
            .expect("within budget");
        assert!(early.is_empty());

        // At 1_045_000, frames for 1_020_000, 1_030_000, and 1_040_000 are due.
        let silence = bridge
            .poll_silence_frames(1_045_000, &mut next_seq)
            .expect("three silence frames");
        assert_eq!(silence.len(), 3);
        assert_eq!(silence[0].sequence(), 3);
        assert_eq!(silence[0].capture_timestamp_us(), 1_020_000);
        assert_eq!(silence[1].sequence(), 4);
        assert_eq!(silence[1].capture_timestamp_us(), 1_030_000);
        assert_eq!(silence[2].sequence(), 5);
        assert_eq!(silence[2].capture_timestamp_us(), 1_040_000);
        assert!(
            silence
                .iter()
                .all(|pkt| pkt.samples().len() == 960 && pkt.samples().iter().all(|&s| s == 0))
        );
        assert_eq!(next_seq, 6);
        assert_eq!(bridge.target_us(), Some(1_050_000));

        // Exceeding the 50 ms rebuild budget returns BudgetExceeded.
        assert_eq!(
            bridge.poll_silence_frames(1_070_001, &mut next_seq),
            Err(SilenceBridgeError::BudgetExceeded)
        );
    }

    #[test]
    fn standby_bridge_supports_unbounded_idle_app_pacing() {
        let mut bridge = HostClockSilenceBridge::default();
        let mut next_seq = 1_u64;

        bridge.enter_standby_bridge(10_000_000);
        assert_eq!(bridge.target_us(), Some(10_000_000));

        // Pace well beyond the 2,000 ms rebuild budget (e.g. 5 seconds of idle app standby).
        for step in 0..500_u64 {
            let now = 10_000_000 + step * SCREEN_AUDIO_FRAME_DURATION_US;
            let emitted = bridge
                .poll_silence_frames(now, &mut next_seq)
                .expect("unbounded standby never hits rebuild budget");
            assert_eq!(emitted.len(), 1);
            assert_eq!(emitted[0].sequence(), step + 1);
            assert_eq!(emitted[0].capture_timestamp_us(), now);
        }
        assert_eq!(next_seq, 501);
        assert_eq!(bridge.target_us(), Some(15_000_000));
    }

    #[test]
    fn silence_bridge_computes_exact_rejoin_overlap_discard_gap_padding_and_clamping() {
        let mut bridge = HostClockSilenceBridge::default();
        bridge.advance_live_frame(1_000_000);
        // target_us = 1_010_000
        assert_eq!(bridge.target_us(), Some(1_010_000));

        // Exact match.
        assert_eq!(
            bridge.compute_rejoin_alignment(1_010_000),
            RejoinAlignment {
                discard_sample_frames: 0,
                zero_pad_sample_frames: 0,
                offset_us: 0,
                clamped: false,
            }
        );

        // Live buffer starts 2.5 ms early (overlap -> discard 120 sample-frames = 240 samples).
        let overlap = bridge.compute_rejoin_alignment(1_007_500);
        assert_eq!(overlap.discard_sample_frames, 120);
        assert_eq!(overlap.discard_interleaved_samples(), 240);
        assert_eq!(overlap.zero_pad_sample_frames, 0);
        assert_eq!(overlap.offset_us, -2_500);
        assert!(!overlap.clamped);

        // Live buffer starts 3.0 ms late (gap -> zero-pad 144 sample-frames = 288 samples).
        let gap = bridge.compute_rejoin_alignment(1_013_000);
        assert_eq!(gap.discard_sample_frames, 0);
        assert_eq!(gap.zero_pad_sample_frames, 144);
        assert_eq!(gap.zero_pad_interleaved_samples(), 288);
        assert_eq!(gap.offset_us, 3_000);
        assert!(!gap.clamped);

        // Extreme timestamp differences clamp safely without overflow.
        let huge_gap = bridge.compute_rejoin_alignment(u64::MAX);
        assert_eq!(
            huge_gap.zero_pad_sample_frames,
            MAX_REJOIN_ADJUSTMENT_SAMPLE_FRAMES
        );
        assert!(huge_gap.clamped);
        let huge_overlap = bridge.compute_rejoin_alignment(0);
        assert_eq!(huge_overlap.discard_sample_frames, 48_000);
        assert!(huge_overlap.clamped);
    }

    #[test]
    fn live_to_bridge_to_live_transition_keeps_contiguous_sequences_and_timestamps() {
        let mut framer = ScreenAudioFramer::new();
        let mut bridge = HostClockSilenceBridge::default();
        let mut timeline = Vec::new();

        // Phase 1: Live capture emits 2 frames at 2_000_000 and 2_010_000 plus a 5 ms tail.
        let live_packets = framer
            .push(&vec![10_000_i16; 960 * 2 + 480], 2_000_000)
            .expect("live capture");
        assert_eq!(live_packets.len(), 2);
        for mut packet in live_packets {
            if packet.sequence() == 2 {
                apply_fade_out_stereo_i16(packet.samples_mut(), SCREEN_AUDIO_FADE_FRAMES);
            }
            bridge.advance_live_frame(packet.capture_timestamp_us());
            timeline.push(packet);
        }
        assert_eq!(framer.pending_sample_frames(), 240);
        assert_eq!(bridge.target_us(), Some(2_020_000));

        // Phase 2: Device switch drops partial tail without resetting sequence and bridges 30 ms.
        framer.reset_pending();
        bridge.enter_bridge(2_020_000);
        let bridge_packets = bridge
            .poll_silence_frames(2_040_000, framer.next_sequence_mut())
            .expect("bridge silence");
        assert_eq!(bridge_packets.len(), 3);
        timeline.extend(bridge_packets);
        assert_eq!(bridge.target_us(), Some(2_050_000));
        assert_eq!(framer.next_sequence(), 6);

        // Phase 3a: Resumed live capture arrives 2.5 ms late (gap -> zero-pad 120 sample-frames).
        let live_resume_us = 2_052_500_u64;
        let alignment = bridge.compute_rejoin_alignment(live_resume_us);
        assert_eq!(alignment.zero_pad_sample_frames, 120);
        let pad_start_us = bridge.target_us().expect("anchored bridge");
        let pad_packets = framer
            .push(
                &vec![0_i16; alignment.zero_pad_interleaved_samples()],
                pad_start_us,
            )
            .expect("gap padding");
        assert!(pad_packets.is_empty());

        let mut resumed_pcm = vec![12_000_i16; 960];
        apply_fade_in_stereo_i16(&mut resumed_pcm, SCREEN_AUDIO_FADE_FRAMES);
        let resumed_packets = framer
            .push(&resumed_pcm, live_resume_us)
            .expect("resumed live capture");
        assert_eq!(resumed_packets.len(), 1);
        assert_eq!(resumed_packets[0].samples()[0], 0);
        assert_eq!(
            resumed_packets[0].samples()[alignment.zero_pad_interleaved_samples()],
            0
        );
        bridge.advance_live_frame(resumed_packets[0].capture_timestamp_us());
        timeline.extend(resumed_packets);

        // Verify strictly contiguous 1..=6 sequences and exact 10 ms timestamps across all phases.
        assert_eq!(timeline.len(), 6);
        for (index, packet) in timeline.iter().enumerate() {
            assert_eq!(packet.sequence(), (index as u64) + 1);
            assert_eq!(
                packet.capture_timestamp_us(),
                2_000_000 + (index as u64) * SCREEN_AUDIO_FRAME_DURATION_US
            );
        }
        assert!(!bridge.is_in_bridge());
        assert_eq!(framer.emitted_frames(), 6);
    }

    #[test]
    fn live_to_bridge_to_live_overlap_discard_keeps_phase_and_contiguous_sequence() {
        let mut framer = ScreenAudioFramer::new();
        let mut bridge = HostClockSilenceBridge::default();

        // Live packet 1 at 4_000_000.
        let live = framer.push(&vec![5_000_i16; 960], 4_000_000).expect("live");
        assert_eq!(live.len(), 1);
        bridge.advance_live_frame(live[0].capture_timestamp_us());

        // Enter bridge and emit 2 silence frames (seq 2 @ 4_010_000, seq 3 @ 4_020_000).
        bridge.enter_bridge(4_010_000);
        let silence = bridge
            .poll_silence_frames(4_020_000, framer.next_sequence_mut())
            .expect("bridge silence");
        assert_eq!(silence.len(), 2);
        assert_eq!(silence[0].sequence(), 2);
        assert_eq!(silence[1].sequence(), 3);
        assert_eq!(bridge.target_us(), Some(4_030_000));

        // Rebuilt stream delivers 15 ms (1440 samples) starting 2.5 ms early at 4_027_500.
        let alignment = bridge.compute_rejoin_alignment(4_027_500);
        assert_eq!(alignment.discard_sample_frames, 120);
        assert_eq!(alignment.discard_interleaved_samples(), 240);

        let mut rebuilt = vec![8_000_i16; 1440];
        let trimmed = &mut rebuilt[alignment.discard_interleaved_samples()..];
        apply_fade_in_stereo_i16(trimmed, SCREEN_AUDIO_FADE_FRAMES);
        let target_us = bridge.target_us().expect("anchored bridge");
        let resumed = framer.push(trimmed, target_us).expect("resumed packet");
        assert_eq!(resumed.len(), 1);
        assert_eq!(resumed[0].sequence(), 4);
        assert_eq!(resumed[0].capture_timestamp_us(), 4_030_000);
        assert_eq!(resumed[0].samples()[0], 0);
        assert_eq!(
            resumed[0].samples()[(SCREEN_AUDIO_FADE_FRAMES - 1) * 2],
            8_000
        );
        assert_eq!(framer.pending_sample_frames(), 120);
        bridge.advance_live_frame(resumed[0].capture_timestamp_us());
        assert!(!bridge.is_in_bridge());
        assert_eq!(bridge.target_us(), Some(4_040_000));
    }
}
