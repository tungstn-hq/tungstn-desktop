//! Pure-Rust Linux screen-audio framing, standby silence bridge, stall watchdog, and rejoin state machine.

use tungstn_media::{
    FramedScreenAudioPacket, HostClockSilenceBridge, SCREEN_AUDIO_CHANNELS,
    SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US, SCREEN_AUDIO_FADE_FRAMES,
    SCREEN_AUDIO_FRAME_DURATION_US, SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES,
    SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL, ScreenAudioFramer, ScreenAudioFramingError,
    SilenceBridgeError, StereoFadeState, sample_frames_to_us,
};

use crate::capture::{ScreenAudioCaptureError, ScreenAudioPcmFrame};

/// Stall timeout before transitioning from `Active` to `StandbySilence` with a 5 ms fade-out tail.
pub(crate) const STALL_TO_STANDBY_US: u64 = 40_000;

/// Maximum accepted deviation (`±500 ms`) between a PipeWire buffer PTS / stream clock timestamp
/// and host `CLOCK_MONOTONIC` before falling back to `monotonic_now_us()`.
pub(crate) const MAX_TIMESTAMP_DEVIATION_US: u64 = 500_000;

/// Read Linux `CLOCK_MONOTONIC` in microseconds without any `unsafe` code.
pub(crate) fn monotonic_now_us() -> u64 {
    let ts = rustix::time::clock_gettime(rustix::time::ClockId::Monotonic);
    let secs = u64::try_from(ts.tv_sec).unwrap_or(0);
    let nsecs = u64::try_from(ts.tv_nsec).unwrap_or(0);
    secs.saturating_mul(1_000_000).saturating_add(nsecs / 1_000)
}

/// Choose a monotonic capture timestamp in microseconds aligned with Linux `CLOCK_MONOTONIC`.
pub(crate) fn select_capture_timestamp_us(
    pts_ns: Option<i64>,
    stream_now_ns: Option<i64>,
    fallback_now_us: u64,
) -> u64 {
    if let Some(pts_us) = pts_ns
        .and_then(|ns| u64::try_from(ns).ok())
        .filter(|&ns| ns > 0)
        .map(|ns| ns / 1_000)
        .filter(|&us| us.abs_diff(fallback_now_us) <= MAX_TIMESTAMP_DEVIATION_US)
    {
        return pts_us;
    }
    if let Some(stream_us) = stream_now_ns
        .and_then(|ns| u64::try_from(ns).ok())
        .filter(|&ns| ns > 0)
        .map(|ns| ns / 1_000)
        .filter(|&us| us.abs_diff(fallback_now_us) <= MAX_TIMESTAMP_DEVIATION_US)
    {
        return stream_us;
    }
    fallback_now_us
}

/// Operational mode of [`LinuxStreamProcessor`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinuxStreamMode {
    /// Emitting unbounded host-clock-paced 10 ms digital silence (0 apps playing or stream paused).
    StandbySilence,
    /// Live PipeWire stream resumed; waiting for first valid live PCM chunk to align and fade in.
    AwaitingRejoin,
    /// Actively framing live 48 kHz stereo PCM buffers.
    Active,
}

/// Pure-Rust continuity state machine shared by `SystemOutput` and single-`Application` capture.
pub(crate) struct LinuxStreamProcessor {
    framer: ScreenAudioFramer,
    bridge: HostClockSilenceBridge,
    mode: LinuxStreamMode,
    active_fade: Option<StereoFadeState>,
    last_sample_pair: (i16, i16),
    last_live_callback_us: Option<u64>,
    last_emitted_timestamp_us: Option<u64>,
    align_scratch: Vec<i16>,
}

impl LinuxStreamProcessor {
    /// Start in `StandbySilence` (0-app ready or paused startup) anchored at `now_us`.
    pub(crate) fn new_standby(now_us: u64) -> Self {
        let mut bridge = HostClockSilenceBridge::new(SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US);
        bridge.enter_standby_bridge(now_us);
        Self {
            framer: ScreenAudioFramer::new(),
            bridge,
            mode: LinuxStreamMode::StandbySilence,
            active_fade: None,
            last_sample_pair: (0, 0),
            last_live_callback_us: None,
            last_emitted_timestamp_us: None,
            align_scratch: Vec::with_capacity(SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES * 2),
        }
    }

