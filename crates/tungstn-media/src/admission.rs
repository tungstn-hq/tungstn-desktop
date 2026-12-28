//! Drop-only admission of real source timestamps, independent of callback arrival time.
//!
//! Selection and resource capacity are independent. This never queues an image,
//! schedules work, or produces a replacement timestamp. Missing slots stay missing.

// Source microseconds × output millihertz per one nominal output slot.
const SLOT_UNITS: u128 = 1_000_000_000;
// EWMA divisor for crystal-drift phase-error tracking (1/16 smoothing factor).
const PHASE_AVG_DIVISOR: i64 = 16;

#[derive(Default)]
pub struct SourceFrameAdmission {
    epoch: Option<SourceEpoch>,
}

struct SourceEpoch {
    origin_pts_us: u64,
    last_selected_pts_us: u64,
    // This state lives inside Objective-C ivars, whose supported alignment is
    // pointer-sized. Keep u128 intermediates on the stack, not in the owner.
    next_slot: u64,
    avg_phase_error_scaled: i64,
    fps_millihertz: u32,
}

const _: () = assert!(std::mem::align_of::<SourceFrameAdmission>() <= 8);

impl SourceEpoch {
    fn new(source_pts_us: u64, fps_millihertz: u32) -> Self {
        Self {
            origin_pts_us: source_pts_us,
            last_selected_pts_us: source_pts_us,
            next_slot: 1,
            avg_phase_error_scaled: 0,
            fps_millihertz,
        }
    }
}

