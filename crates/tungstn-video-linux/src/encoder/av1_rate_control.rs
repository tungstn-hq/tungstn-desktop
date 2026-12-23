use std::collections::VecDeque;

use cros_codecs::encoder::Tunings;

use super::rate_control::realtime_tunings;

// AV1 qindex increases as quality decreases. A conservative starting range
// limits scene-change bursts while hardware CBR continues to choose block QPs.
// These floors come from synthetic 4K60 scene-change measurements, not size caps.
const INITIAL_MIN_QINDEX: u32 = 144;
const MIN_QINDEX: u32 = 128;
const MAX_QINDEX: u32 = 255;

struct SubmittedFrame {
    timestamp_ns: u64,
    generation: u64,
    budget_bits: u64,
    min_qindex: u32,
}

/// Supplement hardware CBR with a quality floor driven by actual encoded sizes.
/// This never drops an output or changes the requested frame rate. It cannot
/// undo an already encoded burst, so the initial quality floor matters too.
pub(super) struct Av1RateControl {
    bitrate_bps: u64,
    framerate: u32,
    min_qindex: u32,
    overshoot_bits: u64,
    recovery_frames: u32,
    generation: u64,
    submitted: VecDeque<SubmittedFrame>,
}

impl Av1RateControl {
    pub(super) fn new(bitrate_bps: u64, framerate: u32) -> Self {
        Self {
            bitrate_bps,
            framerate,
            min_qindex: INITIAL_MIN_QINDEX,
            overshoot_bits: 0,
            recovery_frames: 0,
            generation: 0,
            submitted: VecDeque::new(),
        }
    }

    pub(super) fn tunings(&self) -> Tunings {
        self.tunings_for(self.bitrate_bps, self.framerate)
    }

    pub(super) fn tunings_for(&self, bitrate_bps: u64, framerate: u32) -> Tunings {
        Tunings {
            min_quality: self.min_qindex,
            ..realtime_tunings(bitrate_bps, framerate)
        }
    }

    pub(super) fn set_rate(&mut self, bitrate_bps: u64, framerate: u32) {
        if (self.bitrate_bps, self.framerate) == (bitrate_bps, framerate) {
            return;
        }
        self.bitrate_bps = bitrate_bps;
        self.framerate = framerate;
        // Keep the learned floor and outstanding debt. Frequent bandwidth
        // updates must not erase overshoot pressure. Each pending output retains
        // its own budget; only quality recovery requires the latest generation.
        self.generation = self.generation.wrapping_add(1);
        self.recovery_frames = 0;
    }

    pub(super) fn submitted(&mut self, timestamp_ns: u64) {
        self.submitted.push_back(SubmittedFrame {
            timestamp_ns,
            generation: self.generation,
            budget_bits: u64::from(self.tunings().max_frame_size.expect("frame budget")),
            min_qindex: self.min_qindex,
        });
    }

