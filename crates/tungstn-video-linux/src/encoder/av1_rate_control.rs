use std::collections::VecDeque;

use cros_codecs::encoder::Tunings;

use super::rate_control::{realtime_tunings, realtime_vbv_tunings};

// AV1 qindex increases as quality decreases (0..=255).
const AV1_VBV_MS: u32 = 250;
const AV1_MAX_FRAME_MULT: u32 = 6;
const ACTIVE_MIN_QINDEX: u32 = 24;
const MAX_QINDEX: u32 = 255;

struct SubmittedFrame {
    timestamp_ns: u64,
    budget_bits: u64,
    effective_min_qindex: u32,
    overshoot_floor_qindex: u32,
}

#[derive(Clone, Copy)]
struct WindowSample {
    raw_bits: u64,
    budget_bits: u64,
}

/// Three-layer AV1 rate controller supplementing VA-API hardware CBR:
/// 1. Active perceptual freedom (`ACTIVE_MIN_QINDEX = 24`) with bpp-scaled startup floor.
/// 2. Unsigned 250 ms leaky-bucket VBV + 1 s rolling compliance window + watermark deadzone
///    and keyframe amortization.
/// 3. Fill-gated quiescence anti-windup guard for static-to-noise transitions.
pub(super) struct Av1RateControl {
    width: u32,
    height: u32,
    bitrate_bps: u64,
    framerate: u32,
    overshoot_floor_qindex: u32,
    quiescence_guard_qindex: u32,
    bucket_bits: u64,
    pending_amortized_bits: u64,
    pending_amortized_frames: u32,
    recovery_frames: u32,
    quiescent_frames: u32,
    quiescence_release_frames: u32,
    quiescence_heavy_handoff: bool,
    frames_since_telemetry: u32,
    window_1s: VecDeque<WindowSample>,
    window_1s_bits: u128,
    window_1s_budget_bits: u128,
    window_250ms: VecDeque<WindowSample>,
    window_250ms_bits: u128,
    window_250ms_budget_bits: u128,
    submitted: VecDeque<SubmittedFrame>,
}

impl Av1RateControl {
    pub(super) fn new(width: u32, height: u32, bitrate_bps: u64, framerate: u32) -> Self {
        let initial_floor =
            initial_min_qindex(bits_per_pixel(width, height, bitrate_bps, framerate));
        Self {
            width,
            height,
            bitrate_bps,
            framerate,
            overshoot_floor_qindex: initial_floor,
            quiescence_guard_qindex: ACTIVE_MIN_QINDEX,
            bucket_bits: 0,
            pending_amortized_bits: 0,
            pending_amortized_frames: 0,
            recovery_frames: 0,
            quiescent_frames: 0,
            quiescence_release_frames: 0,
            quiescence_heavy_handoff: false,
            frames_since_telemetry: 0,
            window_1s: VecDeque::new(),
            window_1s_bits: 0,
            window_1s_budget_bits: 0,
            window_250ms: VecDeque::new(),
            window_250ms_bits: 0,
            window_250ms_budget_bits: 0,
            submitted: VecDeque::new(),
        }
    }

    pub(super) fn bitrate_bps(&self) -> u64 {
        self.bitrate_bps
    }

    pub(super) fn framerate(&self) -> u32 {
        self.framerate
    }

    pub(super) fn effective_min_qindex(&self, force_keyframe: bool) -> u32 {
        if force_keyframe {
            let keyframe_quiescence_cap =
                self.quiescence_guard_qindex.min(self.initial_min_qindex());
            self.overshoot_floor_qindex.max(keyframe_quiescence_cap)
        } else {
            self.overshoot_floor_qindex
                .max(self.quiescence_guard_qindex)
        }
    }

    pub(super) fn tunings_for_frame(&self, force_keyframe: bool) -> Tunings {
        let base = if !force_keyframe && self.quiescence_guard_qindex > ACTIVE_MIN_QINDEX {
            // While quiescent, keep hardware HRD tight so VCN cannot accumulate an empty
            // 250 ms buffer credit that unleashes a multi-megabyte burst on an abrupt scene cut.
            // Forced keyframes and active motion always use the full 250 ms VBV window.
            realtime_tunings(self.bitrate_bps, self.framerate)
        } else {
            realtime_vbv_tunings(
                self.bitrate_bps,
                self.framerate,
                AV1_VBV_MS,
                AV1_MAX_FRAME_MULT,
            )
        };
        Tunings {
            min_quality: self.effective_min_qindex(force_keyframe),
            ..base
        }
    }

