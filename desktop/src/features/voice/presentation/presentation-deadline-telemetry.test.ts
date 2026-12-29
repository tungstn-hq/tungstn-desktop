import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasScheduledRenderDeadline,
  isUnscheduledLocalFrame,
  type NativePresentedVideoFrame,
} from "./native-video-frames";
import { PresentationDeadlineTelemetry } from "./presentation-deadline-telemetry";

function frameWithDeadline(
  renderDeadlineMs: number,
  rendererArrivalMs = renderDeadlineMs - 5,
): NativePresentedVideoFrame {
  return {
    deadlineFallback: false,
    decodeOutputEpochUs: 1_700_000_000_000_000,
    decodeOutputMonotonicUs: 10_000,
    decodeOutputWebrtcClockUs: 10_000,
    electronDeliveryMeasurementUnavailable: false,
    electronDeliveryUs: 500,
    electronImportUs: 200,
    electronQueueWaitUs: 100,
    frame: {
      close: vi.fn(),
      codedHeight: 1080,
      codedWidth: 1920,
      displayHeight: 1080,
      displayWidth: 1920,
      format: "NV12",
      timestamp: Math.round(renderDeadlineMs * 1_000),
    } as unknown as VideoFrame,
    frameId: String(renderDeadlineMs),
    nativeBridgeElapsedUs: 500,
    preparationDurationUs: 0,
    preparationPath: "direct",
    presentationEpoch: "1",
    releaseImportedTexture: vi.fn(),
    remainingRenderLeadUs: 5_000,
    renderDeadlineEpochUs: 1_700_000_000_000_000 + Math.round(renderDeadlineMs * 1_000),
    renderDeadlineMs,
    rendererArrivalMs,
    renderLeadUs: 5_000,
    rotationDegrees: 0,
    sourcePixelFormat: 0x3231_564e,
    surfacePixelFormat: 0x3231_564e,
    trackId: "TR_screen",
    webrtcRenderDeadlineUs: Math.round(renderDeadlineMs * 1_000),
    zeroCpuReadback: true,
  };
}

describe("PresentationDeadlineTelemetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("falls back to the 60 Hz refresh interval when no refreshes have been observed", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const telemetry = new PresentationDeadlineTelemetry("TR_screen", 0);

    expect(telemetry.oneRefreshThresholdMs()).toBeCloseTo(1_000 / 60, 6);

    // 10 ms lateness is below 16.67 ms (not counted); 17 ms lateness exceeds 16.67 ms (counted).
    telemetry.record(1_000, frameWithDeadline(990));
    telemetry.record(5_000, frameWithDeadline(4_983));

    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy.mock.calls[0]?.[0]).toContain("presented=2");
    expect(debugSpy.mock.calls[0]?.[0]).toContain("lateOverOneRefresh=1");
  });

  it("adapts lateOverOneRefresh to observed 144 Hz display refreshes", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const telemetry = new PresentationDeadlineTelemetry("TR_screen", 0);
    const interval144Hz = 1_000 / 144;

    for (let tick = 0; tick < 20; tick += 1) {
      telemetry.recordRefresh(tick * interval144Hz);
    }

    expect(telemetry.oneRefreshThresholdMs()).toBeCloseTo(interval144Hz, 4);

    // 5 ms lateness is within one 144 Hz refresh (6.94 ms); 10 ms lateness exceeds it.
    telemetry.record(1_000, frameWithDeadline(995));
    telemetry.record(2_000, frameWithDeadline(1_990));
    telemetry.record(5_000, frameWithDeadline(4_992));

    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy.mock.calls[0]?.[0]).toContain("presented=3");
    expect(debugSpy.mock.calls[0]?.[0]).toContain("lateOverOneRefresh=2");
  });

  it("supports explicit refreshIntervalMs overrides and ignores out-of-range refresh gaps", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const telemetry = new PresentationDeadlineTelemetry("TR_screen", 0);

    // Simulate 144 Hz ticks plus a backgrounded-tab pause (> 250 ms) and reset.
    const interval144Hz = 1_000 / 144;
    for (let tick = 0; tick < 10; tick += 1) {
      telemetry.recordRefresh(tick * interval144Hz);
    }
    telemetry.recordRefresh(2_000);
    telemetry.resetRefreshTracking();
    telemetry.recordRefresh(3_000);
    telemetry.recordRefresh(3_000 + interval144Hz);

    expect(telemetry.oneRefreshThresholdMs()).toBeCloseTo(interval144Hz, 4);
    expect(telemetry.oneRefreshThresholdMs(1_000 / 240)).toBeCloseTo(1_000 / 240, 6);
    expect(telemetry.oneRefreshThresholdMs(Number.NaN)).toBeCloseTo(interval144Hz, 4);

    // Explicit 240 Hz (4.17 ms) override flags 5 ms lateness.
    telemetry.record(5_000, frameWithDeadline(4_995), 1_000 / 240);

    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy.mock.calls[0]?.[0]).toContain("lateOverOneRefresh=1");
  });

  it("excludes unscheduled local frames from lateness while still counting deadlineFallbacks and expired remote frames", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const telemetry = new PresentationDeadlineTelemetry("TR_local", 0);
    const interval160Hz = 1_000 / 160;
    for (let tick = 0; tick < 20; tick += 1) {
      telemetry.recordRefresh(tick * interval160Hz);
    }

    const unscheduledLocal: NativePresentedVideoFrame = {
      ...frameWithDeadline(980, 980),
      deadlineFallback: true,
      decodeOutputWebrtcClockUs: 0,
      webrtcRenderDeadlineUs: 0,
    };
    expect(isUnscheduledLocalFrame(unscheduledLocal)).toBe(true);
    expect(hasScheduledRenderDeadline(unscheduledLocal)).toBe(false);

    // 20 ms queue wait exceeds 6.25 ms one-refresh interval, but unscheduled local frames
    // must report 0 deadline lateness and 0 lateOverOneRefresh while incrementing deadlineFallbacks.
    telemetry.record(1_000, unscheduledLocal);
    telemetry.record(5_000, {
      ...unscheduledLocal,
      frameId: "5000",
      renderDeadlineMs: 4_975,
      rendererArrivalMs: 4_975,
    });

    expect(debugSpy).toHaveBeenCalledTimes(1);
    const localReport = debugSpy.mock.calls[0]?.[0] as string;
    expect(localReport).toContain("presented=2");
    expect(localReport).toContain("deadlineFallbacks=2");
    expect(localReport).toContain("lateOverOneRefresh=0");
    expect(localReport).toContain("averageDeadlineLatenessMs=0.00");
    expect(localReport).toContain("maxDeadlineLatenessMs=0.00");

    // Expired remote frames (webrtcRenderDeadlineUs > 0, deadlineFallback: true) are NOT
    // unscheduled local frames and must still count toward lateOverOneRefresh and lateness stats.
    const expiredRemote: NativePresentedVideoFrame = {
      ...frameWithDeadline(9_980, 9_980),
      deadlineFallback: true,
      decodeOutputWebrtcClockUs: 9_950_000,
      webrtcRenderDeadlineUs: 9_980_000,
    };
    expect(isUnscheduledLocalFrame(expiredRemote)).toBe(false);
    expect(hasScheduledRenderDeadline(expiredRemote)).toBe(false);

    telemetry.record(10_000, expiredRemote);
    expect(debugSpy).toHaveBeenCalledTimes(2);
    const remoteReport = debugSpy.mock.calls[1]?.[0] as string;
    expect(remoteReport).toContain("presented=1");
    expect(remoteReport).toContain("deadlineFallbacks=1");
    expect(remoteReport).toContain("lateOverOneRefresh=1");
    expect(remoteReport).toContain("averageDeadlineLatenessMs=20.00");
    expect(remoteReport).toContain("maxDeadlineLatenessMs=20.00");
  });

  it("honors explicit positive finite latenessThresholdMs for scheduled WebCodecs frames and falls back on invalid thresholds", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const telemetry = new PresentationDeadlineTelemetry("TR_webcodecs", 0);
    const interval160Hz = 1_000 / 160;
    for (let tick = 0; tick < 20; tick += 1) {
      telemetry.recordRefresh(tick * interval160Hz);
    }

    const webcodecsFrame = (deadlineMs: number): NativePresentedVideoFrame => ({
      ...frameWithDeadline(deadlineMs, deadlineMs - 33),
      deadlineFallback: false,
      decodeOutputWebrtcClockUs: 0,
      preparationPath: "webcodecs",
      webrtcRenderDeadlineUs: 0,
    });
    expect(isUnscheduledLocalFrame(webcodecsFrame(1_000))).toBe(false);
    expect(hasScheduledRenderDeadline(webcodecsFrame(1_000))).toBe(true);

    // 20 ms lateness is <= 25 ms (cadenceStepMs 18.75 + oneRefreshMs 6.25) -> NOT late.
    telemetry.record(1_000, webcodecsFrame(980), undefined, 25);
    // 26 ms lateness is > 25 ms -> late.
    telemetry.record(2_000, webcodecsFrame(1_974), undefined, 25);
    // Invalid thresholds (0, -5, NaN, Infinity, null) fall back to 6.25 ms -> 10 ms lateness IS late.
    telemetry.record(3_000, webcodecsFrame(2_990), undefined, 0);
    telemetry.record(3_500, webcodecsFrame(3_490), undefined, -5);
    telemetry.record(4_000, webcodecsFrame(3_990), undefined, Number.NaN);
    telemetry.record(4_500, webcodecsFrame(4_490), undefined, Number.POSITIVE_INFINITY);
    telemetry.record(5_000, webcodecsFrame(4_990), undefined, null);

    expect(debugSpy).toHaveBeenCalledTimes(1);
    const report = debugSpy.mock.calls[0]?.[0] as string;
    expect(report).toContain("presented=7");
    expect(report).toContain("deadlineFallbacks=0");
    expect(report).toContain("lateOverOneRefresh=6");
  });

  it("ignores non-finite nowMs without poisoning subsequent telemetry reports", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const telemetry = new PresentationDeadlineTelemetry("TR_screen", 0);

    telemetry.record(Number.NaN, frameWithDeadline(1_000));
    telemetry.record(Number.POSITIVE_INFINITY, frameWithDeadline(1_000));
    telemetry.record(Number.NEGATIVE_INFINITY, frameWithDeadline(1_000));
    expect(debugSpy).not.toHaveBeenCalled();

    telemetry.record(5_000, frameWithDeadline(4_995));
    expect(debugSpy).toHaveBeenCalledTimes(1);
    const report = debugSpy.mock.calls[0]?.[0] as string;
    expect(report).toContain("presented=1");
    expect(report).toContain("lateOverOneRefresh=0");
    expect(report).toContain("averageDeadlineLatenessMs=5.00");
    expect(report).toContain("maxDeadlineLatenessMs=5.00");
  });
});