    #[cfg(test)]
    pub(crate) const fn mode(&self) -> LinuxStreamMode {
        self.mode
    }

    /// Re-anchor standby silence at `now_us` right when startup completes so no frames are
    /// backlogged or emitted before the caller begins draining `recv()`.
    pub(crate) fn reanchor_standby(&mut self, now_us: u64) {
        self.framer = ScreenAudioFramer::new();
        self.bridge = HostClockSilenceBridge::new(SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US);
        self.bridge.enter_standby_bridge(now_us);
        self.mode = LinuxStreamMode::StandbySilence;
        self.active_fade = None;
        self.last_sample_pair = (0, 0);
        self.last_live_callback_us = None;
        self.last_emitted_timestamp_us = None;
    }

    /// Notify that the PipeWire stream transitioned to `Streaming` while in standby.
    pub(crate) fn mark_awaiting_rejoin(&mut self) {
        if self.mode == LinuxStreamMode::StandbySilence {
            self.mode = LinuxStreamMode::AwaitingRejoin;
        }
    }

    /// Transition cleanly into unbounded `StandbySilence`, flushing a 5 ms raised-cosine fade-out
    /// tail from `last_sample_pair` if live audio was active and clearing partial framer samples.
    pub(crate) fn enter_standby(
        &mut self,
        now_us: u64,
    ) -> Result<Vec<ScreenAudioPcmFrame>, ScreenAudioCaptureError> {
        let mut out = Vec::new();
        if self.mode == LinuxStreamMode::Active {
            self.flush_fade_out_tail(now_us, &mut out)?;
        }
        self.framer.reset_pending();
        self.active_fade = None;
        self.last_live_callback_us = None;
        if !self.bridge.is_in_bridge() {
            self.bridge.enter_standby_bridge(now_us);
        }
        self.mode = LinuxStreamMode::StandbySilence;
        Ok(out)
    }

    /// Poll the 5 ms timer: enforces the 40 ms stall watchdog in `Active` mode and emits due
    /// 10 ms silence frames in `StandbySilence` / `AwaitingRejoin`.
    pub(crate) fn poll_timer(
        &mut self,
        now_us: u64,
    ) -> Result<Vec<ScreenAudioPcmFrame>, ScreenAudioCaptureError> {
        let mut out = Vec::new();
        if self.mode == LinuxStreamMode::Active {
            if let Some(last_live_us) = self.last_live_callback_us
                && now_us.saturating_sub(last_live_us) >= STALL_TO_STANDBY_US
            {
                out = self.enter_standby(now_us)?;
            } else {
                return Ok(out);
            }
        }

        let packets = self
            .bridge
            .poll_silence_frames(now_us, self.framer.next_sequence_mut())
            .map_err(map_bridge_error)?;
        out.reserve(packets.len());
        for packet in packets {
            out.push(self.finalize_bridge_packet(packet));
        }
        Ok(out)
    }

