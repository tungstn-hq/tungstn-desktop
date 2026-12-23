import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativePresentedVideoFrame } from "./native-video-frames";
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
});