    pub(super) fn set_rate(&mut self, bitrate_bps: u64, framerate: u32) {
        if (self.bitrate_bps, self.framerate) == (bitrate_bps, framerate) {
            return;
        }
        let old_bps = self.bitrate_bps;
        let old_b_max = self.vbv_bits();
        let fill_before = self.bucket_bits as f64 / old_b_max as f64;
        let rolling_250ms_bps = self.rolling_250ms_bps();

        self.bitrate_bps = bitrate_bps;
        self.framerate = framerate;
        self.trim_windows();

        let new_b_max = self.vbv_bits();
        if new_b_max < old_b_max {
            // Preserve fractional VBV occupancy and amortized keyframe share across downward
            // rate drops so healthy fill from a higher bitrate does not overflow the tighter
            // bucket and falsely ratchet min_qindex on compliant frames.
            self.bucket_bits = ((u128::from(self.bucket_bits) * u128::from(new_b_max))
                / u128::from(old_b_max))
            .min(u128::from(u64::MAX)) as u64;
            self.pending_amortized_bits = ((u128::from(self.pending_amortized_bits)
                * u128::from(new_b_max))
                / u128::from(old_b_max))
            .min(u128::from(u64::MAX)) as u64;
        }

        let upward_gt_5pct =
            u128::from(bitrate_bps).saturating_mul(100) > u128::from(old_bps).saturating_mul(105);
        let downward_gt_5pct =
            u128::from(bitrate_bps).saturating_mul(100) < u128::from(old_bps).saturating_mul(95);

        if upward_gt_5pct && fill_before < 0.30 {
            let ratio = bitrate_bps as f64 / old_bps.max(1) as f64;
            let delta_q = (24.0 * ratio.log2()).round().clamp(0.0, 48.0) as u32;
            // Relax overshoot pressure only; keep any active quiescence guard intact while still.
            self.overshoot_floor_qindex = self
                .overshoot_floor_qindex
                .saturating_sub(delta_q)
                .max(ACTIVE_MIN_QINDEX);
        } else if bitrate_bps < old_bps {
            if downward_gt_5pct {
                self.recovery_frames = 0;
            }
            if u128::from(rolling_250ms_bps).saturating_mul(100)
                > u128::from(bitrate_bps).saturating_mul(115)
            {
                let ratio = rolling_250ms_bps as f64 / bitrate_bps.max(1) as f64;
                let increase = (ratio.log2() * 18.0).ceil().clamp(6.0, 36.0) as u32;
                self.overshoot_floor_qindex = self
                    .overshoot_floor_qindex
                    .saturating_add(increase)
                    .min(MAX_QINDEX);
                self.recovery_frames = 0;
            }
        }
    }

    pub(super) fn submitted(&mut self, timestamp_ns: u64, force_keyframe: bool) {
        self.submitted.push_back(SubmittedFrame {
            timestamp_ns,
            budget_bits: frame_budget_bits(self.bitrate_bps, self.framerate),
            effective_min_qindex: self.effective_min_qindex(force_keyframe),
            overshoot_floor_qindex: self.overshoot_floor_qindex,
        });
    }

