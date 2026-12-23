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
});