    /// Push converted 48 kHz stereo interleaved `i16` live PCM at `live_ts_us`.
    ///
    /// When rejoining from `StandbySilence` or `AwaitingRejoin`, catches up whole 10 ms silence
    /// frames up to `live_ts_us - 10_000`, aligns phase via `compute_rejoin_alignment`, applies
    /// a 5 ms raised-cosine fade-in, and enters `Active`.
    pub(crate) fn push_live_pcm(
        &mut self,
        samples: &mut [i16],
        live_ts_us: u64,
        now_us: u64,
    ) -> Result<Vec<ScreenAudioPcmFrame>, ScreenAudioCaptureError> {
        if samples.is_empty() {
            return Ok(Vec::new());
        }
        if !samples.len().is_multiple_of(SCREEN_AUDIO_CHANNELS as usize) {
            return Err(ScreenAudioCaptureError::MisalignedPcm(
                samples.len().saturating_mul(size_of::<i16>()),
            ));
        }

        self.last_live_callback_us = Some(now_us);
        let mut out = Vec::new();

        if matches!(
            self.mode,
            LinuxStreamMode::StandbySilence | LinuxStreamMode::AwaitingRejoin
        ) {
            let catchup_us = live_ts_us.saturating_sub(SCREEN_AUDIO_FRAME_DURATION_US);
            if self
                .bridge
                .target_us()
                .is_some_and(|target_us| catchup_us >= target_us)
            {
                let silence = self
                    .bridge
                    .poll_silence_frames(catchup_us, self.framer.next_sequence_mut())
                    .map_err(map_bridge_error)?;
                for packet in silence {
                    out.push(self.finalize_bridge_packet(packet));
                }
            }

            let alignment = self.bridge.compute_rejoin_alignment(live_ts_us);
            let discard_samples = alignment.discard_interleaved_samples();
            if discard_samples >= samples.len() {
                self.mode = LinuxStreamMode::AwaitingRejoin;
                return Ok(out);
            }

            let live_slice = &mut samples[discard_samples..];
            let mut fade_in = StereoFadeState::standard_fade_in();
            if !fade_in.apply(live_slice) {
                self.active_fade = Some(fade_in);
            } else {
                self.active_fade = None;
            }

            let zero_pad_samples = alignment.zero_pad_interleaved_samples();
            self.align_scratch.clear();
            self.align_scratch
                .reserve(zero_pad_samples.saturating_add(live_slice.len()));
            self.align_scratch.resize(zero_pad_samples, 0_i16);
            self.align_scratch.extend_from_slice(live_slice);

            let rejoin_ts = self.bridge.target_us().unwrap_or(live_ts_us);
            self.framer.reset_pending();
            self.mode = LinuxStreamMode::Active;
            if let Some(pair) = tail_sample_pair(&self.align_scratch) {
                self.last_sample_pair = pair;
            }

            let mut packets = Vec::new();
            self.framer
                .push_into(&self.align_scratch, rejoin_ts, &mut packets)
                .map_err(map_framing_error)?;
            for packet in packets {
                out.push(self.finalize_live_packet(packet));
            }
            return Ok(out);
        }

        if let Some(mut fade) = self.active_fade {
            let done = fade.apply(samples);
            self.active_fade = (!done).then_some(fade);
        }
        if let Some(pair) = tail_sample_pair(samples) {
            self.last_sample_pair = pair;
        }

        let mut packets = Vec::new();
        self.framer
            .push_into(samples, live_ts_us, &mut packets)
            .map_err(map_framing_error)?;
        for packet in packets {
            out.push(self.finalize_live_packet(packet));
        }
        Ok(out)
    }

    fn flush_fade_out_tail(
        &mut self,
        now_us: u64,
        out: &mut Vec<ScreenAudioPcmFrame>,
    ) -> Result<(), ScreenAudioCaptureError> {
        let pending_frames = self.framer.pending_sample_frames();
        if pending_frames == 0 && self.last_sample_pair == (0, 0) {
            return Ok(());
        }

        let frame_samples = SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL as usize;
        let pad_frames = if pending_frames > 0 {
            let min_total = pending_frames.saturating_add(SCREEN_AUDIO_FADE_FRAMES);
            min_total.div_ceil(frame_samples) * frame_samples - pending_frames
        } else {
            frame_samples
        };

        let channels = SCREEN_AUDIO_CHANNELS as usize;
        self.align_scratch.clear();
        self.align_scratch
            .resize(pad_frames.saturating_mul(channels), 0_i16);

        let (last_l, last_r) = self.last_sample_pair;
        let ramp_frames = pad_frames.min(SCREEN_AUDIO_FADE_FRAMES);
        for frame_idx in 0..ramp_frames {
            let offset = frame_idx * channels;
            self.align_scratch[offset] = last_l;
            self.align_scratch[offset + 1] = last_r;
        }
        let mut fade_out = StereoFadeState::standard_fade_out();
        let _ = fade_out.apply(&mut self.align_scratch);

        let tail_start_us = self
            .bridge
            .target_us()
            .unwrap_or(now_us)
            .saturating_add(sample_frames_to_us(pending_frames));
        let mut packets = Vec::new();
        self.framer
            .push_into(&self.align_scratch, tail_start_us, &mut packets)
            .map_err(map_framing_error)?;
        for packet in packets {
            out.push(self.finalize_live_packet(packet));
        }
        self.last_sample_pair = (0, 0);
        Ok(())
    }

    fn finalize_live_packet(&mut self, packet: FramedScreenAudioPacket) -> ScreenAudioPcmFrame {
        let (sequence, raw_ts, samples) = packet.into_parts();
        let ts = match self.last_emitted_timestamp_us {
            Some(prev) if raw_ts <= prev => prev.saturating_add(1),
            _ => raw_ts,
        };
        self.bridge.advance_live_frame(ts);
        self.last_emitted_timestamp_us = Some(ts);
        ScreenAudioPcmFrame::from_parts(sequence, ts, samples)
    }

