import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NativePresentedVideoFrame } from "./native-video-frames";
import {
  recordDue,
  recordGpuBackpressureDrop,
  recordPresented,
  recordPresentationCallback,
  recordQueueOverflow,
  recordQueued,
  recordRefresh,
  recordReleased,
  recordRendererArrival,
  recordSuperseded,
  type NativeVideoReceiverProfileSnapshot,
} from "./native-video-receiver-profile";

const TRACK_ID = "TR_screen";

function profileApi(): {
  reset(trackId?: string): void;
  snapshot(trackId: string): NativeVideoReceiverProfileSnapshot | null;
} {
  return (globalThis as typeof globalThis & {
    __tungstnNativeVideoProfile: {
      reset(trackId?: string): void;
      snapshot(trackId: string): NativeVideoReceiverProfileSnapshot | null;
    };
  }).__tungstnNativeVideoProfile;
}

function frame(
  frameId: string,
  rendererArrivalMs: number,
  webrtcRenderDeadlineUs: number,
): NativePresentedVideoFrame {
  return {
    deadlineFallback: false,
    decodeOutputMonotonicUs: 1_000_000,
    decodeOutputEpochUs: 1_700_000_000_000_000,
    decodeOutputWebrtcClockUs: webrtcRenderDeadlineUs - 20_000,
    electronDeliveryMeasurementUnavailable: false,
    electronDeliveryUs: 2_000,
    electronImportUs: 500,
    electronQueueWaitUs: 250,
    frame: {
      close: vi.fn(),
      codedHeight: 1_080,
      codedWidth: 1_920,
    } as unknown as VideoFrame,
    frameId,
    nativeBridgeElapsedUs: 3_000,
    preparationDurationUs: 800,
    preparationPath: "native-pixel-transfer",
    presentationEpoch: "epoch-1",
    rendererArrivalMs,
    renderDeadlineMs: rendererArrivalMs + 10,
    renderDeadlineEpochUs: 1_700_000_000_000_000,
    remainingRenderLeadUs: 10_000,
    renderLeadUs: 20_000,
    rotationDegrees: 0,
    sourcePixelFormat: 0x3432_3066,
    surfacePixelFormat: 0x3432_3076,
    trackId: TRACK_ID,
    webrtcRenderDeadlineUs,
    zeroCpuReadback: true,
  };
}

describe("native video receiver profile", () => {
  beforeEach(() => profileApi().reset());

  it("keeps bounded aggregate counters and interval distributions", () => {
    const first = frame("1", 100, 1_000_000);
    const second = frame("2", 116, 1_016_000);
    recordRendererArrival(first);
    recordRendererArrival(second);
    recordQueued(TRACK_ID, 1, 12);
    recordDue(TRACK_ID);
    recordSuperseded(TRACK_ID);
    recordQueueOverflow(TRACK_ID);
    recordGpuBackpressureDrop(TRACK_ID);
    recordReleased(TRACK_ID);
    recordRefresh(TRACK_ID, 100);
    recordRefresh(TRACK_ID, 108);
    recordPresented(110, first);
    recordPresented(126, second);
    recordPresentationCallback(TRACK_ID, 0.75);

    const snapshot = profileApi().snapshot(TRACK_ID);
    expect(snapshot?.counters).toEqual({
      deadlineFallbacks: 0,
      cpuUploadFrames: 0,
      cpuFrameFrames: 0,
      cpuReadbackFrames: 0,
      gpuConversionFrames: 0,
      directFrames: 0,
      due: 1,
      electronDeliveryUnmeasured: 0,
      gpuBackpressureDrops: 1,
      nativeTransferFrames: 2,
      presented: 2,
      queueOverflowDrops: 1,
      released: 1,
      rendererArrived: 2,
      superseded: 1,
      webcodecsFrames: 0,
    });
    expect(snapshot?.distributions.rendererArrivalIntervalMs.p50).toBe(16);
    expect(snapshot?.distributions.webrtcDeadlineIntervalMs.p50).toBe(16);
    expect(snapshot?.distributions.electronImportMs.mean).toBe(0.5);
    expect(snapshot?.distributions.nativeTransferMs.mean).toBe(0.8);
    expect(snapshot?.distributions.presentationCallbackMs.mean).toBe(0.75);
    expect(snapshot?.distributions.queueLeadMs.mean).toBe(12);
    expect(snapshot?.displayRefreshIntervalMs).toBe(8);
    expect(snapshot?.presentationRefreshIntervals.two).toBe(1);
    expect(snapshot?.preparationPath).toBe("native-pixel-transfer");
    expect(snapshot?.sourcePixelFormat).toBe(0x3432_3066);
    expect(snapshot?.surfacePixelFormat).toBe(0x3432_3076);
    expect(snapshot?.width).toBe(1_920);
  });

  it("retains a fixed telemetry window after sustained playback", () => {
    for (let queueDepth = 1; queueDepth <= 700; queueDepth += 1) {
      recordQueued(TRACK_ID, queueDepth);
    }

    const snapshot = profileApi().snapshot(TRACK_ID);
    expect(snapshot?.distributions.queueDepth.count).toBe(600);
    expect(snapshot?.distributions.queueDepth.max).toBe(700);
  });

  it("retains only bounded hitch snapshots", () => {
    const first = frame("1", 100, 1_000_000);
    const second = frame("2", 140, 1_016_000);
    recordRendererArrival(first);
    recordRendererArrival(second);
    recordRefresh(TRACK_ID, 100);
    recordRefresh(TRACK_ID, 108);
    recordPresented(110, first);
    recordPresented(150, second);

    const snapshot = profileApi().snapshot(TRACK_ID);
    expect(snapshot?.hitches).toHaveLength(1);
    expect(snapshot?.hitches[0]?.displayRefreshIntervals).toBe(5);
    expect(snapshot?.hitches[0]?.mediaIntervals).toBe(2.5);
    expect(snapshot?.hitches[0]?.rendererArrivalIntervalMs).toBe(40);
  });
});
