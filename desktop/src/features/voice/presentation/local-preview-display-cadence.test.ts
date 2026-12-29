import { describe, expect, it } from "vitest";
import { LocalPreviewDisplayCadence } from "./local-preview-display-cadence";

function seedSixtyFpsMedia(cadence: LocalPreviewDisplayCadence): void {
  cadence.observeFrame(0);
  cadence.observeFrame(16_667);
  cadence.observeFrame(33_334);
}

describe("LocalPreviewDisplayCadence", () => {
  it("does not learn a 120-FPS harmonic from adjacent macOS startup frames", () => {
    const cadence = new LocalPreviewDisplayCadence(60_000);
    cadence.observeFrame(0);
    cadence.observeFrame(8_333);
    for (let frame = 1; frame <= 600; frame++) cadence.observeFrame(8_333 + frame * 1_000_000 / 60);
    expect(presentationTicks(cadence, 120, 120)).toEqual(
      Array.from({ length: 60 }, (_, index) => (index + 1) * 2),
    );
  });

  it("does not turn 25/8-ms pairs or static gaps into a different configured rate", () => {
    const cadence = new LocalPreviewDisplayCadence(60_000);
    let timestamp = 0;
    cadence.observeFrame(timestamp);
    for (let frame = 0; frame < 600; frame++) {
      timestamp += [25_000, 8_333, 16_667, 33_333][frame % 4]!;
      cadence.observeFrame(timestamp);
    }
    cadence.observeFrame(timestamp + 30_000_000);
    expect(presentationTicks(cadence, 120, 120)).toHaveLength(60);
  });

  it("preserves configured cadence through an epoch reset", () => {
    const cadence = new LocalPreviewDisplayCadence(30_000);
    cadence.observeFrame(0);
    cadence.observeFrame(8_333);
    cadence.resetStream();
    cadence.observeFrame(50_000);
    expect(presentationTicks(cadence, 120, 120)).toEqual(
      Array.from({ length: 30 }, (_, index) => (index + 1) * 4),
    );
  });

  it("changes configured rate without replacing the display clock", () => {
    const cadence = new LocalPreviewDisplayCadence(60_000);
    cadence.onRefresh(0);
    cadence.start();
    expect(cadence.onRefresh(1_000 / 120)).toBe(false);
    cadence.setFrameRateMillihertz(60_000);
    expect(cadence.onRefresh(2_000 / 120)).toBe(true);
    cadence.setFrameRateMillihertz(30_000);
    expect(cadence.onRefresh(3_000 / 120)).toBeNull();
    cadence.start();
    expect(cadence.onRefresh(4_000 / 120)).toBe(false);
    expect(cadence.onRefresh(5_000 / 120)).toBe(false);
    expect(cadence.onRefresh(6_000 / 120)).toBe(false);
    expect(cadence.onRefresh(7_000 / 120)).toBe(true);
  });

  it("preserves 59.94 rather than snapping its output budget to 60", () => {
    const cadence = new LocalPreviewDisplayCadence(59_940);
    cadence.observeFrame(0);
    cadence.observeFrame(8_333);
    expect(presentationTicks(cadence, 120, 120_000)).toHaveLength(59_940);
  });

  it("uses bounded two/three-refresh opportunities for configured 60 on 144 Hz", () => {
    const ticks = presentationTicks(new LocalPreviewDisplayCadence(60_000), 144, 1_440);
    expect(ticks).toHaveLength(600);
    expect(new Set(ticks.slice(1).map((tick, index) => tick - ticks[index]!))).toEqual(new Set([2, 3]));
  });

  it("rejects invalid contracts and can return to the unchanged inferred mode", () => {
    for (const rate of [0, 999, 60_000.5, 240_001, NaN, Infinity]) {
      expect(() => new LocalPreviewDisplayCadence(rate)).toThrow(RangeError);
    }
    const cadence = new LocalPreviewDisplayCadence(30_000);
    cadence.setFrameRateMillihertz(null);
    seedSixtyFpsMedia(cadence);
    expect(presentationTicks(cadence, 120, 120)).toHaveLength(60);
  });

  it("keeps 60 fps on one phase of a jittery 120 Hz display", () => {
    const cadence = new LocalPreviewDisplayCadence();
    seedSixtyFpsMedia(cadence);
    expect(cadence.onRefresh(0)).toBeNull();
    cadence.start();

    const presentedTicks: number[] = [];
    let nowMs = 0;
    for (let tick = 1; tick <= 120; tick += 1) {
      nowMs += tick % 2 === 0 ? 8.4 : 8.2666667;
      if (cadence.onRefresh(nowMs)) presentedTicks.push(tick);
    }

    expect(presentedTicks).toHaveLength(60);
    expect(presentedTicks.every((tick) => tick % 2 === 0)).toBe(true);
  });

  it("distributes 60 fps across a 144 Hz display without adjacent frames", () => {
    const cadence = new LocalPreviewDisplayCadence();
    seedSixtyFpsMedia(cadence);
    expect(cadence.onRefresh(0)).toBeNull();
    cadence.start();

    const presentedTicks: number[] = [];
    for (let tick = 1; tick <= 144; tick += 1) {
      if (cadence.onRefresh(tick * 1_000 / 144)) presentedTicks.push(tick);
    }
    const gaps = presentedTicks.slice(1).map((tick, index) => (
      tick - presentedTicks[index]!
    ));

    expect(presentedTicks).toHaveLength(60);
    expect(new Set(gaps)).toEqual(new Set([2, 3]));
  });

  it("preserves compositor phase when a refresh callback is missed", () => {
    const cadence = new LocalPreviewDisplayCadence();
    seedSixtyFpsMedia(cadence);
    cadence.onRefresh(0);
    cadence.start();

    expect(cadence.onRefresh(1_000 / 120)).toBe(false);
    expect(cadence.onRefresh(2_000 / 120)).toBe(true);
    expect(cadence.onRefresh(5_000 / 120)).toBe(true);
    expect(cadence.onRefresh(6_000 / 120)).toBe(true);
  });

  it("resets media phase without forgetting the display estimate", () => {
    const cadence = new LocalPreviewDisplayCadence();
    seedSixtyFpsMedia(cadence);
    cadence.onRefresh(0);
    cadence.start();
    expect(cadence.onRefresh(1_000 / 120)).toBe(false);

    cadence.resetStream();
    cadence.observeFrame(0);
    cadence.observeFrame(16_667);
    expect(cadence.onRefresh(2_000 / 120)).toBeNull();
    cadence.start();
    expect(cadence.onRefresh(3_000 / 120)).toBe(false);
    expect(cadence.onRefresh(4_000 / 120)).toBe(true);
  });

  it("computes maxCadenceStepMs() accurately across 60/120/144/160/240 Hz at 60, 59.94, and 30 FPS", () => {
    // Inactive or missing media interval returns null.
    const unconfigured = new LocalPreviewDisplayCadence();
    expect(unconfigured.maxCadenceStepMs()).toBeNull();
    unconfigured.start();
    expect(unconfigured.maxCadenceStepMs()).toBeNull();

    // Active with configured rate but no observed display interval falls back to mediaIntervalMs.
    const noDisplay = new LocalPreviewDisplayCadence(60_000);
    expect(noDisplay.maxCadenceStepMs()).toBeNull();
    noDisplay.start();
    expect(noDisplay.maxCadenceStepMs()).toBeCloseTo(1_000 / 60, 6);
    noDisplay.resetStream();
    expect(noDisplay.maxCadenceStepMs()).toBeNull();

    const cases: Array<{
      displayHz: number;
      rateMillihertz: number;
      expectedTicks: number;
    }> = [
      // 60 FPS
      { displayHz: 60, rateMillihertz: 60_000, expectedTicks: 1 },
      { displayHz: 120, rateMillihertz: 60_000, expectedTicks: 2 },
      { displayHz: 144, rateMillihertz: 60_000, expectedTicks: 3 },
      { displayHz: 160, rateMillihertz: 60_000, expectedTicks: 3 },
      { displayHz: 240, rateMillihertz: 60_000, expectedTicks: 4 },
      // 59.94 FPS (fractional lock never snaps to integer)
      { displayHz: 60, rateMillihertz: 59_940, expectedTicks: 2 },
      { displayHz: 120, rateMillihertz: 59_940, expectedTicks: 3 },
      { displayHz: 144, rateMillihertz: 59_940, expectedTicks: 3 },
      { displayHz: 160, rateMillihertz: 59_940, expectedTicks: 3 },
      { displayHz: 240, rateMillihertz: 59_940, expectedTicks: 5 },
      // 30 FPS
      { displayHz: 60, rateMillihertz: 30_000, expectedTicks: 2 },
      { displayHz: 120, rateMillihertz: 30_000, expectedTicks: 4 },
      { displayHz: 144, rateMillihertz: 30_000, expectedTicks: 5 },
      { displayHz: 160, rateMillihertz: 30_000, expectedTicks: 6 },
      { displayHz: 240, rateMillihertz: 30_000, expectedTicks: 8 },
    ];

    for (const { displayHz, rateMillihertz, expectedTicks } of cases) {
      const cadence = new LocalPreviewDisplayCadence(rateMillihertz);
      const displayIntervalMs = 1_000 / displayHz;
      cadence.onRefresh(0);
      cadence.start();
      for (let tick = 1; tick <= 5; tick += 1) {
        cadence.onRefresh(tick * displayIntervalMs);
      }
      expect(
        cadence.maxCadenceStepMs(),
        `display=${displayHz}Hz rate=${rateMillihertz}mHz`,
      ).toBeCloseTo(expectedTicks * displayIntervalMs, 5);
    }

    // Media rate faster than display clamps refreshesPerFrame to >= 1.
    const fasterThanDisplay = new LocalPreviewDisplayCadence(60_000);
    fasterThanDisplay.onRefresh(0);
    fasterThanDisplay.start();
    fasterThanDisplay.onRefresh(1_000 / 30);
    expect(fasterThanDisplay.maxCadenceStepMs()).toBeCloseTo(1_000 / 30, 5);

    // Ratio above MAX_INTEGER_REFRESH_RATIO (16) uses ceil(refreshesPerFrame) * displayIntervalMs.
    const veryLowFps = new LocalPreviewDisplayCadence(10_000);
    veryLowFps.onRefresh(0);
    veryLowFps.start();
    veryLowFps.onRefresh(1_000 / 240);
    expect(veryLowFps.maxCadenceStepMs()).toBeCloseTo(24 * (1_000 / 240), 5);
  });
});

function presentationTicks(cadence: LocalPreviewDisplayCadence, refreshRate: number, count: number) {
  cadence.onRefresh(0);
  cadence.start();
  const ticks: number[] = [];
  for (let tick = 1; tick <= count; tick++) {
    if (cadence.onRefresh(tick * 1_000 / refreshRate)) ticks.push(tick);
  }
  return ticks;
}