    fn finalize_bridge_packet(&mut self, packet: FramedScreenAudioPacket) -> ScreenAudioPcmFrame {
        let (sequence, raw_ts, samples) = packet.into_parts();
        let ts = match self.last_emitted_timestamp_us {
            Some(prev) if raw_ts <= prev => prev.saturating_add(1),
            _ => raw_ts,
        };
        self.last_emitted_timestamp_us = Some(ts);
        self.last_sample_pair = (0, 0);
        ScreenAudioPcmFrame::from_parts(sequence, ts, samples)
    }
}

fn tail_sample_pair(samples: &[i16]) -> Option<(i16, i16)> {
    let len = samples.len();
    (len >= 2).then(|| (samples[len - 2], samples[len - 1]))
}

fn map_framing_error(err: ScreenAudioFramingError) -> ScreenAudioCaptureError {
    match err {
        ScreenAudioFramingError::SequenceExhausted => ScreenAudioCaptureError::SequenceExhausted,
        ScreenAudioFramingError::OddSampleCount(n) => {
            ScreenAudioCaptureError::MisalignedPcm(n.saturating_mul(size_of::<i16>()))
        }
        ScreenAudioFramingError::ChunkTooLarge { samples, .. }
        | ScreenAudioFramingError::InvalidFrameLength(samples) => {
            ScreenAudioCaptureError::InvalidBufferRange {
                offset: 0,
                size: samples.saturating_mul(size_of::<i16>()),
                mapped: samples.saturating_mul(size_of::<i16>()),
            }
        }
        ScreenAudioFramingError::InvalidSequence => ScreenAudioCaptureError::SequenceExhausted,
    }
}