    pub(super) fn encoded(
        &mut self,
        timestamp_ns: u64,
        bytes: usize,
        is_keyframe: bool,
        actual_base_q_idx: u8,
    ) {
        let Some(index) = self
            .submitted
            .iter()
            .position(|frame| frame.timestamp_ns == timestamp_ns)
        else {
            return;
        };
        let frame = self.submitted.remove(index).expect("submitted frame");
        let raw_bits = (bytes as u64).saturating_mul(8);
        let frame_budget = frame.budget_bits;
        let b_max = self.vbv_bits();
        let previous_effective_min_qindex = self.effective_min_qindex(false);

        // Drain any pending keyframe amortization installment before adding new frames.
        let amortized_installment = if self.pending_amortized_frames > 0 {
            let installment = self
                .pending_amortized_bits
                .div_ceil(u64::from(self.pending_amortized_frames));
            self.pending_amortized_bits = self.pending_amortized_bits.saturating_sub(installment);
            self.pending_amortized_frames -= 1;
            installment
        } else {
            0
        };

        let effective_bits = if is_keyframe {
            let kf_allowance = b_max.min(frame_budget.saturating_mul(10));
            let amortized = raw_bits.min(kf_allowance);
            let immediate_excess = raw_bits.saturating_sub(kf_allowance);
            let spread_frames = (self.framerate / 2).max(1);
            self.pending_amortized_bits = self.pending_amortized_bits.saturating_add(amortized);
            self.pending_amortized_frames = spread_frames;
            immediate_excess.saturating_add(amortized_installment)
        } else {
            raw_bits.saturating_add(amortized_installment)
        };

        // Unsigned leaky bucket: quiet frames drain prior debt but never bank silence credit.
        self.bucket_bits = self
            .bucket_bits
            .saturating_add(effective_bits)
            .saturating_sub(frame_budget);

        // 100% of raw bits always enters both rolling compliance/utilization windows.
        self.record_window_sample(WindowSample {
            raw_bits,
            budget_bits: frame_budget,
        });

        // Layer 2: Watermark response over the 250 ms VBV bucket and 1 s rolling window.
        let window_1s_cap = self.framerate.max(1) as usize;
        let missing_slots = window_1s_cap.saturating_sub(self.window_1s.len()) as u128;
        let effective_1s_budget_bits = self
            .window_1s_budget_bits
            .saturating_add(missing_slots.saturating_mul(u128::from(frame_budget)))
            .max(1);

        let fill = self.bucket_bits as f64 / b_max as f64;
        let rolling_1s_over_budget = self.window_1s_bits > effective_1s_budget_bits;
        let rolling_1s_high =
            self.window_1s_bits.saturating_mul(100) > effective_1s_budget_bits.saturating_mul(92);
        let rolling_1s_headroom =
            self.window_1s_bits.saturating_mul(100) < effective_1s_budget_bits.saturating_mul(90);
        let cap_250ms = self.framerate.div_ceil(4).max(1) as usize;
        let missing_250ms_slots = cap_250ms.saturating_sub(self.window_250ms.len()) as u128;
        let effective_250ms_budget_bits = self
            .window_250ms_budget_bits
            .saturating_add(missing_250ms_slots.saturating_mul(u128::from(frame_budget)))
            .max(1);
        let rolling_250ms_over = self.window_250ms_bits > effective_250ms_budget_bits;
        let rolling_250ms_hot = self.window_250ms_bits.saturating_mul(100)
            > effective_250ms_budget_bits.saturating_mul(95);
        let sustained_bucket_pressure =
            (fill > 0.08 && rolling_250ms_over) || (fill > 0.45 && rolling_250ms_hot);
        let frame_over_125pct =
            u128::from(raw_bits).saturating_mul(4) > u128::from(frame_budget).saturating_mul(5);
        let effective_over_budget = raw_bits > frame_budget || effective_bits > frame_budget;

        if (fill > 1.0 && effective_over_budget)
            || (rolling_1s_over_budget && effective_over_budget)
            || (rolling_1s_high && frame_over_125pct && fill > 0.30)
        {
            let pressure = (raw_bits as f64 / frame_budget as f64).max(1.0 + fill);
            let increase = (pressure.log2() * 14.0).ceil().clamp(6.0, 44.0) as u32;
            self.overshoot_floor_qindex = self.overshoot_floor_qindex.max(
                frame
                    .effective_min_qindex
                    .saturating_add(increase)
                    .min(MAX_QINDEX),
            );
            self.recovery_frames = 0;
        } else if (fill > 0.65 || sustained_bucket_pressure) && effective_over_budget {
            let fill_increase = if fill > 0.65 {
                let t = ((fill - 0.65) / 0.35).clamp(0.0, 1.0);
                (4.0 + t * 8.0).round() as u32
            } else {
                0
            };
            let window_increase = if sustained_bucket_pressure {
                let ratio = (self.window_250ms_bits as f64 / effective_250ms_budget_bits as f64)
                    .max(1.0 + fill);
                (ratio.log2() * 20.0).ceil().clamp(6.0, 24.0) as u32
            } else {
                0
            };
            let increase = fill_increase.max(window_increase);
            self.overshoot_floor_qindex = self.overshoot_floor_qindex.max(
                frame
                    .effective_min_qindex
                    .saturating_add(increase)
                    .min(MAX_QINDEX),
            );
            self.recovery_frames = 0;
        } else if fill >= 0.30 {
            self.recovery_frames = 0;
        } else if rolling_1s_headroom && frame.overshoot_floor_qindex == self.overshoot_floor_qindex
        {
            self.recovery_frames = self.recovery_frames.saturating_add(1);
            if self.recovery_frames >= self.framerate.div_ceil(10).max(1) {
                let util_250ms =
                    self.window_250ms_bits as f64 / self.window_250ms_budget_bits.max(1) as f64;
                let decrease = if util_250ms < 0.50 {
                    16
                } else if util_250ms < 0.75 {
                    8
                } else if util_250ms < 0.90 {
                    4
                } else {
                    0
                };
                if decrease > 0 {
                    self.overshoot_floor_qindex = self
                        .overshoot_floor_qindex
                        .saturating_sub(decrease)
                        .max(ACTIVE_MIN_QINDEX);
                }
                self.recovery_frames = 0;
            }
        } else {
            self.recovery_frames = 0;
        }

        // Layer 3: Fill-gated quiescence anti-windup guard.
        if !is_keyframe {
            let quiescent_threshold_bits = frame_budget / 12;
            let motion_threshold_bits = frame_budget / 8;
            if raw_bits < quiescent_threshold_bits {
                self.quiescent_frames = self.quiescent_frames.saturating_add(1);
                self.quiescence_release_frames = 0;
                self.quiescence_heavy_handoff = false;
                let engage_frames = (self.framerate / 6).max(1);
                if self.quiescent_frames >= engage_frames {
                    let target = self.quiescence_target_qindex();
                    if self.quiescence_guard_qindex < target {
                        let ramp_frames = self.framerate.div_ceil(10).max(1);
                        let step = target
                            .saturating_sub(ACTIVE_MIN_QINDEX)
                            .div_ceil(ramp_frames)
                            .max(1);
                        self.quiescence_guard_qindex = self
                            .quiescence_guard_qindex
                            .saturating_add(step)
                            .min(target);
                    }
                }
            } else if raw_bits >= motion_threshold_bits {
                self.quiescent_frames = 0;
                if self.quiescence_guard_qindex > ACTIVE_MIN_QINDEX {
                    let heavy_frame = self.bucket_bits >= b_max / 4
                        || u128::from(raw_bits).saturating_mul(2)
                            >= u128::from(frame_budget).saturating_mul(3);
                    if heavy_frame {
                        self.quiescence_heavy_handoff = true;
                    }
                    if !self.quiescence_heavy_handoff && raw_bits <= frame_budget {
                        self.quiescence_guard_qindex = self
                            .quiescence_guard_qindex
                            .saturating_sub(32)
                            .max(ACTIVE_MIN_QINDEX);
                        self.quiescence_release_frames = 0;
                    } else if self.bucket_bits < b_max.saturating_mul(3) / 10 {
                        self.quiescence_release_frames =
                            self.quiescence_release_frames.saturating_add(1);
                        if self.quiescence_release_frames >= self.framerate.div_ceil(10).max(1) {
                            self.quiescence_guard_qindex = self
                                .quiescence_guard_qindex
                                .saturating_sub(8)
                                .max(ACTIVE_MIN_QINDEX);
                            self.quiescence_release_frames = 0;
                        }
                    } else {
                        self.quiescence_release_frames = 0;
                    }
                    if self.quiescence_guard_qindex == ACTIVE_MIN_QINDEX {
                        self.quiescence_heavy_handoff = false;
                    }
                } else {
                    self.quiescence_release_frames = 0;
                    self.quiescence_heavy_handoff = false;
                }
            }
        }

        let effective_min_qindex = self.effective_min_qindex(false);
        self.frames_since_telemetry = self.frames_since_telemetry.saturating_add(1);
        if effective_min_qindex != previous_effective_min_qindex
            || self.frames_since_telemetry >= self.framerate.max(1)
        {
            self.frames_since_telemetry = 0;
            tracing::debug!(
                timestamp_ns,
                actual_base_q_idx,
                effective_min_qindex,
                overshoot_floor = self.overshoot_floor_qindex,
                quiescence_guard = self.quiescence_guard_qindex,
                rolling_1s_bps = self.rolling_1s_bps(),
                bucket_bits = self.bucket_bits,
                target_bitrate_bps = self.bitrate_bps,
                is_keyframe,
                encoded_bits = raw_bits,
                "AV1 rate control telemetry"
            );
        }
    }

