import { describe, expect, it } from "vitest";
import { PreviewPlayoutClock } from "./preview-playout-clock";

describe("PreviewPlayoutClock", () => {
  it("maps jittery decoder arrivals onto even media deadlines", () => {
    const clock = new PreviewPlayoutClock(33.334);

    expect(clock.deadline(0, 100)).toBeCloseTo(133.334);
    expect(clock.deadline(16_667, 125)).toBeCloseTo(150.001);
    expect(clock.deadline(33_334, 133)).toBeCloseTo(166.668);
    expect(clock.deadline(50_001, 158)).toBeCloseTo(183.335);
  });

  it("reanchors after a late decoder discontinuity to keep latency bounded", () => {
    const clock = new PreviewPlayoutClock(30, 50, 250);

    expect(clock.deadline(0, 100)).toBe(130);
    expect(clock.deadline(16_667, 117)).toBeCloseTo(146.667);
    expect(clock.deadline(33_334, 250)).toBe(280);
  });

  it("reanchors non-monotonic media timestamps", () => {
    const clock = new PreviewPlayoutClock(30);

    expect(clock.deadline(10_000, 100)).toBe(130);
    expect(clock.deadline(10_000, 120)).toBe(150);
  });

  it("bounds long-term clock drift with whole-frame phase corrections", () => {
    const clock = new PreviewPlayoutClock(100 / 3);
    const deadlines: number[] = [];
    const leads: number[] = [];

    for (let index = 0; index < 2_000; index += 1) {
      // Decoder output is slightly faster than the 60 Hz RTP media clock.
      const arrivalMs = 100 + index * 16.64;
      const deadlineMs = clock.deadline(index * 16_667, arrivalMs);
      deadlines.push(deadlineMs);
      leads.push(deadlineMs - arrivalMs);
    }

    expect(clock.phaseCorrectionCount).toBeGreaterThan(0);
    expect(Math.min(...leads)).toBeGreaterThanOrEqual(100 / 3 - 0.01);
    expect(Math.max(...leads)).toBeLessThan(50.01);

    const intervals = deadlines.slice(1).map((deadline, index) => (
      deadline - deadlines[index]!
    ));
    expect(intervals.every((interval) => (
      Math.abs(interval) < 0.01 || Math.abs(interval - 16.667) < 0.01
    ))).toBe(true);
  });

  it("folds missing-frame timestamp gaps into its cadence estimate", () => {
    const clock = new PreviewPlayoutClock(100 / 3);

    expect(clock.deadline(0, 100)).toBeCloseTo(133.333);
    expect(clock.deadline(16_667, 116.667)).toBeCloseTo(150);
    expect(clock.deadline(50_001, 150.001)).toBeCloseTo(183.334);
    expect(clock.deadline(66_668, 166.668)).toBeCloseTo(200.001);
    expect(clock.phaseCorrectionCount).toBe(0);
  });

  it("ignores synthetic one-microsecond timestamps when estimating cadence", () => {
    const clock = new PreviewPlayoutClock(100 / 3);

    clock.deadline(0, 100);
    clock.deadline(16_667, 116.667);
    clock.deadline(16_668, 116.668);

    for (let index = 2; index < 800; index += 1) {
      clock.deadline(index * 16_667, 100 + index * 16.64);
    }

    expect(clock.phaseCorrectionCount).toBeGreaterThan(0);
  });

  it("snaps out of post-reanchor large interval poisoning on the next real frame", () => {
    const clock = new PreviewPlayoutClock(100 / 3, 50, 250);

    // Anchor at t=0, then observe a 100 ms gap (e.g. dropped frames right after reanchor)
    // which temporarily initializes estimatedFrameIntervalMs to 100 ms.
    expect(clock.deadline(0, 100)).toBeCloseTo(133.333);
    expect(clock.deadline(100_000, 200)).toBeCloseTo(233.333);

    // Next normal 60 FPS frame (16.667 ms < 100 * 0.6) snaps the estimate back to 16.667 ms
    // immediately so a ~20 ms arrival shift phase-corrects on that frame rather than stalling.
    const corrected = clock.deadline(116_667, 237);
    expect(clock.phaseCorrectionCount).toBe(1);
    expect(corrected - 237).toBeGreaterThanOrEqual(25);
  });

  it("caps phase-correction trigger at targetDelayMs so negative arrival lead corrects immediately", () => {
    const clock = new PreviewPlayoutClock(30, 50, 250);

    // 20 FPS stream (50 ms frame interval > 30 ms target delay).
    expect(clock.deadline(0, 100)).toBe(130);
    expect(clock.deadline(50_000, 150)).toBe(180);

    // Frame arrives 35 ms late (uncorrected deadline 230 vs arrival 235 -> lead = -5 ms,
    // phaseError = -35 ms). With trigger capped at min(50, 30) = 30 ms, phase corrects
    // immediately instead of waiting for a 50 ms deficit.
    const deadlineMs = clock.deadline(100_000, 235);
    expect(clock.phaseCorrectionCount).toBe(1);
    expect(clock.reanchorCount).toBe(1);
    expect(deadlineMs).toBe(280);
    expect(deadlineMs - 235).toBeGreaterThan(0);
  });

  it("reanchors instead of entering a phase-correction limit cycle on <=15 FPS streams", () => {
    const clock = new PreviewPlayoutClock(100 / 3, 50, 250);

    // 10 FPS stream (100 ms interval > 2 * 33.333 ms targetDelayMs).
    expect(clock.deadline(0, 100)).toBeCloseTo(133.333);
    expect(clock.deadline(100_000, 200)).toBeCloseTo(233.333);

    // Frame arrives 35 ms late (uncorrected deadline 333.333 vs arrival 335 -> phaseError -35 ms).
    // Stepping +100 ms would overshoot to +65 ms (>= 33.333 ms trigger) and oscillate forever.
    const recovered = clock.deadline(200_000, 335);
    expect(recovered).toBeCloseTo(368.333);
    expect(clock.phaseCorrectionCount).toBe(0);
    expect(clock.reanchorCount).toBe(2);

    // Subsequent steady 10 FPS frames remain completely stable with zero oscillation.
    for (let i = 3; i <= 15; i += 1) {
      const arrival = 335 + (i - 2) * 100;
      expect(clock.deadline(i * 100_000, arrival)).toBeCloseTo(arrival + 100 / 3);
    }
    expect(clock.phaseCorrectionCount).toBe(0);
    expect(clock.reanchorCount).toBe(2);
  });

  it("recovers cleanly from NaN/Infinity timestamps, arrivals, and invalid constructor options", () => {
    const clock = new PreviewPlayoutClock(Number.NaN, -10, Number.POSITIVE_INFINITY);

    expect(clock.deadline(0, 100)).toBeCloseTo(133.333);
    expect(clock.deadline(Number.NaN, 120)).toBeCloseTo(153.333);
    expect(clock.deadline(Number.POSITIVE_INFINITY, Number.NaN)).toBe(0);

    // Next valid frames reanchor cleanly and stay unpoisoned.
    expect(clock.deadline(50_000, 200)).toBeCloseTo(233.333);
    expect(clock.deadline(66_667, 216.667)).toBeCloseTo(250);
  });
});
