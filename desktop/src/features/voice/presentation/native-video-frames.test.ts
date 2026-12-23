import { describe, expect, it, vi } from "vitest";
import {
  BoundedVideoFrameWriter,
  rendererDeadlineFromRemainingLead,
  type NativePresentedVideoFrame,
} from "./native-video-frames";

function fakeFrame(timestamp: number): VideoFrame {
  return {
    close: vi.fn(),
    codedHeight: 1080,
    codedWidth: 1920,
    format: "NV12",
    timestamp,
  } as unknown as VideoFrame;
}

function presented(timestamp: number, epoch = "1"): NativePresentedVideoFrame {
  return {
    deadlineFallback: false,
    decodeOutputMonotonicUs: 10_000,
    decodeOutputEpochUs: 1_700_000_000_000_000,
    decodeOutputWebrtcClockUs: timestamp - 10_000,
    electronDeliveryMeasurementUnavailable: false,
    electronDeliveryUs: 1_000,
    electronImportUs: 500,
    electronQueueWaitUs: 250,
    frame: fakeFrame(timestamp),
    frameId: String(timestamp),
    nativeBridgeElapsedUs: 1_000,
    preparationDurationUs: 0,
    preparationPath: "direct",
    presentationEpoch: epoch,
    rendererArrivalMs: timestamp / 1_000,
    renderDeadlineMs: timestamp / 1_000,
    renderDeadlineEpochUs: 1_700_000_000_000_000 + timestamp,
    remainingRenderLeadUs: 0,
    renderLeadUs: 2_000,
    releaseImportedTexture: vi.fn(),
    rotationDegrees: 0,
    sourcePixelFormat: 0x3432_3076,
    surfacePixelFormat: 0x3432_3076,
    trackId: "TR_screen",
    webrtcRenderDeadlineUs: timestamp,
    zeroCpuReadback: true,
  };
}

describe("BoundedVideoFrameWriter", () => {
  it("writes serially and replaces the pending frame", async () => {
    let finishFirst: () => void = () => undefined;
    const firstWrite = new Promise<void>((resolve) => { finishFirst = resolve; });
    const writes: VideoFrame[] = [];
    const writer = {
      abort: vi.fn(async () => undefined),
      releaseLock: vi.fn(),
      write: vi.fn((frame: VideoFrame) => {
        writes.push(frame);
        return writes.length === 1 ? firstWrite : Promise.resolve();
      }),
    };
    const pump = new BoundedVideoFrameWriter(writer, vi.fn());
    const first = presented(1);
    const replaced = presented(2);
    const newest = presented(3);
    pump.submit(first);
    pump.submit(replaced);
    pump.submit(newest);

    expect(writes).toEqual([first.frame]);
    expect(replaced.frame.close).toHaveBeenCalledOnce();
    finishFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toEqual([first.frame, newest.frame]);
    expect(first.frame.close).not.toHaveBeenCalled();
    expect(first.releaseImportedTexture).toHaveBeenCalledOnce();
    expect(newest.frame.close).not.toHaveBeenCalled();
  });

  it("closes a frame when the writer rejects it synchronously", () => {
    const error = new Error("writer is unavailable");
    const onError = vi.fn();
    const writer = {
      abort: vi.fn(async () => undefined),
      releaseLock: vi.fn(),
      write: vi.fn(() => {
        throw error;
      }),
    };
    const pump = new BoundedVideoFrameWriter(writer, onError);
    const frame = presented(1);

    pump.submit(frame);

    expect(frame.frame.close).toHaveBeenCalledOnce();
    expect(frame.releaseImportedTexture).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(error);
  });
});

describe("rendererDeadlineFromRemainingLead", () => {
  it("anchors the deadline to renderer arrival without consulting wall time", () => {
    const expected = {
      deadlineMs: 262.5,
      fallback: false,
      remainingLeadUs: 12_500,
    };
    for (const simulatedWallClockStepMs of [-5_000, 5_000]) {
      const diagnosticEpochMs = Date.now() + simulatedWallClockStepMs;
      expect(Number.isFinite(diagnosticEpochMs)).toBe(true);
      expect(rendererDeadlineFromRemainingLead(250, 12_500)).toEqual(expected);
    }
  });

  it("makes missing, expired, or implausible leads immediately due", () => {
    expect(rendererDeadlineFromRemainingLead(250, -1)).toEqual({
      deadlineMs: 250,
      fallback: true,
      remainingLeadUs: 0,
    });
    expect(rendererDeadlineFromRemainingLead(250, 5_000_001).fallback).toBe(true);
    expect(rendererDeadlineFromRemainingLead(250, Number.NaN).fallback).toBe(true);
  });
});