    fn bpp(&self) -> f64 {
        bits_per_pixel(self.width, self.height, self.bitrate_bps, self.framerate)
    }

    fn initial_min_qindex(&self) -> u32 {
        initial_min_qindex(self.bpp())
    }

    fn quiescence_target_qindex(&self) -> u32 {
        quiescence_target_qindex(self.bpp())
    }

    fn vbv_bits(&self) -> u64 {
        u64::from(
            realtime_vbv_tunings(
                self.bitrate_bps,
                self.framerate,
                AV1_VBV_MS,
                AV1_MAX_FRAME_MULT,
            )
            .rc_buffer_size
            .expect("AV1 VBV buffer size"),
        )
    }

    fn record_window_sample(&mut self, sample: WindowSample) {
        self.window_1s.push_back(sample);
        self.window_1s_bits = self
            .window_1s_bits
            .saturating_add(u128::from(sample.raw_bits));
        self.window_1s_budget_bits = self
            .window_1s_budget_bits
            .saturating_add(u128::from(sample.budget_bits));

        self.window_250ms.push_back(sample);
        self.window_250ms_bits = self
            .window_250ms_bits
            .saturating_add(u128::from(sample.raw_bits));
        self.window_250ms_budget_bits = self
            .window_250ms_budget_bits
            .saturating_add(u128::from(sample.budget_bits));

        self.trim_windows();
    }