fn map_bridge_error(err: SilenceBridgeError) -> ScreenAudioCaptureError {
    match err {
        SilenceBridgeError::SequenceExhausted | SilenceBridgeError::InvalidSequence => {
            ScreenAudioCaptureError::SequenceExhausted
        }
        SilenceBridgeError::NotInBridge | SilenceBridgeError::BudgetExceeded => {
            ScreenAudioCaptureError::PipeWire {
                operation: "silence bridge",
                detail: err.to_string(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use tungstn_media::{SCREEN_AUDIO_FADE_FRAMES, SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES};

    use super::{
        LinuxStreamMode, LinuxStreamProcessor, STALL_TO_STANDBY_US, monotonic_now_us,
        select_capture_timestamp_us,
    };
    use crate::capture::ScreenAudioPcmFrame;

    fn assert_strict_continuity(frames: &[ScreenAudioPcmFrame]) {
        for (idx, frame) in frames.iter().enumerate() {
            assert_eq!(frame.sequence(), (idx + 1) as u64);
            assert_eq!(
                frame.samples().len(),
                SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES
            );
            if idx > 0 {
                assert!(
                    frame.capture_timestamp_us() > frames[idx - 1].capture_timestamp_us(),
                    "timestamps must be strictly monotonic"
                );
            }
        }
    }

    #[test]
    fn standby_rejoin_stall_fade_out_and_rejoin_keep_contiguous_sequence_and_monotonic_timestamps()
    {
        let t0 = 1_000_000_u64;
        let mut proc = LinuxStreamProcessor::new_standby(t0);
        assert_eq!(proc.mode(), LinuxStreamMode::StandbySilence);

        let mut all = Vec::new();
        // 0-app standby: poll at t0 + 25 ms emits 3 silence frames (1_000_000, 1_010_000, 1_020_000).
        all.extend(proc.poll_timer(t0 + 25_000).expect("standby silence"));
        assert_eq!(all.len(), 3);
        assert!(all.iter().all(|f| f.samples().iter().all(|&s| s == 0)));

        // App starts playing at t0 + 34 ms (4 ms gap past target 1_030_000 -> zero-pad + fade-in).
        proc.mark_awaiting_rejoin();
        let mut live1 = vec![12_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES];
        let joined = proc
            .push_live_pcm(&mut live1, t0 + 34_000, t0 + 34_000)
            .expect("rejoin live pcm");
        assert_eq!(proc.mode(), LinuxStreamMode::Active);
        assert_eq!(joined.len(), 1);
        // Leading 4 ms (192 stereo frames = 384 samples) must be zero-padded.
        assert!(joined[0].samples()[..384].iter().all(|&s| s == 0));
        // First sample after zero-pad starts fade-in at 0 and ramps upward.
        assert_eq!(joined[0].samples()[384], 0);
        assert!(joined[0].samples()[958] > 5_000);
        all.extend(joined);

        // Second live frame completes fade-in and carries full amplitude.
        let mut live2 = vec![12_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES];
        all.extend(
            proc.push_live_pcm(&mut live2, t0 + 44_000, t0 + 44_000)
                .expect("active live pcm"),
        );

        // No stall before 40 ms.
        assert!(
            proc.poll_timer(t0 + 44_000 + STALL_TO_STANDBY_US - 1_000)
                .expect("pre-stall")
                .is_empty()
        );
        assert_eq!(proc.mode(), LinuxStreamMode::Active);

        // At 40 ms stall: flushes pending live samples + 5 ms raised-cosine fade-out tail and
        // enters StandbySilence!
        let stall_frames = proc
            .poll_timer(t0 + 44_000 + STALL_TO_STANDBY_US)
            .expect("stall transition");
        assert_eq!(proc.mode(), LinuxStreamMode::StandbySilence);
        assert!(!stall_frames.is_empty());
        // First stall frame carries 192 pending live frames + 240 fade-out frames + 48 zero frames.
        let fade_tail = &stall_frames[0];
        assert_eq!(fade_tail.samples()[0], 12_000);
        let fade_end_sample = (192 + SCREEN_AUDIO_FADE_FRAMES) * 2;
        assert_eq!(fade_tail.samples()[fade_end_sample - 2], 0);
        assert!(
            fade_tail.samples()[fade_end_sample..]
                .iter()
                .all(|&s| s == 0)
        );
        all.extend(stall_frames);

        // Overlap rejoin (live_ts < target_us by 3 ms): discards leading overlap smoothly.
        let last_ts = all.last().expect("frames").capture_timestamp_us();
        let mut live3 = vec![8_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES * 2];
        all.extend(
            proc.push_live_pcm(&mut live3, last_ts + 7_000, last_ts + 10_000)
                .expect("overlap rejoin"),
        );
        assert_eq!(proc.mode(), LinuxStreamMode::Active);
        assert_strict_continuity(&all);
    }

    #[test]
    fn clock_monotonic_and_timestamp_selection_guard_against_bogus_pts() {
        let now1 = monotonic_now_us();
        let now2 = monotonic_now_us();
        assert!(now2 >= now1);

        let fallback = 50_000_000_u64;
        // Valid monotonic PTS within ±500 ms is accepted.
        assert_eq!(
            select_capture_timestamp_us(Some(50_005_000_000), Some(50_001_000_000), fallback),
            50_005_000
        );
        // Bogus epoch-0 PTS falls back to stream.time().now().
        assert_eq!(
            select_capture_timestamp_us(Some(10_000_000), Some(50_002_000_000), fallback),
            50_002_000
        );
        // Both bogus fall back to host CLOCK_MONOTONIC.
        assert_eq!(
            select_capture_timestamp_us(Some(0), Some(-1), fallback),
            fallback
        );
    }

    #[test]
    fn stall_fade_out_with_zero_pending_samples_ramps_from_last_sample_pair_to_silence() {
        let t0 = 2_000_000_u64;
        let mut proc = LinuxStreamProcessor::new_standby(t0);
        // Push exact 10 ms frame aligned at t0 -> zero pending samples in framer.
        let mut live = vec![10_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES];
        let active = proc.push_live_pcm(&mut live, t0, t0).expect("aligned live");
        assert_eq!(active.len(), 1);
        assert_eq!(proc.mode(), LinuxStreamMode::Active);

        let stall = proc
            .poll_timer(t0 + STALL_TO_STANDBY_US)
            .expect("stall fade-out");
        assert_eq!(proc.mode(), LinuxStreamMode::StandbySilence);
        assert!(!stall.is_empty());
        let fade_frame = &stall[0];
        assert_eq!(fade_frame.samples()[0], 10_000);
        let fade_end = SCREEN_AUDIO_FADE_FRAMES * 2;
        assert_eq!(fade_frame.samples()[fade_end - 2], 0);
        assert!(fade_frame.samples()[fade_end..].iter().all(|&s| s == 0));
    }
}