impl SourceFrameAdmission {
    /// Consume a source slot before checking encoder/pool capacity. A failed encode
    /// leaves a missing slot, never credit to reopen an already consumed slot.
    /// `last_submitted_pts_us` also excludes overlap with requested keyframe recovery.
    pub fn select(
        &mut self,
        source_pts_us: u64,
        last_submitted_pts_us: Option<u64>,
        fps_millihertz: u32,
    ) -> bool {
        if !(1_000..=240_000).contains(&fps_millihertz)
            || last_submitted_pts_us.is_some_and(|last| source_pts_us <= last)
        {
            return false;
        }
        let Some(epoch) = &mut self.epoch else {
            self.epoch = Some(SourceEpoch::new(source_pts_us, fps_millihertz));
            return true;
        };
        if source_pts_us <= epoch.last_selected_pts_us {
            return false;
        }
        if fps_millihertz != epoch.fps_millihertz {
            *epoch = SourceEpoch::new(epoch.last_selected_pts_us, fps_millihertz);
        }

        let rate = u128::from(fps_millihertz);
        let elapsed = u128::from(source_pts_us - epoch.origin_pts_us) * rate;
        // Exact rational slots: no repeated truncation of 16,666.666… microseconds.
        // A prime-denominator 16/37-slot early bias places the slot boundary at
        // 21/37 of an output period (~56.76%, 9.460 ms at 60 FPS), keeping 120-Hz
        // midpoints >1.1 ms clear while staying >0.5 ms clear of all 2x..12x
        // refresh ratios (90/120/144/150/180/240/300/360/480 Hz) and idle gaps.
        let slot = u64::try_from((elapsed + (SLOT_UNITS * 16) / 37) / SLOT_UNITS)
            .expect("bounded source timestamp and validated output rate fit u64 slots");
        // A complete update in the next slot can follow a late frame closely.
        // Its original timestamp is not evidence of a duplicate; spacing guards
        // discard real updates when the following SCK callback is idle.
        if slot < epoch.next_slot {
            return false;
        }

        if slot == epoch.next_slot {
            let period_us = i64::try_from(SLOT_UNITS / rate).unwrap_or(i64::MAX);
            let expected_elapsed_us = (u128::from(slot) * SLOT_UNITS) / rate;
            let actual_elapsed_us = u128::from(source_pts_us - epoch.origin_pts_us);
            let err_us = (i128::try_from(actual_elapsed_us).unwrap_or(i128::MAX)
                - i128::try_from(expected_elapsed_us).unwrap_or(i128::MAX))
            .clamp(i128::from(-period_us), i128::from(period_us)) as i64;
            let prev_avg_us = epoch.avg_phase_error_scaled / PHASE_AVG_DIVISOR;
            if prev_avg_us < -(period_us * 5 / 16) && err_us > 0 && err_us <= period_us / 4 {
                // Fast source crystal drifted down past the -16/37-slot edge and just wrapped
                // onto the next tick with a small positive phase error. Advance origin forward
                // to center the new phase cleanly without chattering back or triggering on
                // steady negative quantization offsets (e.g. 180/240/360/480 Hz) or
                // non-harmonic 62-95 FPS sources.
                let step = u64::try_from(err_us).unwrap_or(1);
                epoch.origin_pts_us = epoch.origin_pts_us.saturating_add(step).min(source_pts_us);
                epoch.avg_phase_error_scaled = 0;
            } else {
                epoch.avg_phase_error_scaled = epoch.avg_phase_error_scaled
                    - (epoch.avg_phase_error_scaled / PHASE_AVG_DIVISOR)
                    + err_us;
                let avg_err_us = epoch.avg_phase_error_scaled / PHASE_AVG_DIVISOR;
                // Keep deadband + 16-frame EWMA lag well inside the 1126 us clearance between
                // a 120 Hz midpoint (+8333 us) and the 21/37 slot boundary (+9459 us) so
                // slow-crystal drift (119.96/119.88 Hz with +/-600 us jitter) tracks cleanly
                // while gating out >period/4 non-harmonic/mixed-refresh jumps.
                let deadband = (period_us / 128).max(1);
                if avg_err_us > deadband && err_us > 0 && err_us <= period_us / 4 {
                    let max_step = (period_us / 256).max(1);
                    let step =
                        u64::try_from((avg_err_us - deadband / 2).min(max_step)).unwrap_or(1);
                    let new_origin = epoch.origin_pts_us.saturating_add(step).min(source_pts_us);
                    let applied = i64::try_from(new_origin - epoch.origin_pts_us).unwrap_or(0);
                    epoch.origin_pts_us = new_origin;
                    epoch.avg_phase_error_scaled -= applied * PHASE_AVG_DIVISOR;
                }
            }
        } else {
            epoch.avg_phase_error_scaled = 0;
        }

        epoch.next_slot = slot + 1;
        epoch.last_selected_pts_us = source_pts_us;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source_timestamps(fps_millihertz: u32, count: u64) -> Vec<u64> {
        (0..count)
            .map(|index| 1_000_000 + index * 1_000_000_000 / u64::from(fps_millihertz))
            .collect()
    }

    fn select(source: &[u64], fps_millihertz: u32) -> Vec<u64> {
        let mut admission = SourceFrameAdmission::default();
        let mut last_submitted = None;
        source
            .iter()
            .copied()
            .filter(|&timestamp| {
                if !admission.select(timestamp, last_submitted, fps_millihertz) {
                    return false;
                }
                last_submitted = Some(timestamp);
                true
            })
            .collect()
    }

    #[test]
    fn integer_multiple_supply_selects_original_timestamps_at_the_output_budget() {
        for (source_fps, output_fps, count) in [
            (2_000, 1_000, 120),
            (60_000, 30_000, 1_800),
            (119_880, 59_940, 5_994),
            (120_000, 60_000, 6_000),
            (480_000, 240_000, 960),
        ] {
            let source = source_timestamps(source_fps, count);
            let expected: Vec<_> = source.iter().step_by(2).copied().collect();
            assert_eq!(select(&source, output_fps), expected);
        }
    }

    #[test]
    fn equal_rate_and_slower_sources_are_not_upsampled_or_retimestamped() {
        for (source_fps, output_fps) in [(60_000, 60_000), (59_940, 59_940), (30_000, 60_000)] {
            let source = source_timestamps(source_fps, 1_800);
            assert_eq!(select(&source, output_fps), source);
        }
    }

    #[test]
    fn missing_updates_remain_gaps_not_uniform_output_slots() {
        let source = [1_000_000, 1_008_333, 1_033_333, 1_041_666, 1_050_000];
        // The missing source state stays a gap; a second update in the occupied
        // slot cannot repay the old admission deadline. Remaining PTS are unchanged.
        assert_eq!(select(&source, 60_000), [1_000_000, 1_033_333, 1_050_000]);
    }

    #[test]
    fn callback_arrival_jitter_does_not_participate_in_admission() {
        let source = source_timestamps(120_000, 120);
        let callbacks: Vec<_> = source
            .iter()
            .enumerate()
            .map(|(index, &pts)| (pts, pts + [20_000, 22_000, 17_000][index % 3]))
            .collect();
        let captured_pts: Vec<_> = callbacks.iter().map(|&(pts, _arrival)| pts).collect();
        assert_eq!(select(&captured_pts, 60_000), select(&source, 60_000));
    }

    #[test]
    fn submitted_timestamps_exclude_duplicates_backwards_and_keyframe_overlap() {
        let source = [1_000_000, 1_000_000, 999_999, 1_016_667];
        assert_eq!(select(&source, 60_000), [1_000_000, 1_016_667]);
        let mut admission = SourceFrameAdmission::default();
        // Recovery's last submitted timestamp is supplied by the owner too.
        assert!(!admission.select(1_100_000, Some(1_100_000), 60_000));
        assert!(!admission.select(1_099_999, Some(1_100_000), 60_000));
    }

    #[test]
    fn resource_rejection_does_not_make_a_selected_slot_available_for_catch_up() {
        let mut admission = SourceFrameAdmission::default();
        assert!(admission.select(1_000_000, None, 60_000));
        // No frame was submitted because every encoder slot was occupied.
        assert!(!admission.select(1_000_000, None, 60_000));
        assert!(!admission.select(1_008_333, None, 60_000));
        assert!(admission.select(1_016_667, None, 60_000));
    }

    #[test]
    fn rate_changes_adjust_the_budget_without_a_capture_clock_reset() {
        let mut admission = SourceFrameAdmission::default();
        assert!(admission.select(1_000_000, None, 60_000));
        assert!(admission.select(1_016_667, Some(1_000_000), 60_000));
        assert!(!admission.select(1_033_333, Some(1_016_667), 30_000));
        assert!(admission.select(1_050_000, Some(1_016_667), 30_000));
        assert!(admission.select(1_066_667, Some(1_050_000), 60_000));
    }

    #[test]
    fn long_gaps_do_not_accumulate_unbounded_admission_credit() {
        let mut admission = SourceFrameAdmission::default();
        assert!(admission.select(1_000_000, None, 60_000));
        assert!(admission.select(61_000_000, Some(1_000_000), 60_000));
        assert!(!admission.select(61_008_333, Some(61_000_000), 60_000));
        assert!(admission.select(61_016_667, Some(61_000_000), 60_000));
    }

    #[test]
    fn tolerance_and_timestamp_arithmetic_remain_bounded() {
        let mut admission = SourceFrameAdmission::default();
        assert!(admission.select(1_000_000, None, 60_000));
        assert!(!admission.select(1_008_833, Some(1_000_000), 60_000));
        assert!(admission.select(1_016_666, Some(1_000_000), 60_000));
        assert!(admission.select(u64::MAX - 1, Some(1_016_666), 1_000));
        assert!(!admission.select(u64::MAX, Some(u64::MAX - 1), 1_000));

        // The widest supported elapsed time and rate must also fit the stored
        // u64 slot counter; only intermediate multiplication needs u128.
        let mut fastest = SourceFrameAdmission::default();
        assert!(fastest.select(0, None, 240_000));
        assert!(fastest.select(u64::MAX, Some(0), 240_000));
    }

    #[test]
    fn complete_updates_in_adjacent_slots_survive_an_idle_source_refresh() {
        // The +16.667-ms callback is idle, so capture supplies no image for it.
        // +33.333 ms belongs to a new slot even though it follows +25 ms closely.
        let source = [
            1_000_000, 1_008_333, 1_025_000, 1_033_333, 1_041_667, 1_050_000,
        ];
        assert_eq!(
            select(&source, 60_000),
            [1_000_000, 1_025_000, 1_033_333, 1_050_000]
        );
    }

    #[test]
    fn alternating_long_short_source_intervals_are_not_mistaken_for_duplicates() {
        for rate in [1_000, 30_000, 59_940, 60_000, 240_000] {
            let half_period_us = 500_000_000 / u64::from(rate);
            let source: Vec<_> = source_timestamps(rate, 600)
                .into_iter()
                .enumerate()
                .map(|(index, pts)| {
                    // At 60 FPS this yields real 25/8.333-ms pairs, not duplicates.
                    if index % 2 == 1 {
                        pts + half_period_us
                    } else {
                        pts
                    }
                })
                .collect();
            assert_eq!(select(&source, rate), source);
        }
    }

    #[test]
    fn resource_rejection_consumes_only_its_slot_not_an_adjacent_new_slot() {
        let mut admission = SourceFrameAdmission::default();
        assert!(admission.select(1_000_000, None, 60_000));
        assert!(admission.select(1_025_000, Some(1_000_000), 60_000));
        // The late frame selected above could not be submitted. That does not
        // reopen its slot, or prohibit a real image in the following source slot.
        assert!(!admission.select(1_025_100, Some(1_000_000), 60_000));
        assert!(admission.select(1_033_333, Some(1_000_000), 60_000));
        assert!(!admission.select(1_033_334, Some(1_033_333), 60_000));
        assert!(!admission.select(1_041_667, Some(1_033_333), 60_000));
        assert!(admission.select(1_050_000, Some(1_033_333), 60_000));
    }

    #[test]
    fn fractional_source_ratios_keep_their_required_refresh_patterns() {
        for (source_rate, expected_steps) in [(144_000, [2, 3]), (90_000, [1, 2])] {
            let source = source_timestamps(source_rate, u64::from(source_rate / 1_000) * 10);
            let selected = select(&source, 60_000);
            // The first slot starts at zero and the final half-slot can contain
            // a sample before 10 s. This permits one endpoint frame, not drift.
            assert!((600..=601).contains(&selected.len()));
            let indices: Vec<_> = selected
                .iter()
                .map(|pts| {
                    source
                        .binary_search(pts)
                        .expect("selected original source timestamp")
                })
                .collect();
            assert!(
                indices
                    .windows(2)
                    .all(|pair| expected_steps.contains(&(pair[1] - pair[0])))
            );
        }
    }

    #[test]
    fn rational_slots_do_not_accumulate_truncated_period_error() {
        for output_rate in [59_940, 60_000] {
            let source = source_timestamps(output_rate * 2, 432_000);
            let expected: Vec<_> = source.iter().step_by(2).copied().collect();
            assert_eq!(select(&source, output_rate), expected);
        }
    }

    #[test]
    fn bounded_source_timestamp_jitter_keeps_every_second_refresh() {
        let source: Vec<_> = source_timestamps(120_000, 1_200)
            .iter()
            .enumerate()
            .map(|(index, &pts)| pts + [0, 150, 250, 100][index % 4])
            .collect();
        let expected: Vec<_> = source.iter().step_by(2).copied().collect();
        assert_eq!(select(&source, 60_000), expected);
    }

    #[test]
    fn invalid_rates_do_not_create_a_source_epoch() {
        let mut admission = SourceFrameAdmission::default();
        for rate in [0, 999, 240_001, u32::MAX] {
            assert!(!admission.select(1_000_000, None, rate));
        }
        assert!(admission.select(1_000_000, None, 60_000));
    }

    fn jittered_source_timestamps(fps_millihertz: u32, count: u64, max_jitter_us: i64) -> Vec<u64> {
        let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
        let span = u64::try_from(max_jitter_us * 2 + 1).expect("positive jitter span");
        let mut timestamps = Vec::with_capacity(usize::try_from(count).expect("count fits usize"));
        for index in 0..count {
            let nominal = 10_000_000 + index * 1_000_000_000 / u64::from(fps_millihertz);
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            let jitter =
                i64::try_from((seed >> 33) % span).expect("bounded jitter") - max_jitter_us;
            let pts = if jitter >= 0 {
                nominal + u64::try_from(jitter).expect("non-negative jitter")
            } else {
                nominal.saturating_sub(u64::try_from(-jitter).expect("positive magnitude"))
            };
            timestamps.push(pts);
        }
        timestamps
    }

    #[test]
    fn slower_120hz_crystal_drift_with_jitter_avoids_boundary_chatter() {
        for source_rate in [119_960, 119_880] {
            let source = jittered_source_timestamps(source_rate, 1_200, 600);
            let selected = select(&source, 60_000);
            assert!(
                (598..=601).contains(&selected.len()),
                "unexpected selected count {} for {source_rate} mHz",
                selected.len()
            );
            for interval in selected.windows(2).map(|pair| pair[1] - pair[0]) {
                assert!(
                    interval > 11_000 && interval < 22_000,
                    "chatter interval {interval} us at {source_rate} mHz"
                );
            }
        }
    }

    #[test]
    fn faster_120hz_crystal_drift_with_jitter_skips_cleanly_within_budget() {
        let source = jittered_source_timestamps(120_040, 7_202, 600);
        let selected = select(&source, 60_000);
        assert!(
            selected.len() <= 3_601,
            "exceeded 60 fps output budget: {}",
            selected.len()
        );
        let mut long_skips = 0_usize;
        for interval in selected.windows(2).map(|pair| pair[1] - pair[0]) {
            assert!(
                interval > 11_000,
                "unexpected short snap-back interval {interval} us"
            );
            assert!(
                interval < 27_000,
                "unexpected multi-frame skip interval {interval} us"
            );
            if interval >= 22_000 {
                long_skips += 1;
            }
        }
        assert!(
            (1..=10).contains(&long_skips),
            "expected rare clean single-refresh skips, observed {long_skips}"
        );
    }

    #[test]
    fn drifted_144hz_with_jitter_keeps_two_and_three_refresh_steps() {
        for source_rate in [143_980, 144_040] {
            let source = jittered_source_timestamps(source_rate, 1_440, 300);
            let selected = select(&source, 60_000);
            assert!(
                (598..=601).contains(&selected.len()),
                "unexpected selected count {} for {source_rate} mHz",
                selected.len()
            );
            let indices: Vec<_> = selected
                .iter()
                .map(|pts| {
                    source
                        .binary_search(pts)
                        .expect("selected original source timestamp")
                })
                .collect();
            for pair in indices.windows(2) {
                let step = pair[1] - pair[0];
                assert!(
                    [2, 3].contains(&step),
                    "unexpected step {step} at {source_rate} mHz"
                );
            }
        }
    }

    #[test]
    fn high_refresh_integer_and_fractional_ratios_do_not_false_skip() {
        for (source_rate, output_rate, seconds, expected_steady_steps, max_interval_us) in [
            (150_000, 30_000, 30, vec![5], 33_400),
            (180_000, 60_000, 60, vec![3], 16_700),
            (240_000, 60_000, 60, vec![4], 16_700),
            (300_000, 60_000, 30, vec![5], 16_700),
            (360_000, 60_000, 60, vec![6], 16_700),
            (360_000, 120_000, 30, vec![3], 8_400),
            (480_000, 60_000, 60, vec![8], 16_700),
            (240_000, 30_000, 30, vec![8], 33_400),
            (144_000, 30_000, 30, vec![4, 5], 34_800),
            (239_960, 60_000, 60, vec![3, 4], 16_750),
        ] {
            let count = u64::from(source_rate) * seconds / 1_000;
            let source = source_timestamps(source_rate, count);
            let selected = select(&source, output_rate);
            let expected_frames = u64::from(output_rate) * seconds / 1_000;
            assert!(
                ((expected_frames - 2)..=(expected_frames + 2)).contains(&(selected.len() as u64)),
                "unexpected count {} for {source_rate} -> {output_rate}",
                selected.len()
            );
            for interval in selected.windows(2).map(|pair| pair[1] - pair[0]) {
                assert!(
                    interval <= max_interval_us,
                    "unexpected skip interval {interval} us for {source_rate} -> {output_rate}"
                );
            }
            let indices: Vec<_> = selected
                .iter()
                .map(|pts| {
                    source
                        .binary_search(pts)
                        .expect("selected original source timestamp")
                })
                .collect();
            for pair in indices[1..].windows(2) {
                let step = pair[1] - pair[0];
                assert!(
                    expected_steady_steps.contains(&step),
                    "unexpected steady step {step} for {source_rate} -> {output_rate}"
                );
            }
        }
    }

    #[test]
    fn mixed_120hz_60hz_80fps_pattern_sustains_full_60fps() {
        // Repeating [8.333, 16.667] ms intervals (80 FPS average over 10 s -> 800 frames).
        let mut source = Vec::with_capacity(801);
        let mut pts = 1_000_000_u64;
        source.push(pts);
        for index in 0..800_usize {
            pts += if index % 2 == 0 { 8_333 } else { 16_667 };
            source.push(pts);
        }
        let selected = select(&source, 60_000);
        // 10.0 s of 80 FPS source must sustain exact 60.0 FPS without PLL ratcheting.
        assert!(
            (600..=601).contains(&selected.len()),
            "expected exact 60.0 FPS (600..=601 frames), got {}",
            selected.len()
        );
        for interval in selected.windows(2).map(|pair| pair[1] - pair[0]) {
            assert!(
                interval <= 25_100,
                "unexpected dropped-slot interval {interval} us in mixed 120Hz/60Hz 80 FPS pattern"
            );
        }
    }

    #[test]
    fn non_harmonic_62_to_95fps_sources_sustain_full_60fps() {
        for source_rate in [62_500_u32, 66_700, 75_000, 82_500, 95_000] {
            let count = u64::from(source_rate) * 10 / 1_000;
            for (label, source) in [
                ("steady", source_timestamps(source_rate, count)),
                (
                    "jittered",
                    jittered_source_timestamps(source_rate, count, 600),
                ),
            ] {
                let selected = select(&source, 60_000);
                assert!(
                    (595..=602).contains(&selected.len()),
                    "unexpected selected count {} for {label} {source_rate} mHz source",
                    selected.len()
                );
                for interval in selected.windows(2).map(|pair| pair[1] - pair[0]) {
                    assert!(
                        interval < 33_000,
                        "unexpected wrap deletion interval {interval} us for {label} {source_rate} mHz source"
                    );
                }
            }
        }
    }

    #[test]
    fn jittered_mixed_refresh_82_5fps_wgc_profile_sustains_60fps() {
        // Mixed-refresh WGC delivery averaging ~82.5 FPS (120 Hz / 60 Hz mix: 11x 8.333 ms +
        // 9x 16.667 ms per 241.666 ms cycle = 82.76 FPS) with bounded deterministic QPC jitter.
        let pattern = [
            8_333_u64, 16_667, 8_333, 8_334, 16_666, 8_333, 16_667, 8_333, 8_334, 16_666, 8_333,
            16_667, 8_333, 16_667, 8_333, 8_334, 16_666, 8_333, 16_667, 16_666,
        ];
        // 20 frames sum to 241_666 us (~82.76 FPS). 41 cycles = ~9.908 s (~594.5 output slots).
        // Run 42 cycles (~10.15 s) and measure selected rate directly against elapsed duration.
        let mut seed = 0x517c_c1b7_2722_0a95_u64;
        let max_jitter_us = 1_200_i64;
        let span = u64::try_from(max_jitter_us * 2 + 1).expect("positive jitter span");
        let mut source = Vec::with_capacity(841);
        let mut nominal = 10_000_000_u64;
        source.push(nominal);
        for index in 0..840_usize {
            nominal += pattern[index % pattern.len()];
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            let jitter =
                i64::try_from((seed >> 33) % span).expect("bounded jitter") - max_jitter_us;
            let pts = if jitter >= 0 {
                nominal + u64::try_from(jitter).expect("non-negative jitter")
            } else {
                nominal.saturating_sub(u64::try_from(-jitter).expect("positive magnitude"))
            };
            let prev = *source.last().expect("non-empty source");
            source.push(pts.max(prev + 1));
        }
        let elapsed_us = *source.last().expect("last") - source[0];
        let expected_60fps = (u128::from(elapsed_us) * 60_000 / 1_000_000_000) as usize;
        let selected = select(&source, 60_000);
        assert!(
            ((expected_60fps - 4)..=(expected_60fps + 2)).contains(&selected.len()),
            "expected ~60 FPS ({expected_60fps} frames over {elapsed_us} us), got {}",
            selected.len()
        );
        for interval in selected.windows(2).map(|pair| pair[1] - pair[0]) {
            assert!(
                interval < 34_000,
                "unexpected wrap/ratchet skip interval {interval} us in 82.5 FPS WGC profile"
            );
        }
    }

    #[test]
    fn source_frame_admission_alignment_fits_objc_ivars() {
        assert!(std::mem::align_of::<SourceFrameAdmission>() <= 8);
    }
}