    fn trim_windows(&mut self) {
        let cap_1s = self.framerate.max(1) as usize;
        while self.window_1s.len() > cap_1s {
            if let Some(oldest) = self.window_1s.pop_front() {
                self.window_1s_bits = self
                    .window_1s_bits
                    .saturating_sub(u128::from(oldest.raw_bits));
                self.window_1s_budget_bits = self
                    .window_1s_budget_bits
                    .saturating_sub(u128::from(oldest.budget_bits));
            }
        }

        let cap_250ms = self.framerate.div_ceil(4).max(1) as usize;
        while self.window_250ms.len() > cap_250ms {
            if let Some(oldest) = self.window_250ms.pop_front() {
                self.window_250ms_bits = self
                    .window_250ms_bits
                    .saturating_sub(u128::from(oldest.raw_bits));
                self.window_250ms_budget_bits = self
                    .window_250ms_budget_bits
                    .saturating_sub(u128::from(oldest.budget_bits));
            }
        }
    }

    fn rolling_1s_bps(&self) -> u64 {
        if self.window_1s.is_empty() {
            return 0;
        }
        (self
            .window_1s_bits
            .saturating_mul(u128::from(self.framerate.max(1)))
            / self.window_1s.len() as u128)
            .min(u128::from(u64::MAX)) as u64
    }

    fn rolling_250ms_bps(&self) -> u64 {
        if self.window_250ms.is_empty() {
            return 0;
        }
        (self
            .window_250ms_bits
            .saturating_mul(u128::from(self.framerate.max(1)))
            / self.window_250ms.len() as u128)
            .min(u128::from(u64::MAX)) as u64
    }
}

fn frame_budget_bits(bitrate_bps: u64, framerate: u32) -> u64 {
    let encoder_bitrate = bitrate_bps.saturating_sub(bitrate_bps.div_ceil(20)).max(1);
    (encoder_bitrate / u64::from(framerate)).max(1)
}

fn bits_per_pixel(width: u32, height: u32, bitrate_bps: u64, framerate: u32) -> f64 {
    let pixels = (u64::from(width).saturating_mul(u64::from(height))).max(1);
    bitrate_bps as f64 / (pixels as f64 * f64::from(framerate.max(1)))
}

fn initial_min_qindex(bpp: f64) -> u32 {
    if bpp >= 0.05 {
        64
    } else if bpp >= 0.02 {
        let t = (0.05 - bpp) / (0.05 - 0.02);
        (64.0 + t * (112.0 - 64.0)).round() as u32
    } else {
        let t = ((0.02 - bpp) / (0.02 - 0.005)).clamp(0.0, 1.0);
        (112.0 + t * (144.0 - 112.0)).round() as u32
    }
}

