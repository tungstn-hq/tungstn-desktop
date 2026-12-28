// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Track } from "livekit-client";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import {
  LocalPreviewAdaptiveThinner,
  NativeVideoCanvas,
  presentationSurfaceSize,
  type NativeVideoFrameSubscriber,
} from "./native-video-canvas";
import type { NativePresentedVideoFrame } from "./native-video-frames";
import type {
  NativeWebGpuPresenter,
  NativeWebGpuPresenterLoss,
} from "./native-video-webgpu";

vi.mock("./native-video-webgpu", () => ({
  createNativeWebGpuPresenter: vi.fn(async () => null),
}));

function track(
  trackSid: string,
  frameSourceId = trackSid,
): NativeVoiceVideoTrack {
  return {
    frameSourceId,
    local: true,
    native: true,
    participantIdentity: "@me:example.org:DEVICE",
    source: Track.Source.ScreenShare,
    trackSid,
  };
}

describe("NativeVideoCanvas subscription lifetime", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps the frame subscription across publication SID rotation", async () => {
    const unsubscribe = vi.fn();
    const subscribeFrames = vi.fn(() => unsubscribe) as NativeVideoFrameSubscriber;

    await act(async () => {
      root.render(
        <NativeVideoCanvas
          subscribeFrames={subscribeFrames}
          track={track("screen-1", "screen-share-preview")}
        />,
      );
      await Promise.resolve();
    });

    expect(subscribeFrames).toHaveBeenCalledTimes(1);
    expect(subscribeFrames).toHaveBeenCalledWith(
      "screen-share-preview",
      expect.any(Function),
    );
    expect(unsubscribe).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <NativeVideoCanvas
          subscribeFrames={subscribeFrames}
          track={track("screen-2", "screen-share-preview")}
        />,
      );
      await Promise.resolve();
    });

    expect(subscribeFrames).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <NativeVideoCanvas
          subscribeFrames={subscribeFrames}
          track={track("screen-3", "replacement-preview")}
        />,
      );
      await Promise.resolve();
    });

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribeFrames).toHaveBeenCalledTimes(2);
  });

  it("keeps the subscriber and presenter across macOS output-rate updates", async () => {
    const unsubscribe = vi.fn();
    const subscribeFrames = vi.fn(() => unsubscribe) as NativeVideoFrameSubscriber;
    const createPresenter = vi.fn(async () => null);
    for (const rate of [60_000, 30_000, 59_940, null]) {
      await act(async () => {
        root.render(
          <NativeVideoCanvas
            createPresenter={createPresenter}
            localPreviewFrameRateMillihertz={rate}
            subscribeFrames={subscribeFrames}
            track={track("screen-1", "screen_share")}
          />,
        );
        await Promise.resolve();
      });
      expect(container.querySelector("canvas")?.getAttribute("data-native-video-local-frame-rate-millihertz"))
        .toBe(rate === null ? null : String(rate));
    }
    expect(createPresenter).toHaveBeenCalledOnce();
    expect(subscribeFrames).toHaveBeenCalledOnce();
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it("recreates a lost WebGPU presenter without remounting the canvas", async () => {
    vi.useFakeTimers();
    let resolveLoss: (loss: NativeWebGpuPresenterLoss) => void = () => undefined;
    const lost = new Promise<NativeWebGpuPresenterLoss>((resolve) => {
      resolveLoss = resolve;
    });
    const first: NativeWebGpuPresenter = {
      checkHealth: vi.fn(async () => undefined),
      dispose: vi.fn(),
      lost,
      present: vi.fn(() => "presented" as const),
    };
    const second: NativeWebGpuPresenter = {
      checkHealth: vi.fn(async () => undefined),
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present: vi.fn(() => "presented" as const),
    };
    const createPresenter = vi.fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const unsubscribe = vi.fn();
    const subscribeFrames = vi.fn(() => unsubscribe) as NativeVideoFrameSubscriber;

    try {
      await act(async () => {
        root.render(
          <NativeVideoCanvas
            createPresenter={createPresenter}
            subscribeFrames={subscribeFrames}
            track={track("screen-1")}
          />,
        );
        await Promise.resolve();
      });

      await act(async () => {
        resolveLoss({ message: "device reset", reason: "unknown" });
        await Promise.resolve();
        vi.advanceTimersByTime(100);
        await Promise.resolve();
      });

      expect(createPresenter).toHaveBeenCalledTimes(2);
      expect(first.dispose).toHaveBeenCalledOnce();
      expect(subscribeFrames).toHaveBeenCalledOnce();
      expect(unsubscribe).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recreates a presenter whose submitted work stops completing", async () => {
    vi.useFakeTimers();
    const stalled: NativeWebGpuPresenter = {
      checkHealth: vi.fn(() => new Promise<void>(() => undefined)),
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present: vi.fn(() => "presented" as const),
    };
    const recovered: NativeWebGpuPresenter = {
      checkHealth: vi.fn(async () => undefined),
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present: vi.fn(() => "presented" as const),
    };
    const createPresenter = vi.fn()
      .mockResolvedValueOnce(stalled)
      .mockResolvedValueOnce(recovered);
    const unsubscribe = vi.fn();
    const subscribeFrames = vi.fn(() => unsubscribe) as NativeVideoFrameSubscriber;

    try {
      await act(async () => {
        root.render(
          <NativeVideoCanvas
            createPresenter={createPresenter}
            subscribeFrames={subscribeFrames}
            track={track("screen-1")}
          />,
        );
        await Promise.resolve();
      });

      await act(async () => {
        vi.advanceTimersByTime(2_100);
        await Promise.resolve();
      });

      expect(createPresenter).toHaveBeenCalledTimes(2);
      expect(stalled.dispose).toHaveBeenCalledOnce();
      expect(subscribeFrames).toHaveBeenCalledOnce();
      expect(unsubscribe).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("native video presentation surface sizing", () => {
  it("renders contained video at the visible device-pixel size", () => {
    expect(presentationSurfaceSize(
      3840,
      2160,
      false,
      "contain",
      { width: 1371.6, height: 1630.4 },
      1.25,
    )).toEqual([1715, 965]);
  });

  it("retains enough pixels for a covered viewport without upscaling the source", () => {
    expect(presentationSurfaceSize(
      3840,
      2160,
      false,
      "cover",
      { width: 1371.6, height: 1630.4 },
      1.25,
    )).toEqual([3623, 2038]);
    expect(presentationSurfaceSize(
      640,
      360,
      false,
      "cover",
      { width: 1920, height: 1080 },
      2,
    )).toEqual([640, 360]);
  });

  it("caps local screen-share preview with maxBounds to 1x CSS up to 1280x720 without affecting remote tracks", () => {
    // 896x626 @ 2x DPR: remote uses 1792x1008, local screen share caps at 1x CSS (896x504).
    expect(presentationSurfaceSize(
      3840,
      2160,
      false,
      "contain",
      { width: 896, height: 626 },
      2,
    )).toEqual([1792, 1008]);
    expect(presentationSurfaceSize(
      3840,
      2160,
      false,
      "contain",
      { width: 896, height: 626 },
      2,
      { width: 896, height: 626 },
    )).toEqual([896, 504]);
    // Large viewport caps at 1280x720.
    expect(presentationSurfaceSize(
      3840,
      2160,
      false,
      "contain",
      { width: 1600, height: 900 },
      2,
      { width: 1280, height: 720 },
    )).toEqual([1280, 720]);
    // Unmeasured 0x0 viewport still applies maxBounds instead of falling back to full 4K.
    expect(presentationSurfaceSize(
      3840,
      2160,
      false,
      "contain",
      { width: 0, height: 0 },
      2,
      { width: 1280, height: 720 },
    )).toEqual([1280, 720]);
  });

  it("ignores invalid, zero, negative, or non-finite maxBounds, surfaceBounds, and devicePixelRatio", () => {
    for (const invalidMax of [
      { width: 0, height: 720 },
      { width: 1280, height: 0 },
      { width: -100, height: 720 },
      { width: Number.NaN, height: 720 },
      { width: 1280, height: Number.POSITIVE_INFINITY },
    ]) {
      expect(presentationSurfaceSize(
        3840,
        2160,
        false,
        "contain",
        { width: 896, height: 626 },
        2,
        invalidMax,
      )).toEqual([1792, 1008]);
      expect(presentationSurfaceSize(
        3840,
        2160,
        false,
        "contain",
        { width: 0, height: 0 },
        2,
        invalidMax,
      )).toEqual([3840, 2160]);
    }

    // Non-finite surfaceBounds or DPR never produce NaN or [1, 1].
    expect(presentationSurfaceSize(
      3840,
      2160,
      false,
      "contain",
      { width: Number.NaN, height: Number.POSITIVE_INFINITY },
      2,
    )).toEqual([3840, 2160]);
    expect(presentationSurfaceSize(
      3840,
      2160,
      false,
      "contain",
      { width: 896, height: 626 },
      Number.NaN,
      { width: 1280, height: 720 },
    )).toEqual([1280, 720]);
  });
});

describe("LocalPreviewAdaptiveThinner", () => {
  it("keeps remote tracks, low target rates, and fast GPUs untouched at full rate", () => {
    const remote = new LocalPreviewAdaptiveThinner(false);
    for (let i = 0; i < 5; i += 1) {
      remote.recordOverload("backpressured", 100 + i * 100, 60_000);
    }
    expect(remote.isThinning).toBe(false);
    expect(remote.shouldDropIncomingFrame(700, 60_000)).toBe(false);
    expect(remote.effectiveFrameRateMillihertz(60_000)).toBe(60_000);

    const lowRate = new LocalPreviewAdaptiveThinner(true);
    for (let i = 0; i < 5; i += 1) {
      lowRate.recordOverload("backpressured", 100 + i * 100, 30_000);
    }
    expect(lowRate.isThinning).toBe(false);
    expect(lowRate.effectiveFrameRateMillihertz(30_000)).toBe(30_000);

    const fastGpu = new LocalPreviewAdaptiveThinner(true);
    for (let i = 0; i < 10; i += 1) {
      expect(fastGpu.shouldDropIncomingFrame(100 + i * 16, 60_000)).toBe(false);
    }
    expect(fastGpu.isThinning).toBe(false);
    expect(fastGpu.effectiveFrameRateMillihertz(60_000)).toBe(60_000);
  });

  it("activates 2:1 thinning on >=3 backpressure events within 2s and recovers after 15s quiet", () => {
    const thinner = new LocalPreviewAdaptiveThinner(true);

    // Two events outside the 2s window do not trigger thinning.
    thinner.recordOverload("backpressured", 1_000, 60_000);
    thinner.recordOverload("backpressured", 2_000, 60_000);
    expect(thinner.isThinning).toBe(false);
    // Advance past 2s from t=1000 so t=1000 ages out before the 3rd event.
    thinner.recordOverload("backpressured", 3_500, 60_000);
    expect(thinner.isThinning).toBe(false);

    // Three events inside [3_500, 4_500] activate 2:1 thinning.
    thinner.recordOverload("backpressured", 4_000, 60_000);
    expect(thinner.isThinning).toBe(true);
    expect(thinner.effectiveFrameRateMillihertz(60_000)).toBe(30_000);
    expect(thinner.effectiveFrameRateMillihertz(59_940)).toBe(29_970);

    // Alternates keep/drop cleanly.
    expect(thinner.shouldDropIncomingFrame(4_016, 60_000)).toBe(false);
    expect(thinner.shouldDropIncomingFrame(4_033, 60_000)).toBe(true);
    expect(thinner.shouldDropIncomingFrame(4_050, 60_000)).toBe(false);
    expect(thinner.shouldDropIncomingFrame(4_067, 60_000)).toBe(true);

    // Still thinning at 14.999s quiet.
    expect(thinner.shouldDropIncomingFrame(18_999, 60_000)).toBe(false);
    expect(thinner.isThinning).toBe(true);

    // Restores full rate cleanly at >=15s quiet (19_000 = 4_000 + 15_000).
    expect(thinner.shouldDropIncomingFrame(19_000, 60_000)).toBe(false);
    expect(thinner.isThinning).toBe(false);
    expect(thinner.effectiveFrameRateMillihertz(60_000)).toBe(60_000);
  });

  it("activates 2:1 thinning on >=10 lateOverOneRefresh events within 2s", () => {
    const thinner = new LocalPreviewAdaptiveThinner(true);
    for (let i = 0; i < 9; i += 1) {
      thinner.recordOverload("late", 1_000 + i * 100, 60_000);
      expect(thinner.isThinning).toBe(false);
    }
    thinner.recordOverload("late", 1_950, 60_000);
    expect(thinner.isThinning).toBe(true);
    expect(thinner.effectiveFrameRateMillihertz(60_000)).toBe(30_000);
  });

  it("handles non-finite rates, high-frequency overload bursts, and backward clock skew cleanly", () => {
    const thinner = new LocalPreviewAdaptiveThinner(true);

    // Non-finite rates never activate thinning or return unsafe non-finite rates.
    for (const badRate of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (let i = 0; i < 5; i += 1) {
        thinner.recordOverload("backpressured", 1_000 + i * 10, badRate);
      }
      expect(thinner.isThinning).toBe(false);
      expect(thinner.shouldDropIncomingFrame(1_100, badRate)).toBe(false);
      expect(thinner.effectiveFrameRateMillihertz(badRate)).toBeNull();
    }

    // Rapid burst of 200 overload events stays bounded and recovers cleanly after 15s quiet.
    for (let i = 0; i < 200; i += 1) {
      thinner.recordOverload("backpressured", 5_000 + i, 60_000);
      thinner.recordOverload("late", 5_000 + i, 60_000);
    }
    expect(thinner.isThinning).toBe(true);

    // Simulate a backward clock jump (e.g. from 5_199 ms back to 1_000 ms).
    // Future-skewed timestamps are purged and lastOverloadAtMs clamps so recovery still runs after 15s.
    expect(thinner.shouldDropIncomingFrame(1_000, 60_000)).toBe(false);
    expect(thinner.isThinning).toBe(true);
    expect(thinner.shouldDropIncomingFrame(16_000, 60_000)).toBe(false);
    expect(thinner.isThinning).toBe(false);
    expect(thinner.effectiveFrameRateMillihertz(60_000)).toBe(60_000);
  });

  it("backs off recovery quiet window exponentially (15s -> 30s -> 60s -> 120s cap) and resets in resetStream()", () => {
    const thinner = new LocalPreviewAdaptiveThinner(true);
    const triggerThinning = (baseMs: number) => {
      thinner.recordOverload("backpressured", baseMs, 60_000);
      thinner.recordOverload("backpressured", baseMs + 100, 60_000);
      thinner.recordOverload("backpressured", baseMs + 200, 60_000);
      expect(thinner.isThinning).toBe(true);
    };

    // 1st activation: 15_000 ms quiet window.
    let now = 1_000;
    triggerThinning(now);
    expect(thinner.currentRecoveryQuietMs).toBe(15_000);
    thinner.checkRecovery(now + 200 + 14_999, 60_000);
    expect(thinner.isThinning).toBe(true);
    thinner.checkRecovery(now + 200 + 15_000, 60_000);
    expect(thinner.isThinning).toBe(false);

    // 2nd activation: 30_000 ms quiet window.
    now = 30_000;
    triggerThinning(now);
    expect(thinner.currentRecoveryQuietMs).toBe(30_000);
    thinner.checkRecovery(now + 200 + 29_999, 60_000);
    expect(thinner.isThinning).toBe(true);
    thinner.checkRecovery(now + 200 + 30_000, 60_000);
    expect(thinner.isThinning).toBe(false);

    // 3rd activation: 60_000 ms quiet window.
    now = 100_000;
    triggerThinning(now);
    expect(thinner.currentRecoveryQuietMs).toBe(60_000);
    thinner.checkRecovery(now + 200 + 59_999, 60_000);
    expect(thinner.isThinning).toBe(true);
    thinner.checkRecovery(now + 200 + 60_000, 60_000);
    expect(thinner.isThinning).toBe(false);

    // 4th activation: 120_000 ms quiet window (cap).
    now = 200_000;
    triggerThinning(now);
    expect(thinner.currentRecoveryQuietMs).toBe(120_000);
    thinner.checkRecovery(now + 200 + 119_999, 60_000);
    expect(thinner.isThinning).toBe(true);
    thinner.checkRecovery(now + 200 + 120_000, 60_000);
    expect(thinner.isThinning).toBe(false);

    // 5th activation: remains capped at 120_000 ms.
    now = 400_000;
    triggerThinning(now);
    expect(thinner.currentRecoveryQuietMs).toBe(120_000);

    // resetStream() resets backoff back to 15_000 ms.
    thinner.resetStream();
    expect(thinner.isThinning).toBe(false);
    expect(thinner.currentRecoveryQuietMs).toBe(15_000);
    triggerThinning(600_000);
    expect(thinner.currentRecoveryQuietMs).toBe(15_000);
  });
});

describe("NativeVideoCanvas local 4K60 preview protections", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  });

  function makePresentedFrame(
    trackId: string,
    index: number,
    nowMs: number,
    overrides: Partial<NativePresentedVideoFrame> = {},
  ): {
    presented: NativePresentedVideoFrame;
    close: ReturnType<typeof vi.fn>;
    releaseImportedTexture: ReturnType<typeof vi.fn>;
  } {
    const close = vi.fn();
    const releaseImportedTexture = vi.fn();
    const frame = {
      close,
      clone: vi.fn(),
      codedHeight: 2160,
      codedWidth: 3840,
      displayHeight: 2160,
      displayWidth: 3840,
      timestamp: index * 16_667,
    } as unknown as VideoFrame;
    return {
      close,
      releaseImportedTexture,
      presented: {
        deadlineFallback: true,
        decodeOutputEpochUs: Math.round(nowMs * 1_000),
        decodeOutputMonotonicUs: 0,
        decodeOutputWebrtcClockUs: 0,
        electronDeliveryMeasurementUnavailable: true,
        electronDeliveryUs: 0,
        electronImportUs: 0,
        electronQueueWaitUs: 0,
        frame,
        frameId: String(index),
        nativeBridgeElapsedUs: 0,
        preparationDurationUs: 0,
        preparationPath: "webcodecs",
        presentationEpoch: "preview-1",
        remainingRenderLeadUs: 0,
        renderDeadlineEpochUs: Math.round(nowMs * 1_000),
        renderDeadlineMs: nowMs,
        renderLeadUs: 0,
        rendererArrivalMs: nowMs,
        releaseImportedTexture,
        rotationDegrees: 0,
        sourcePixelFormat: 0,
        surfacePixelFormat: 0,
        trackId,
        webrtcRenderDeadlineUs: 0,
        zeroCpuReadback: true,
        ...overrides,
      },
    };
  }

  it("caps local screen-share canvas backing size and drops alternate incoming frames on backpressure", async () => {
    vi.useFakeTimers();
    let frameListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    const subscribeFrames: NativeVideoFrameSubscriber = (_trackId, listener) => {
      frameListener = listener;
      return () => { frameListener = null; };
    };
    const present = vi.fn()
      .mockReturnValueOnce("backpressured" as const)
      .mockReturnValueOnce("backpressured" as const)
      .mockReturnValueOnce("backpressured" as const)
      .mockReturnValue("presented" as const);
    const presenter: NativeWebGpuPresenter = {
      checkHealth: vi.fn(async () => undefined),
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present,
    };
    const createPresenter = vi.fn(async () => presenter);

    const origDpr = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });

    try {
      await act(async () => {
        root.render(
          <NativeVideoCanvas
            createPresenter={createPresenter}
            localPreviewFrameRateMillihertz={60_000}
            subscribeFrames={subscribeFrames}
            track={track("screen-1", "screen_share")}
          />,
        );
        await Promise.resolve();
      });

      const canvas = container.querySelector("canvas")!;
      // Without ResizeObserver bounds (0x0 in happy-dom), local screen share caps at 1280x720.
      expect(frameListener).not.toBeNull();

      // Trigger 3 backpressured presentations within 2s to activate 2:1 thinning.
      for (let i = 0; i < 3; i += 1) {
        const now = performance.now();
        const { presented } = makePresentedFrame("screen_share", i, now);
        frameListener!(presented);
        vi.advanceTimersByTime(17);
      }
      expect(present).toHaveBeenCalledTimes(3);
      expect(canvas.width).toBe(1280);
      expect(canvas.height).toBe(720);

      // Once 2:1 thinning is active, every alternate incoming frame is closed immediately
      // BEFORE timeline.push().
      const now = performance.now();
      const kept = makePresentedFrame("screen_share", 10, now + 100);
      const dropped = makePresentedFrame("screen_share", 11, now + 116);
      frameListener!(kept.presented);
      frameListener!(dropped.presented);

      expect(kept.close).not.toHaveBeenCalled();
      expect(dropped.close).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: origDpr });
    }
  });

  it("stops subscription, rAF, queued frame leases, and the 1s health interval while paused, then resumes without recreating presenter", async () => {
    vi.useFakeTimers();
    let frameListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    const unsubscribe = vi.fn(() => { frameListener = null; });
    const subscribeFrames = vi.fn((_trackId: string, listener: (frame: NativePresentedVideoFrame) => void) => {
      frameListener = listener;
      return unsubscribe;
    }) as NativeVideoFrameSubscriber;
    const checkHealth = vi.fn(async () => undefined);
    const presenter: NativeWebGpuPresenter = {
      checkHealth,
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present: vi.fn(() => "presented" as const),
    };
    const createPresenter = vi.fn(async () => presenter);

    await act(async () => {
      root.render(
        <NativeVideoCanvas
          createPresenter={createPresenter}
          localPreviewFrameRateMillihertz={60_000}
          paused={false}
          subscribeFrames={subscribeFrames}
          track={track("screen-1", "screen_share")}
        />,
      );
      await Promise.resolve();
    });

    expect(createPresenter).toHaveBeenCalledOnce();
    expect(subscribeFrames).toHaveBeenCalledTimes(1);

    // Health interval fires while running.
    await act(async () => {
      vi.advanceTimersByTime(1_050);
      await Promise.resolve();
    });
    expect(checkHealth).toHaveBeenCalledTimes(1);

    // Queue a future-deadline frame before pausing so discard() must release its lease.
    const queued = makePresentedFrame("screen_share", 1, performance.now() + 500, {
      preparationPath: "direct",
    });
    frameListener!(queued.presented);
    expect(queued.close).not.toHaveBeenCalled();

    // Pause: unsubscribes, releases queued frames, stops health checks, keeps presenter alive.
    await act(async () => {
      root.render(
        <NativeVideoCanvas
          createPresenter={createPresenter}
          localPreviewFrameRateMillihertz={60_000}
          paused
          subscribeFrames={subscribeFrames}
          track={track("screen-1", "screen_share")}
        />,
      );
      await Promise.resolve();
    });

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(queued.close).toHaveBeenCalledOnce();
    expect(queued.releaseImportedTexture).toHaveBeenCalledOnce();
    expect(presenter.dispose).not.toHaveBeenCalled();
    expect(container.querySelector("canvas")).not.toBeNull();

    // Zero GPU health wakeups while paused even across 5 seconds.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(checkHealth).toHaveBeenCalledTimes(1);

    // Resume: re-subscribes and restarts health checks without recreating presenter.
    await act(async () => {
      root.render(
        <NativeVideoCanvas
          createPresenter={createPresenter}
          localPreviewFrameRateMillihertz={60_000}
          paused={false}
          subscribeFrames={subscribeFrames}
          track={track("screen-1", "screen_share")}
        />,
      );
      await Promise.resolve();
    });

    expect(createPresenter).toHaveBeenCalledOnce();
    expect(subscribeFrames).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(1_050);
      await Promise.resolve();
    });
    expect(checkHealth).toHaveBeenCalledTimes(2);
  });

  it("caps non-WebCodecs local preview timeline to 2 frames and clamps non-direct cadence to 30 FPS so thinner never double-thins", async () => {
    vi.useFakeTimers();
    let frameListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    const subscribeFrames: NativeVideoFrameSubscriber = (_trackId, listener) => {
      frameListener = listener;
      return () => { frameListener = null; };
    };
    const present = vi.fn()
      .mockReturnValueOnce("backpressured" as const)
      .mockReturnValueOnce("backpressured" as const)
      .mockReturnValueOnce("backpressured" as const)
      .mockReturnValue("presented" as const);
    const presenter: NativeWebGpuPresenter = {
      checkHealth: vi.fn(async () => undefined),
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present,
    };
    const createPresenter = vi.fn(async () => presenter);

    await act(async () => {
      root.render(
        <NativeVideoCanvas
          createPresenter={createPresenter}
          localPreviewFrameRateMillihertz={60_000}
          subscribeFrames={subscribeFrames}
          track={track("screen-1", "screen_share")}
        />,
      );
      await Promise.resolve();
    });

    // Push 3 native cpu-frame surfaces with future deadlines: maxFrames=2 must immediately
    // evict and release frame 1 so we never starve MAX_TRACK_LEASES=3.
    const now = performance.now();
    const f1 = makePresentedFrame("screen_share", 1, now + 500, {
      preparationPath: "cpu-frame",
      zeroCpuReadback: false,
    });
    const f2 = makePresentedFrame("screen_share", 2, now + 533, {
      preparationPath: "cpu-frame",
      zeroCpuReadback: false,
    });
    const f3 = makePresentedFrame("screen_share", 3, now + 566, {
      preparationPath: "cpu-frame",
      zeroCpuReadback: false,
    });
    frameListener!(f1.presented);
    frameListener!(f2.presented);
    expect(f1.close).not.toHaveBeenCalled();
    expect(f2.close).not.toHaveBeenCalled();
    frameListener!(f3.presented);
    expect(f1.close).toHaveBeenCalledOnce();
    expect(f1.releaseImportedTexture).toHaveBeenCalledOnce();
    expect(f2.close).not.toHaveBeenCalled();
    expect(f3.close).not.toHaveBeenCalled();

    // Advance past the buffered frames and trigger 3 backpressured presentations on cpu-frame
    // while localPreviewFrameRateMillihertz is 60_000: because non-direct native frames clamp
    // rate to 30_000 (< 50_000 threshold), adaptive thinning MUST NOT activate.
    vi.advanceTimersByTime(600);
    for (let i = 0; i < 3; i += 1) {
      const t = performance.now();
      const { presented } = makePresentedFrame("screen_share", 10 + i, t, {
        preparationPath: "cpu-frame",
        zeroCpuReadback: false,
      });
      frameListener!(presented);
      vi.advanceTimersByTime(34);
    }

    // Subsequent incoming frames must NOT be alternate-dropped by the adaptive thinner.
    const afterNow = performance.now();
    const nextA = makePresentedFrame("screen_share", 20, afterNow + 200, {
      preparationPath: "cpu-frame",
      zeroCpuReadback: false,
    });
    const nextB = makePresentedFrame("screen_share", 21, afterNow + 233, {
      preparationPath: "cpu-frame",
      zeroCpuReadback: false,
    });
    frameListener!(nextA.presented);
    frameListener!(nextB.presented);
    expect(nextA.close).not.toHaveBeenCalled();
    expect(nextB.close).not.toHaveBeenCalled();
  });
});
