//! Fixed-size timing accounting; no per-frame allocation or native object ownership.

use std::time::{Duration, Instant};
use tungstn_media::{ScreenShareMacosMetrics, ScreenShareStageTiming};

pub(crate) use tungstn_media::codec::MAX_PENDING_ENCODER_FRAMES as MAX_IN_FLIGHT;

pub(crate) fn micros(duration: Duration) -> u64 {
    u64::try_from(duration.as_micros()).unwrap_or(u64::MAX)
}

pub(crate) fn record_timing(
    timing: &mut ScreenShareStageTiming,
    duration: Duration,
    fps_millihertz: u32,
) {
    let elapsed_us = micros(duration);
    timing.samples = timing.samples.saturating_add(1);
    timing.total_us = timing.total_us.saturating_add(elapsed_us);
    timing.max_us = timing.max_us.max(elapsed_us);
    let budget = Duration::from_nanos(1_000_000_000_000 / u64::from(fps_millihertz.max(1)));
    if duration > budget {
        timing.over_budget = timing.over_budget.saturating_add(1);
    }
}

/// Observe upstream cadence without changing frame admission or retaining native samples.
#[derive(Default)]
pub(crate) struct CaptureCadence {
    last_callback: Option<Instant>,
    last_source_us: Option<u64>,
    fps_millihertz: u32,
}

impl CaptureCadence {
    pub(crate) fn callback(
        &mut self,
        now: Instant,
        fps_millihertz: u32,
        metrics: &mut ScreenShareMacosMetrics,
    ) {
        if self.fps_millihertz != fps_millihertz {
            // A rate transition is not a slow frame at the new rate.
            self.last_callback = None;
            self.last_source_us = None;
            self.fps_millihertz = fps_millihertz;
        }
        if let Some(previous) = self.last_callback.replace(now)
            && let Some(interval) = now.checked_duration_since(previous)
        {
            record_timing(&mut metrics.callback_interval, interval, fps_millihertz);
        }
    }

    pub(crate) fn source(&mut self, timestamp_us: u64, metrics: &mut ScreenShareMacosMetrics) {
        if let Some(previous) = self.last_source_us.replace(timestamp_us)
            && timestamp_us > previous
        {
            record_timing(
                &mut metrics.source_interval,
                Duration::from_micros(timestamp_us - previous),
                self.fps_millihertz,
            );
        }
    }
}

/// Inputs are converted host-clock microseconds, never Rust/browser/RTP clock values.
pub(crate) fn record_display_age(
    metrics: &mut ScreenShareMacosMetrics,
    callback_host_us: Option<u64>,
    display_host_us: Option<u64>,
    fps_millihertz: u32,
) {
    let age = callback_host_us
        .zip(display_host_us)
        .and_then(|(now, display)| (display > 0).then(|| now.checked_sub(display)).flatten());
    if let Some(age) = age {
        record_timing(
            &mut metrics.display_to_callback,
            Duration::from_micros(age),
            fps_millihertz,
        );
    } else {
        metrics.unavailable_display_time_frames =
            metrics.unavailable_display_time_frames.saturating_add(1);
    }
}

#[derive(Clone, Copy)]
struct Submission {
    started: Instant,
    fps_millihertz: u32,
}

/// Slot IDs index encoder-lifetime callback cookies. The encoder owner serializes
/// submissions; callbacks remove slots under the existing output mutex.
#[derive(Default)]
pub(crate) struct InFlightFrames {
    slots: [Option<Submission>; MAX_IN_FLIGHT],
    pub completed: ScreenShareStageTiming,
}

impl InFlightFrames {
    pub(crate) fn reserve(&mut self, started: Instant, fps_millihertz: u32) -> Option<usize> {
        let index = self.slots.iter().position(Option::is_none)?;
        self.slots[index] = Some(Submission {
            started,
            fps_millihertz,
        });
        Some(index)
    }

    pub(crate) fn cancel(&mut self, index: usize) -> bool {
        self.slots.get_mut(index).and_then(Option::take).is_some()
    }