fn quiescence_target_qindex(bpp: f64) -> u32 {
    // Calibrated empirically on RX 9070 XT / Mesa 26.3.2: keeps abrupt flat-to-color-noise
    // bursts within the rolling 1 s budget across 10..50 Mbps while forced keyframes still
    // cap at initial_min_qindex(bpp) and clean motion fast-disengages by -32/frame (~83 ms).
    if bpp >= 0.08 {
        164
    } else if bpp >= 0.02 {
        156
    } else {
        160
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const UHD_WIDTH: u32 = 3_840;
    const UHD_HEIGHT: u32 = 2_160;

    fn frame(control: &mut Av1RateControl, bytes: usize) {
        frame_with(control, bytes, false, 64);
    }

    fn frame_with(control: &mut Av1RateControl, bytes: usize, is_keyframe: bool, base_q_idx: u8) {
        control.submitted(0, is_keyframe);
        control.encoded(0, bytes, is_keyframe, base_q_idx);
    }

    fn budget_bytes(control: &Av1RateControl) -> usize {
        (frame_budget_bits(control.bitrate_bps(), control.framerate()) / 8) as usize
    }

    fn vbv_bytes(control: &Av1RateControl) -> usize {
        (control.vbv_bits() / 8) as usize
    }

    #[test]
    fn initial_min_qindex_interpolates_smoothly_across_bpp_bands() {
        assert_eq!(initial_min_qindex(0.10), 64);
        assert_eq!(initial_min_qindex(0.05), 64);
        assert_eq!(initial_min_qindex(0.035), 88);
        assert_eq!(initial_min_qindex(0.02), 112);
        assert_eq!(initial_min_qindex(0.0125), 128);
        assert_eq!(initial_min_qindex(0.005), 144);
        assert_eq!(initial_min_qindex(0.001), 144);
    }

    #[test]
    fn overshoot_increases_compression_without_changing_bitrate_or_cadence() {
        for fps in [1, 30, 60, 144, 240] {
            let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 50_000_000, fps);
            let initial = control.tunings_for_frame(false);
            let burst_bytes = vbv_bytes(&control) + budget_bytes(&control) * 2;
            frame(&mut control, burst_bytes);
            let compressed = control.tunings_for_frame(false);
            assert!(compressed.min_quality > initial.min_quality);
            assert_eq!(compressed.rate_control, initial.rate_control);
            assert_eq!(compressed.framerate, fps);
            assert_eq!(compressed.max_frame_size, initial.max_frame_size);
            assert_eq!(compressed.rc_buffer_size, initial.rc_buffer_size);
            assert_eq!(compressed.max_quality, initial.max_quality);
        }
    }

    #[test]
    fn ordinary_cbr_variation_does_not_ratchet_the_quality_floor() {
        let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 50_000_000, 60);
        let initial = control.overshoot_floor_qindex;
        let budget = budget_bytes(&control);
        for _ in 0..120 {
            frame(&mut control, budget * 3 / 2);
            frame(&mut control, budget / 2);
        }
        assert!(control.overshoot_floor_qindex <= initial);
    }

    #[test]
    fn quiet_frames_cannot_bank_credit_for_a_scene_change() {
        let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 50_000_000, 60);
        for _ in 0..600 {
            frame(&mut control, 100);
        }
        let before_burst = control.tunings_for_frame(false).min_quality;
        let burst = vbv_bytes(&control) + budget_bytes(&control) * 2;
        frame(&mut control, burst);
        assert!(control.tunings_for_frame(false).min_quality > before_burst);
        assert!(control.overshoot_floor_qindex > before_burst);
    }

    #[test]
    fn bimodal_4k_desktop_relaxes_to_active_floor_without_spiking() {
        // 2 Mbps / 60 fps desktop stream: 55x 300 B + 5x 17 KB per second (~812 kbps).
        // Under a 1-frame overshoot bucket, each 17 KB frame ratcheted min_qindex to 189..255.
        let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 2_000_000, 60);
        let initial_floor = control.overshoot_floor_qindex;
        let mut peak_overshoot_floor = initial_floor;
        let mut peak_effective_min_q = control.effective_min_qindex(false);

        for _second in 0..5 {
            for frame_idx in 0..60 {
                let bytes = if frame_idx % 12 == 0 { 17_000 } else { 300 };
                frame(&mut control, bytes);
                peak_overshoot_floor = peak_overshoot_floor.max(control.overshoot_floor_qindex);
                peak_effective_min_q =
                    peak_effective_min_q.max(control.effective_min_qindex(false));
            }
        }

        // Overshoot floor must relax completely to ACTIVE_MIN_QINDEX (24) and never spike.
        assert_eq!(control.overshoot_floor_qindex, ACTIVE_MIN_QINDEX);
        assert_eq!(peak_overshoot_floor, initial_floor);
        // Effective qindex never spikes into the old 189..255 runaway band.
        assert!(peak_effective_min_q <= 164);

        // Once clean desktop motion frames arrive (< 2x budget), effective min_qindex rapidly hits 24.
        let clean_motion_bytes = budget_bytes(&control) / 2;
        for _ in 0..5 {
            frame(&mut control, clean_motion_bytes);
        }
        assert_eq!(control.effective_min_qindex(false), ACTIVE_MIN_QINDEX);
    }

    #[test]
    fn keyframe_amortization_absorbs_normal_keyframes_but_catches_pathological_ones() {
        // Normal 178 KB keyframe at 30 Mbps / 60 fps -> zero overshoot spike.
        let mut normal = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 30_000_000, 60);
        let initial = normal.overshoot_floor_qindex;
        let active_budget = budget_bytes(&normal);
        for _ in 0..60 {
            frame(&mut normal, active_budget * 7 / 10);
        }
        let before_kf = normal.overshoot_floor_qindex;
        frame_with(&mut normal, 178 * 1024, true, 64);
        assert_eq!(normal.overshoot_floor_qindex, before_kf);
        for _ in 0..30 {
            frame(&mut normal, active_budget * 7 / 10);
        }
        assert!(normal.overshoot_floor_qindex <= before_kf);
        assert!(normal.overshoot_floor_qindex <= initial);

        // Pathological 3 MB keyframe at 10 Mbps / 60 fps -> immediate excess spikes floor.
        let mut pathological = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 10_000_000, 60);
        let initial_low = pathological.overshoot_floor_qindex;
        frame_with(&mut pathological, 3 * 1024 * 1024, true, 128);
        assert!(pathological.overshoot_floor_qindex > initial_low);
    }

    #[test]
    fn quiescence_guard_engages_caps_forced_keyframes_and_releases_by_motion_severity() {
        let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 30_000_000, 60);
        let budget = budget_bytes(&control);

        // Drive overshoot_floor down to 24 with clean low-bitrate active motion first.
        for _ in 0..60 {
            frame(&mut control, budget / 4);
        }
        assert_eq!(control.overshoot_floor_qindex, ACTIVE_MIN_QINDEX);
        assert_eq!(control.quiescence_guard_qindex, ACTIVE_MIN_QINDEX);

        // Fewer than 10 frames (~167 ms) of stillness must not engage the guard.
        for _ in 0..9 {
            frame(&mut control, 100);
        }
        assert_eq!(control.quiescence_guard_qindex, ACTIVE_MIN_QINDEX);

        // Sustained stillness engages the guard to bpp-scaled target (156 at 30 Mbps 4K60).
        for _ in 0..15 {
            frame(&mut control, 100);
        }
        assert_eq!(control.quiescence_guard_qindex, 156);
        assert_eq!(control.effective_min_qindex(false), 156);
        // Forced keyframe during stillness is capped at initial_min_qindex (64 at 30 Mbps 4K60).
        assert_eq!(control.effective_min_qindex(true), 64);

        // Clean desktop motion (< 25% bucket, <= 1x frame budget) fast-disengages by -32/frame.
        frame(&mut control, budget / 2);
        assert_eq!(control.quiescence_guard_qindex, 124);
        frame(&mut control, budget / 2);
        assert_eq!(control.quiescence_guard_qindex, 92);
        frame(&mut control, budget / 2);
        assert_eq!(control.quiescence_guard_qindex, 60);
        frame(&mut control, budget / 2);
        assert_eq!(control.quiescence_guard_qindex, 28);
        frame(&mut control, budget / 2);
        assert_eq!(control.quiescence_guard_qindex, ACTIVE_MIN_QINDEX);

        // Re-engage quiescence guard, then hit a heavy burst (>= 1.5x frame budget).
        for _ in 0..25 {
            frame(&mut control, 100);
        }
        assert_eq!(control.quiescence_guard_qindex, 156);
        // Push bucket into [25%, 30%) fill (4 * frame_budget out of 15 = 26.7%).
        frame(&mut control, budget * 5);
        assert_eq!(control.quiescence_guard_qindex, 156);
        // Sustained moderate frames keeping bucket at 26.7% step down -8 every 100 ms (6 frames).
        for _ in 0..4 {
            frame(&mut control, budget);
        }
        assert_eq!(control.quiescence_guard_qindex, 156);
        frame(&mut control, budget);
        assert_eq!(control.quiescence_guard_qindex, 148);
    }

    #[test]
    fn old_gpu_outputs_do_not_repeatedly_apply_the_same_quality_increase() {
        let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 50_000_000, 60);
        let burst = vbv_bytes(&control) + budget_bytes(&control) * 5;
        for timestamp in 0..3 {
            control.submitted(timestamp, false);
        }
        control.encoded(0, burst, false, 64);
        let compressed = control.overshoot_floor_qindex;
        control.encoded(1, burst, false, 64);
        control.encoded(2, burst, false, 64);
        assert_eq!(control.overshoot_floor_qindex, compressed);

        // A newly submitted frame that still overshoots at the raised floor tightens further.
        frame(&mut control, burst);
        assert!(control.overshoot_floor_qindex > compressed);
    }

    #[test]
    fn rate_ticks_do_not_wipe_recovery_and_asymmetric_set_rate_adapts_cleanly() {
        // Minor +-2% rate ticks must not reset recovery_frames.
        let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 30_000_000, 60);
        let initial = control.overshoot_floor_qindex;
        let budget = budget_bytes(&control);
        for tick in 0..6 {
            let rate = if tick % 2 == 0 {
                30_600_000
            } else {
                29_400_000
            };
            control.set_rate(rate, 60);
            frame(&mut control, budget / 4);
        }
        assert!(control.overshoot_floor_qindex < initial);

        // Upward step (> +5%, fill < 0.30) snaps overshoot floor down (capped at 48)
        // without disarming an active quiescence guard.
        let mut up = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 10_000_000, 60);
        let burst = vbv_bytes(&up) + budget_bytes(&up) * 2;
        frame(&mut up, burst);
        // Drain bucket and engage quiescence guard while overshoot floor remains elevated.
        for _ in 0..30 {
            frame(&mut up, 100);
        }
        let guard_before = up.quiescence_guard_qindex;
        assert!(guard_before > ACTIVE_MIN_QINDEX);
        up.overshoot_floor_qindex = 180;
        up.bucket_bits = 0;
        up.set_rate(50_000_000, 60); // 5x jump -> delta_q capped at 48.
        assert_eq!(up.overshoot_floor_qindex, 132);
        assert_eq!(up.quiescence_guard_qindex, guard_before);

        // Downward step with recent 250 ms utilization > 115% of new target tightens proactively.
        let mut down = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 50_000_000, 60);
        let high_budget = budget_bytes(&down);
        for _ in 0..15 {
            frame(&mut down, high_budget);
        }
        let floor_before = down.overshoot_floor_qindex;
        down.set_rate(20_000_000, 60);
        assert!(down.overshoot_floor_qindex > floor_before);
        assert_eq!(down.recovery_frames, 0);
    }

    #[test]
    fn rate_changes_compare_pending_outputs_with_their_original_budget() {
        let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 50_000_000, 60);
        let budget = budget_bytes(&control);
        let initial = control.overshoot_floor_qindex;
        control.submitted(1, false);
        control.set_rate(5_000_000, 60);
        control.encoded(1, budget, false, 64);
        assert_eq!(control.overshoot_floor_qindex, initial);
        assert_eq!(control.bucket_bits, 0);
        assert_eq!(control.tunings_for_frame(false).framerate, 60);

        let smaller_burst = vbv_bytes(&control) + budget_bytes(&control) * 2;
        frame(&mut control, smaller_burst);
        assert!(control.overshoot_floor_qindex > initial);
    }

    #[test]
    fn rolling_one_second_safety_and_max_quantizer_saturation() {
        // Fill 1 s window to 100% of encoder budget, then push an over-budget frame -> must tighten.
        let mut rolling = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 30_000_000, 60);
        let budget = budget_bytes(&rolling);
        for _ in 0..59 {
            frame(&mut rolling, budget);
        }
        let before = rolling.overshoot_floor_qindex;
        frame(&mut rolling, budget * 120 / 100);
        assert!(rolling.overshoot_floor_qindex > before);

        // Extreme sustained pressure saturates cleanly at MAX_QINDEX without overflow.
        let mut saturated = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 1, 240);
        for _ in 0..100 {
            frame(&mut saturated, usize::MAX);
        }
        assert_eq!(saturated.tunings_for_frame(false).min_quality, MAX_QINDEX);
        assert_eq!(saturated.tunings_for_frame(false).framerate, 240);
        assert!(saturated.submitted.is_empty());
    }

    #[test]
    fn downward_rate_drop_rescales_bucket_and_compliant_draining_frames_do_not_ratchet() {
        let mut control = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 50_000_000, 60);
        let initial_floor = control.overshoot_floor_qindex;
        assert_eq!(initial_floor, 64);

        // Seed a normal 178 KB keyframe (pending amortization) and a healthy 42% VBV fill
        // inside the deadzone (~4.99 Mbits out of 11.875 Mbits) with zero overshoot.
        frame_with(&mut control, 178 * 1024, true, 64);
        assert_eq!(control.overshoot_floor_qindex, initial_floor);
        assert!(control.pending_amortized_bits > 0);
        control.bucket_bits = control.vbv_bits() * 42 / 100;
        let old_amortized = control.pending_amortized_bits;

        // Sharp 10x downward rate drop (50 Mbps -> 5 Mbps).
        control.set_rate(5_000_000, 60);
        let new_vbv = control.vbv_bits();
        assert_eq!(new_vbv, 1_187_500);
        // Fractional fill (~42%) and amortized keyframe share are preserved, not blown out to 4.2x.
        assert!(control.bucket_bits <= new_vbv * 43 / 100);
        assert!(control.pending_amortized_bits <= old_amortized / 9);
        let floor_after_drop = control.overshoot_floor_qindex;
        assert!(floor_after_drop < 120);

        // 10 strictly compliant 4 KB frames (1.92 Mbps = 40% of 5 Mbps budget) must drain
        // the bucket cleanly without ratcheting overshoot_floor_qindex upward.
        for _ in 0..10 {
            frame(&mut control, 4_000);
            assert!(
                control.overshoot_floor_qindex <= floor_after_drop,
                "compliant draining frame ratcheted overshoot floor to {}",
                control.overshoot_floor_qindex
            );
        }
        assert!(control.bucket_bits < new_vbv * 15 / 100);

        // Even when the bucket starts above 100% fill after a real burst, subsequent strictly
        // compliant frames that actively drain the bucket must not keep ratcheting min_qindex.
        let mut draining = Av1RateControl::new(UHD_WIDTH, UHD_HEIGHT, 5_000_000, 60);
        let burst = vbv_bytes(&draining) * 2;
        frame(&mut draining, burst);
        let floor_after_burst = draining.overshoot_floor_qindex;
        assert!(draining.bucket_bits > draining.vbv_bits());
        for _ in 0..10 {
            frame(&mut draining, 4_000);
            assert_eq!(draining.overshoot_floor_qindex, floor_after_burst);
        }
    }
}