    pub(super) fn encoded(&mut self, timestamp_ns: u64, bytes: usize) {
        // Associate feedback with the tuning used at submission, including when
        // several GPU jobs complete after a quality or bitrate change.
        let Some(index) = self
            .submitted
            .iter()
            .position(|frame| frame.timestamp_ns == timestamp_ns)
        else {
            return;
        };
        let frame = self.submitted.remove(index).expect("submitted frame");
        let bits = (bytes as u64).saturating_mul(8);
        let budget = frame.budget_bits;
        // Unused capacity pays back a burst but never accumulates credit during
        // a quiet scene that would permit a later oversized frame.
        self.overshoot_bits = self
            .overshoot_bits
            .saturating_add(bits)
            .saturating_sub(budget);
        let previous_min_qindex = self.min_qindex;
        if self.overshoot_bits > budget * 2 {
            // Tolerate normal CBR frame-size variation, then respond more strongly
            // to larger bursts. Use the submitted floor so delayed feedback does
            // not repeatedly increase quality pressure for the same old setting.
            let pressure = (bits as f64 / budget as f64)
                .max(1.0 + self.overshoot_bits as f64 / (budget * 4) as f64);
            let increase = (pressure.log2() * 16.0).ceil().clamp(4.0, 48.0) as u32;
            self.min_qindex = self
                .min_qindex
                .max(frame.min_qindex.saturating_add(increase).min(MAX_QINDEX));
            self.recovery_frames = 0;
        } else if self.overshoot_bits == 0
            && bits < budget * 4 / 5
            && frame.min_qindex == self.min_qindex
            && frame.generation == self.generation
        {
            // Require 100 ms of spare capacity before relaxing the floor. Recover
            // faster after a large undershoot without oscillating on every frame.
            self.recovery_frames += 1;
            if self.recovery_frames >= self.framerate.div_ceil(10) {
                let decrease = if bits < budget / 2 { 8 } else { 4 };
                self.min_qindex = self.min_qindex.saturating_sub(decrease).max(MIN_QINDEX);
                self.recovery_frames = 0;
            }
        } else {
            self.recovery_frames = 0;
        }

        if self.min_qindex != previous_min_qindex {
            tracing::debug!(
                timestamp_ns,
                encoded_bits = bits,
                budget_bits = budget,
                overshoot_bits = self.overshoot_bits,
                previous_min_qindex,
                min_qindex = self.min_qindex,
                "adjusted AV1 compression for bitrate pressure"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(control: &mut Av1RateControl, bytes: usize) {
        control.submitted(0);
        control.encoded(0, bytes);
    }

    fn budget_bytes(control: &Av1RateControl) -> usize {
        control.tunings().max_frame_size.expect("frame budget") as usize / 8
    }

    #[test]
    fn overshoot_increases_compression_without_changing_bitrate_or_cadence() {
        for fps in [1, 30, 60, 144, 240] {
            let mut control = Av1RateControl::new(50_000_000, fps);
            let initial = control.tunings();
            let budget = budget_bytes(&control);
            frame(&mut control, budget * 10);
            let compressed = control.tunings();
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
        let mut control = Av1RateControl::new(50_000_000, 60);
        let initial = control.tunings().min_quality;
        let budget = budget_bytes(&control);
        for _ in 0..120 {
            frame(&mut control, budget * 3 / 2);
            frame(&mut control, budget / 2);
        }
        assert_eq!(control.tunings().min_quality, initial);
    }

    #[test]
    fn quiet_frames_cannot_bank_credit_for_a_scene_change() {
        let mut control = Av1RateControl::new(50_000_000, 60);
        let budget = budget_bytes(&control);
        for _ in 0..600 {
            frame(&mut control, 100);
        }
        let quiet = control.tunings().min_quality;
        frame(&mut control, budget * 10);
        assert!(control.tunings().min_quality > quiet);
    }

    #[test]
    fn quality_recovers_after_pressure_clears_but_keeps_a_scene_change_floor() {
        let mut control = Av1RateControl::new(50_000_000, 60);
        let budget = budget_bytes(&control);
        frame(&mut control, budget * 10);
        let under_pressure = control.tunings().min_quality;
        for _ in 0..6 {
            frame(&mut control, budget / 2);
            assert!(control.tunings().min_quality >= under_pressure);
        }
        for _ in 0..600 {
            frame(&mut control, budget / 4);
        }
        assert_eq!(control.tunings().min_quality, MIN_QINDEX);
    }

    #[test]
    fn old_gpu_outputs_do_not_repeatedly_apply_the_same_quality_increase() {
        let mut control = Av1RateControl::new(50_000_000, 60);
        let budget = budget_bytes(&control);
        for timestamp in 0..3 {
            control.submitted(timestamp);
        }
        control.encoded(0, budget * 20);
        let compressed = control.tunings().min_quality;
        control.encoded(1, budget * 20);
        control.encoded(2, budget * 20);
        assert_eq!(control.tunings().min_quality, compressed);
        frame(&mut control, budget * 20);
        assert!(control.tunings().min_quality > compressed);
    }

    #[test]
    fn rate_changes_compare_pending_outputs_with_their_original_budget() {
        let mut control = Av1RateControl::new(50_000_000, 60);
        let budget = budget_bytes(&control);
        let initial = control.tunings().min_quality;
        control.submitted(1);
        control.set_rate(5_000_000, 60);
        control.encoded(1, budget);
        assert_eq!(control.tunings().min_quality, initial);
        assert_eq!(control.overshoot_bits, 0);
        assert_eq!(control.tunings().framerate, 60);
        assert_eq!(control.tunings().max_frame_size, Some(4_750_000 / 60));
        let smaller_budget = budget_bytes(&control);
        frame(&mut control, smaller_budget * 10);
        assert!(control.tunings().min_quality > initial);
    }

    #[test]
    fn frequent_rate_changes_cannot_hide_overshoot_in_delayed_outputs() {
        let mut control = Av1RateControl::new(50_000_000, 60);
        let initial = control.tunings().min_quality;
        for timestamp in 0..10 {
            let budget = budget_bytes(&control);
            control.submitted(timestamp);
            control.set_rate(50_000_000 - (timestamp + 1) * 100_000, 60);
            control.encoded(timestamp, budget * 3 / 2);
        }
        assert!(control.tunings().min_quality > initial);
    }

    #[test]
    fn repeated_rate_notifications_do_not_clear_pressure() {
        let mut control = Av1RateControl::new(50_000_000, 60);
        let budget = budget_bytes(&control);
        let initial = control.tunings().min_quality;
        for _ in 0..8 {
            frame(&mut control, budget * 3 / 2);
            control.set_rate(50_000_000, 60);
        }
        assert!(control.tunings().min_quality > initial);
    }

    #[test]
    fn sustained_pressure_saturates_at_the_maximum_quantizer() {
        let mut control = Av1RateControl::new(1, 240);
        for _ in 0..100 {
            frame(&mut control, usize::MAX);
        }
        assert_eq!(control.tunings().min_quality, MAX_QINDEX);
        assert_eq!(control.tunings().framerate, 240);
        assert!(control.submitted.is_empty());
    }
}