    pub(crate) fn complete(&mut self, index: usize, now: Instant) -> bool {
        let Some(submission) = self.slots.get_mut(index).and_then(Option::take) else {
            return false;
        };
        record_timing(
            &mut self.completed,
            now.saturating_duration_since(submission.started),
            submission.fps_millihertz,
        );
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cadence_separates_source_gaps_from_callback_jitter_and_resets_on_rate_change() {
        let mut cadence = CaptureCadence::default();
        let mut metrics = ScreenShareMacosMetrics::default();
        let start = Instant::now();
        for (callback_us, source_us) in [(0, 100_000), (20_000, 116_683), (33_366, 133_366)] {
            cadence.callback(
                start + Duration::from_micros(callback_us),
                59_940,
                &mut metrics,
            );
            cadence.source(source_us, &mut metrics);
        }
        assert_eq!(metrics.callback_interval.max_us, 20_000);
        assert_eq!(metrics.callback_interval.over_budget, 1);
        assert_eq!(metrics.source_interval.total_us, 33_366);
        assert_eq!(metrics.source_interval.over_budget, 0);
        cadence.callback(start + Duration::from_secs(1), 30_000, &mut metrics);
        cadence.source(1_100_000, &mut metrics);
        assert_eq!(metrics.callback_interval.samples, 2);
        assert_eq!(metrics.source_interval.samples, 2);
        // Idle callbacks have no complete source image; a later image honestly includes the gap.
        cadence.callback(start + Duration::from_secs(2), 30_000, &mut metrics);
        cadence.callback(start + Duration::from_secs(3), 30_000, &mut metrics);
        cadence.source(3_100_000, &mut metrics);
        assert_eq!(metrics.source_interval.max_us, 2_000_000);
        assert_eq!(metrics.source_interval.over_budget, 1);
    }

    #[test]
    fn cadence_does_not_turn_duplicate_or_regressing_timestamps_into_huge_intervals() {
        let mut cadence = CaptureCadence::default();
        let mut metrics = ScreenShareMacosMetrics::default();
        let start = Instant::now();
        cadence.callback(start + Duration::from_secs(1), 60_000, &mut metrics);
        cadence.callback(start, 60_000, &mut metrics);
        for pts in [100_000, 100_000, 10_000, 26_666] {
            cadence.source(pts, &mut metrics);
        }
        assert_eq!(metrics.callback_interval.samples, 0);
        assert_eq!(metrics.source_interval.samples, 1);
        assert_eq!(metrics.source_interval.max_us, 16_666);
    }

    #[test]
    fn display_age_is_optional_and_never_clamps_invalid_timing_to_zero_latency() {
        let mut metrics = ScreenShareMacosMetrics::default();
        record_display_age(&mut metrics, Some(110_000), Some(100_000), 60_000);
        for (now, display) in [
            (None, Some(1)),
            (Some(1), None),
            (Some(1), Some(2)),
            (Some(1), Some(0)),
        ] {
            record_display_age(&mut metrics, now, display, 60_000);
        }
        assert_eq!(metrics.display_to_callback.samples, 1);
        assert_eq!(metrics.display_to_callback.total_us, 10_000);
        assert_eq!(metrics.unavailable_display_time_frames, 4);
        metrics.unavailable_display_time_frames = u64::MAX;
        record_display_age(&mut metrics, None, None, 60_000);
        assert_eq!(metrics.unavailable_display_time_frames, u64::MAX);
    }

    #[test]
    fn timings_preserve_fractional_frame_budget_and_saturate() {
        let mut timing = ScreenShareStageTiming::default();
        record_timing(&mut timing, Duration::from_micros(16_680), 59_940);
        record_timing(&mut timing, Duration::from_micros(16_690), 59_940);
        assert_eq!(
            timing,
            ScreenShareStageTiming {
                samples: 2,
                total_us: 33_370,
                max_us: 16_690,
                over_budget: 1,
            }
        );
        timing.samples = u64::MAX;
        timing.over_budget = u64::MAX;
        record_timing(&mut timing, Duration::MAX, 60_000);
        assert_eq!(timing.samples, u64::MAX);
        assert_eq!(timing.total_us, u64::MAX);
        assert_eq!(timing.max_us, u64::MAX);
        assert_eq!(timing.over_budget, u64::MAX);
    }

    #[test]
    fn in_flight_slots_are_bounded_and_can_complete_out_of_order() {
        let mut frames = InFlightFrames::default();
        let started = Instant::now();
        for index in 0..MAX_IN_FLIGHT {
            assert_eq!(frames.reserve(started, 60_000), Some(index));
        }
        assert_eq!(frames.reserve(started, 60_000), None);
        assert!(frames.complete(2, started + Duration::from_millis(20)));
        assert!(frames.complete(0, started + Duration::from_millis(10)));
        assert!(frames.complete(1, started + Duration::from_millis(15)));
        assert_eq!(
            frames.completed,
            ScreenShareStageTiming {
                samples: 3,
                total_us: 45_000,
                max_us: 20_000,
                over_budget: 1,
            }
        );
        assert!(!frames.complete(1, started));
        assert!(!frames.complete(usize::MAX, started));
        assert_eq!(frames.reserve(started, 30_000), Some(0));
    }

    #[test]
    fn failure_and_callback_before_submission_return_release_each_slot_once() {
        let mut frames = InFlightFrames::default();
        let started = Instant::now();
        for _ in 0..100 {
            let index = frames.reserve(started, 30_000).expect("free slot");
            assert!(frames.cancel(index));
            assert!(!frames.cancel(index));
            let index = frames.reserve(started, 30_000).expect("reusable slot");
            assert!(frames.complete(index, started + Duration::from_millis(20)));
            assert!(
                !frames.cancel(index),
                "synchronous callback already released the slot"
            );
        }
        assert_eq!(frames.completed.samples, 100);
        assert_eq!(
            frames.completed.over_budget, 0,
            "use each submission's applied rate"
        );
    }
}
