// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Track } from "livekit-client";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import {
  isLocalPreviewPresentationOverloaded,
  LocalPreviewAdaptiveThinner,
  NativeVideoCanvas,
  presentationSurfaceSize,
  type NativeVideoFrameSubscriber,
} from "./native-video-canvas";
import { LocalPreviewDisplayCadence } from "./local-preview-display-cadence";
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

function installDeterministicRafClock(initialMs = 0) {
  let nowMs = initialMs;
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();

  const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  });
  const cancelSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
    callbacks.delete(id);
  });

  return {
    get now() {
      return nowMs;
    },
    setNow(ms: number) {
      nowMs = ms;
    },
    advance(deltaMs: number) {
      nowMs += deltaMs;
    },
    tickAt(ms: number) {
      nowMs = ms;
      const pending = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of pending) {
        cb(nowMs);
      }
    },
    restore() {
      callbacks.clear();
      perfSpy.mockRestore();
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    },
  };
}

describe("isLocalPreviewPresentationOverloaded", () => {
  it("ignores deadline lateness for unscheduled local and non-scheduled frames while catching slow draws", () => {
    // Unscheduled Tier 0 native frame: huge queue/deadline lateness with fast draw is healthy.
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: true,
      scheduledDeadline: false,
      deadlineLatenessMs: 50,
      drawDurationMs: 2,
      oneRefreshMs: 1_000 / 160,
      cadenceStepMs: null,
      effectiveRateMillihertz: 60_000,
    })).toBe(false);

    // Exact media interval boundary is not slow (strictly greater than).
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: true,
      scheduledDeadline: false,
      deadlineLatenessMs: 50,
      drawDurationMs: 1_000_000 / 60_000,
      oneRefreshMs: 1_000 / 160,
      cadenceStepMs: null,
      effectiveRateMillihertz: 60_000,
    })).toBe(false);

    // Synchronous draw exceeding media interval (> 16.67 ms at 60 FPS) triggers overload.
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: true,
      scheduledDeadline: false,
      deadlineLatenessMs: 0,
      drawDurationMs: 17,
      oneRefreshMs: 1_000 / 160,
      cadenceStepMs: null,
      effectiveRateMillihertz: 60_000,
    })).toBe(true);

    // Thinned 30 FPS expands slow-draw threshold to 33.33 ms.
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: true,
      scheduledDeadline: false,
      deadlineLatenessMs: 0,
      drawDurationMs: 25,
      oneRefreshMs: 1_000 / 160,
      cadenceStepMs: null,
      effectiveRateMillihertz: 30_000,
    })).toBe(false);
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: true,
      scheduledDeadline: false,
      deadlineLatenessMs: 0,
      drawDurationMs: 34,
      oneRefreshMs: 1_000 / 160,
      cadenceStepMs: null,
      effectiveRateMillihertz: 30_000,
    })).toBe(true);

    // Non-scheduled fallback frame (scheduledDeadline: false) also checks only slowDraw.
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: false,
      scheduledDeadline: false,
      deadlineLatenessMs: 100,
      drawDurationMs: 1,
      oneRefreshMs: 1_000 / 240,
      cadenceStepMs: 16.67,
      effectiveRateMillihertz: 60_000,
    })).toBe(false);
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: false,
      scheduledDeadline: false,
      deadlineLatenessMs: 0,
      drawDurationMs: 20,
      oneRefreshMs: 1_000 / 240,
      cadenceStepMs: 16.67,
      effectiveRateMillihertz: 60_000,
    })).toBe(true);
  });

  it("uses cadenceStepMs + oneRefreshMs for scheduled WebCodecs frames across 60/120/144/160/240 Hz and thinned 30 Hz", () => {
    for (const refreshHz of [60, 120, 144, 160, 240]) {
      const oneRefreshMs = 1_000 / refreshHz;
      for (const effectiveRateMillihertz of [60_000, 30_000]) {
        const cadence = new LocalPreviewDisplayCadence(effectiveRateMillihertz);
        cadence.onRefresh(0);
        cadence.start();
        for (let tick = 1; tick <= 5; tick += 1) {
          cadence.onRefresh(tick * oneRefreshMs);
        }
        const cadenceStepMs = cadence.maxCadenceStepMs();
        expect(cadenceStepMs).not.toBeNull();
        const thresholdMs = cadenceStepMs! + oneRefreshMs;

        expect(
          isLocalPreviewPresentationOverloaded({
            unscheduledLocal: false,
            scheduledDeadline: true,
            deadlineLatenessMs: thresholdMs - 0.01,
            drawDurationMs: 1,
            oneRefreshMs,
            cadenceStepMs,
            effectiveRateMillihertz,
          }),
          `below threshold ${refreshHz}Hz @ ${effectiveRateMillihertz}mHz`,
        ).toBe(false);

        expect(
          isLocalPreviewPresentationOverloaded({
            unscheduledLocal: false,
            scheduledDeadline: true,
            deadlineLatenessMs: thresholdMs + 0.01,
            drawDurationMs: 1,
            oneRefreshMs,
            cadenceStepMs,
            effectiveRateMillihertz,
          }),
          `above threshold ${refreshHz}Hz @ ${effectiveRateMillihertz}mHz`,
        ).toBe(true);
      }
    }

    // Without active cadence (cadenceStepMs: null), falls back to oneRefreshMs.
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: false,
      scheduledDeadline: true,
      deadlineLatenessMs: 6.25,
      drawDurationMs: 1,
      oneRefreshMs: 6.25,
      cadenceStepMs: null,
      effectiveRateMillihertz: 60_000,
    })).toBe(false);
    expect(isLocalPreviewPresentationOverloaded({
      unscheduledLocal: false,
      scheduledDeadline: true,
      deadlineLatenessMs: 6.3,
      drawDurationMs: 1,
      oneRefreshMs: 6.25,
      cadenceStepMs: null,
      effectiveRateMillihertz: 60_000,
    })).toBe(true);
  });

  it("handles NaN, Infinity, negative, zero, and null inputs safely", () => {
    for (const badRate of [null, 0, -60_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isLocalPreviewPresentationOverloaded({
        unscheduledLocal: true,
        scheduledDeadline: false,
        deadlineLatenessMs: 0,
        drawDurationMs: 100,
        oneRefreshMs: 6.25,
        cadenceStepMs: null,
        effectiveRateMillihertz: badRate,
      })).toBe(false);
    }
    for (const badDraw of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isLocalPreviewPresentationOverloaded({
        unscheduledLocal: true,
        scheduledDeadline: false,
        deadlineLatenessMs: 0,
        drawDurationMs: badDraw,
        oneRefreshMs: 6.25,
        cadenceStepMs: null,
        effectiveRateMillihertz: 60_000,
      })).toBe(false);
    }
    for (const badLateness of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isLocalPreviewPresentationOverloaded({
        unscheduledLocal: false,
        scheduledDeadline: true,
        deadlineLatenessMs: badLateness,
        drawDurationMs: 1,
        oneRefreshMs: 6.25,
        cadenceStepMs: 18.75,
        effectiveRateMillihertz: 60_000,
      })).toBe(false);
    }
    for (const badRefresh of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isLocalPreviewPresentationOverloaded({
        unscheduledLocal: false,
        scheduledDeadline: true,
        deadlineLatenessMs: 100,
        drawDurationMs: 1,
        oneRefreshMs: badRefresh,
        cadenceStepMs: 18.75,
        effectiveRateMillihertz: 60_000,
      })).toBe(false);
    }
    // Invalid cadenceStepMs falls back to oneRefreshMs threshold safely.
    for (const badCadence of [null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isLocalPreviewPresentationOverloaded({
        unscheduledLocal: false,
        scheduledDeadline: true,
        deadlineLatenessMs: 10,
        drawDurationMs: 1,
        oneRefreshMs: 6.25,
        cadenceStepMs: badCadence,
        effectiveRateMillihertz: 60_000,
      })).toBe(true);
    }
  });
});

describe("NativeVideoCanvas high-refresh local preview thinner & cadence", () => {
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

  function makeLocalFrame(
    index: number,
    arrivalMs: number,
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
        decodeOutputEpochUs: Math.round(arrivalMs * 1_000),
        decodeOutputMonotonicUs: 0,
        decodeOutputWebrtcClockUs: 0,
        electronDeliveryMeasurementUnavailable: true,
        electronDeliveryUs: 0,
        electronImportUs: 0,
        electronQueueWaitUs: 0,
        frame,
        frameId: `frame-${index}`,
        nativeBridgeElapsedUs: 0,
        preparationDurationUs: 0,
        preparationPath: "direct",
        presentationEpoch: "tier0-1",
        remainingRenderLeadUs: 0,
        renderDeadlineEpochUs: Math.round(arrivalMs * 1_000),
        renderDeadlineMs: arrivalMs,
        renderLeadUs: 0,
        rendererArrivalMs: arrivalMs,
        releaseImportedTexture,
        rotationDegrees: 0,
        sourcePixelFormat: 0,
        surfacePixelFormat: 0,
        trackId: "screen_share",
        webrtcRenderDeadlineUs: 0,
        zeroCpuReadback: true,
        ...overrides,
      },
    };
  }

  for (const refreshHz of [160, 240]) {
    it(`presents all 120 Tier 0 frames on immediate next rAF with zero thinner drops at ${refreshHz} Hz`, async () => {
      const clock = installDeterministicRafClock(0);
      const refreshIntervalMs = 1_000 / refreshHz;
      let frameListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
      const subscribeFrames: NativeVideoFrameSubscriber = (_trackId, listener) => {
        frameListener = listener;
        return () => { frameListener = null; };
      };
      const presentedIds: string[] = [];
      const presenter: NativeWebGpuPresenter = {
        checkHealth: vi.fn(async () => undefined),
        dispose: vi.fn(),
        lost: new Promise(() => undefined),
        present: vi.fn((frame) => {
          presentedIds.push(frame.frameId);
          return "presented" as const;
        }),
      };
      const createPresenter = vi.fn(async () => presenter);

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
        expect(frameListener).not.toBeNull();

        // Warm up telemetry refresh estimator to exact display interval.
        let rafMs = 0;
        for (let tick = 1; tick <= 20; tick += 1) {
          rafMs = tick * refreshIntervalMs;
          clock.tickAt(rafMs);
        }

        const frameIntervalMs = 1_000 / 60;
        for (let i = 0; i < 120; i += 1) {
          // Deliver frame slightly after previous rAF, then advance to the very next rAF
          // (including occasional > 1 refresh jitter to verify zero false-late thinning).
          const arrivalMs = rafMs + 0.5;
          clock.setNow(arrivalMs);
          const item = makeLocalFrame(i, arrivalMs);
          frameListener!(item.presented);

          // Must never be dropped on arrival by the thinner.
          expect(item.close).not.toHaveBeenCalled();
          expect(item.releaseImportedTexture).not.toHaveBeenCalled();

          // Very next rAF must present this exact frame immediately (bypassing display cadence).
          const jitterMs = i % 3 === 0 ? 2.5 : 0;
          rafMs = arrivalMs + refreshIntervalMs + jitterMs;
          clock.tickAt(rafMs);

          expect(presentedIds).toHaveLength(i + 1);
          expect(presentedIds[i]).toBe(item.presented.frameId);
          expect(item.close).toHaveBeenCalledOnce();
          expect(item.releaseImportedTexture).toHaveBeenCalledOnce();

          // Run remaining idle rAF ticks until the next 60 FPS frame arrival.
          const nextFrameDueMs = arrivalMs + frameIntervalMs;
          while (rafMs + refreshIntervalMs < nextFrameDueMs) {
            rafMs += refreshIntervalMs;
            clock.tickAt(rafMs);
          }
        }

        expect(presentedIds).toHaveLength(120);
      } finally {
        clock.restore();
      }
    });
  }

  it("activates 2:1 thinning on 3 backpressured Tier 0 frames and recovers cleanly after 15s healthy at 160 Hz", async () => {
    const clock = installDeterministicRafClock(0);
    const refreshIntervalMs = 1_000 / 160;
    let frameListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    const subscribeFrames: NativeVideoFrameSubscriber = (_trackId, listener) => {
      frameListener = listener;
      return () => { frameListener = null; };
    };
    let backpressureRemaining = 3;
    const present = vi.fn(() => {
      if (backpressureRemaining > 0) {
        backpressureRemaining -= 1;
        return "backpressured" as const;
      }
      return "presented" as const;
    });
    const presenter: NativeWebGpuPresenter = {
      checkHealth: vi.fn(async () => undefined),
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present,
    };
    const createPresenter = vi.fn(async () => presenter);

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

      let rafMs = 0;
      for (let tick = 1; tick <= 20; tick += 1) {
        rafMs = tick * refreshIntervalMs;
        clock.tickAt(rafMs);
      }

      const frameIntervalMs = 1_000 / 60;
      let frameIndex = 0;
      const sendAndPresentFrame = (waitMs = refreshIntervalMs + 2.5) => {
        const arrivalMs = rafMs + 0.5;
        clock.setNow(arrivalMs);
        const item = makeLocalFrame(frameIndex++, arrivalMs);
        frameListener!(item.presented);
        const droppedOnArrival = item.close.mock.calls.length > 0;
        rafMs = arrivalMs + waitMs;
        clock.tickAt(rafMs);
        const nextFrameDueMs = arrivalMs + frameIntervalMs;
        while (rafMs + refreshIntervalMs < nextFrameDueMs) {
          rafMs += refreshIntervalMs;
          clock.tickAt(rafMs);
        }
        return droppedOnArrival;
      };

      // Trigger 3 backpressured frames to activate 2:1 thinning.
      for (let i = 0; i < 3; i += 1) {
        expect(sendAndPresentFrame(refreshIntervalMs)).toBe(false);
      }
      expect(present).toHaveBeenCalledTimes(3);

      // Verify 2:1 thinning is active immediately after backpressure.
      let droppedDuringThinning = 0;
      for (let i = 0; i < 10; i += 1) {
        if (sendAndPresentFrame()) droppedDuringThinning += 1;
      }
      expect(droppedDuringThinning).toBe(5);

      // Feed 15.5 seconds of healthy Tier 0 frames even with > 1 refresh wait (8.75 ms > 6.25 ms).
      // Previously this falsely tripped lateOverOneRefresh and permanently locked thinning.
      const recoveryEndMs = rafMs + 15_500;
      while (rafMs < recoveryEndMs) {
        sendAndPresentFrame();
      }

      // After recovery, zero incoming frames are dropped.
      let droppedAfterRecovery = 0;
      for (let i = 0; i < 20; i += 1) {
        if (sendAndPresentFrame()) droppedAfterRecovery += 1;
      }
      expect(droppedAfterRecovery).toBe(0);
    } finally {
      clock.restore();
    }
  });

  it("triggers thinning on slow synchronous Tier 0 draws (> 16.67 ms) and recovers once fast again", async () => {
    const clock = installDeterministicRafClock(0);
    const refreshIntervalMs = 1_000 / 160;
    let frameListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    const subscribeFrames: NativeVideoFrameSubscriber = (_trackId, listener) => {
      frameListener = listener;
      return () => { frameListener = null; };
    };
    let simulatedDrawMs = 20;
    const presenter: NativeWebGpuPresenter = {
      checkHealth: vi.fn(async () => undefined),
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present: vi.fn(() => {
        clock.advance(simulatedDrawMs);
        return "presented" as const;
      }),
    };
    const createPresenter = vi.fn(async () => presenter);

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

      let rafMs = 0;
      for (let tick = 1; tick <= 20; tick += 1) {
        rafMs = tick * refreshIntervalMs;
        clock.tickAt(rafMs);
      }

      // 10 slow draws (> 16.67 ms) inside 2s trigger 2:1 thinning.
      let frameIndex = 0;
      for (let i = 0; i < 10; i += 1) {
        const arrivalMs = rafMs + 1;
        clock.setNow(arrivalMs);
        const item = makeLocalFrame(frameIndex++, arrivalMs);
        frameListener!(item.presented);
        expect(item.close).not.toHaveBeenCalled();
        rafMs = arrivalMs + refreshIntervalMs;
        clock.tickAt(rafMs);
        rafMs = clock.now;
      }

      // Thinning is now active: every alternate frame is dropped immediately on arrival.
      simulatedDrawMs = 1;
      const arrivalA = rafMs + 5;
      clock.setNow(arrivalA);
      const kept = makeLocalFrame(frameIndex++, arrivalA);
      const dropped = makeLocalFrame(frameIndex++, arrivalA + 16.67);
      frameListener!(kept.presented);
      clock.setNow(arrivalA + 16.67);
      frameListener!(dropped.presented);
      expect(kept.close).not.toHaveBeenCalled();
      expect(dropped.close).toHaveBeenCalledOnce();
      expect(dropped.releaseImportedTexture).toHaveBeenCalledOnce();
    } finally {
      clock.restore();
    }
  });

  for (const refreshHz of [144, 160, 240]) {
    it(`keeps scheduled WebCodecs unthinned under normal cadence jitter, trips above threshold, and recovers at 30 Hz on ${refreshHz} Hz`, async () => {
      const clock = installDeterministicRafClock(0);
      const refreshIntervalMs = 1_000 / refreshHz;
      const frameIntervalMs = 1_000 / 60;
      let frameListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
      const subscribeFrames: NativeVideoFrameSubscriber = (_trackId, listener) => {
        frameListener = listener;
        return () => { frameListener = null; };
      };
      const presenter: NativeWebGpuPresenter = {
        checkHealth: vi.fn(async () => undefined),
        dispose: vi.fn(),
        lost: new Promise(() => undefined),
        present: vi.fn(() => "presented" as const),
      };
      const createPresenter = vi.fn(async () => presenter);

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

        // Warm up refresh estimator and display cadence interval estimate.
        let nextRafMs = refreshIntervalMs;
        for (let tick = 1; tick <= 20; tick += 1) {
          clock.tickAt(nextRafMs);
          nextRafMs += refreshIntervalMs;
        }

        let frameIndex = 0;
        let nextFrameMs = clock.now + 1;

        const runWindow = (
          frameCount: number,
          deadlineOffsetForFrame: (indexInWindow: number) => number,
        ): { droppedOnArrival: number } => {
          let droppedOnArrival = 0;
          let sent = 0;
          while (sent < frameCount) {
            if (nextFrameMs <= nextRafMs) {
              const arrivalMs = nextFrameMs;
              const deadlineMs = arrivalMs + deadlineOffsetForFrame(sent);
              clock.setNow(arrivalMs);
              const item = makeLocalFrame(frameIndex++, arrivalMs, {
                deadlineFallback: false,
                preparationPath: "webcodecs",
                presentationEpoch: "webcodecs-1",
                renderDeadlineMs: deadlineMs,
                renderLeadUs: Math.max(0, Math.round((deadlineMs - arrivalMs) * 1_000)),
                remainingRenderLeadUs: Math.max(0, Math.round((deadlineMs - arrivalMs) * 1_000)),
              });
              frameListener!(item.presented);
              if (item.close.mock.calls.length > 0) droppedOnArrival += 1;
              sent += 1;
              nextFrameMs += frameIntervalMs;
            } else {
              clock.tickAt(nextRafMs);
              nextRafMs += refreshIntervalMs;
            }
          }
          return { droppedOnArrival };
        };

        // Phase 1: Normal cadence jitter (deadline offset +20 ms means presented ~13-20 ms after
        // renderDeadlineMs: > oneRefreshMs for 144/160/240 Hz, but <= cadenceStepMs + oneRefreshMs).
        const phase1 = runWindow(120, (i) => (i === 0 ? 100 / 3 : 20));
        expect(phase1.droppedOnArrival).toBe(0);

        // Phase 2: Stale deadlines (50+ ms late, > cadenceStepMs + oneRefreshMs) trip thinning.
        runWindow(20, () => -20);
        // Drain any stale queued frames before testing thinned state.
        for (let i = 0; i < 15; i += 1) {
          clock.tickAt(nextRafMs);
          nextRafMs += refreshIntervalMs;
        }
        nextFrameMs = clock.now + 1;

        // Confirm 2:1 thinning is active right now.
        const checkThinned = runWindow(10, () => 100 / 3);
        expect(checkThinned.droppedOnArrival).toBe(5);

        // Phase 3: While thinned to 30 Hz, frames experience ~22-31 ms cadence lateness
        // (above 160 Hz/240 Hz 60-FPS thresholds of 25.0/20.83 ms, but within 30-FPS
        // cadenceStepMs + oneRefreshMs of 41.67/43.75/37.5 ms). After > 15s quiet,
        // thinner must recover cleanly.
        runWindow(960, (i) => (i < 4 ? 100 / 3 : 1));

        // Verify full 60 FPS rate has recovered (zero drops on arrival).
        const afterRecovery = runWindow(20, () => 20);
        expect(afterRecovery.droppedOnArrival).toBe(0);
      } finally {
        clock.restore();
      }
    });
  }

  it("switches cleanly between scheduled WebCodecs cadence and unscheduled Tier 0 direct frames", async () => {
    const clock = installDeterministicRafClock(0);
    const refreshIntervalMs = 1_000 / 160;
    let frameListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    const subscribeFrames: NativeVideoFrameSubscriber = (_trackId, listener) => {
      frameListener = listener;
      return () => { frameListener = null; };
    };
    const presentedIds: string[] = [];
    const presenter: NativeWebGpuPresenter = {
      checkHealth: vi.fn(async () => undefined),
      dispose: vi.fn(),
      lost: new Promise(() => undefined),
      present: vi.fn((frame) => {
        presentedIds.push(frame.frameId);
        return "presented" as const;
      }),
    };
    const createPresenter = vi.fn(async () => presenter);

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

      let rafMs = 0;
      for (let tick = 1; tick <= 20; tick += 1) {
        rafMs = tick * refreshIntervalMs;
        clock.tickAt(rafMs);
      }

      // Start on scheduled WebCodecs so LocalPreviewDisplayCadence becomes active.
      const wcStartMs = rafMs + 1;
      clock.setNow(wcStartMs);
      const wc0 = makeLocalFrame(0, wcStartMs, {
        deadlineFallback: false,
        preparationPath: "webcodecs",
        presentationEpoch: "wc-epoch",
        renderDeadlineMs: wcStartMs + 10,
      });
      frameListener!(wc0.presented);
      rafMs = wcStartMs + 12;
      clock.tickAt(rafMs);
      expect(presentedIds).toEqual(["frame-0"]);

      // Now switch to unscheduled Tier 0 direct frames: cadence must reset so the very next
      // rAF presents immediately rather than waiting 2-3 refreshes.
      const tier0Ms = rafMs + 1;
      clock.setNow(tier0Ms);
      const t0 = makeLocalFrame(1, tier0Ms, {
        deadlineFallback: true,
        preparationPath: "direct",
        presentationEpoch: "tier0-epoch",
        renderDeadlineMs: tier0Ms,
      });
      frameListener!(t0.presented);
      rafMs = tier0Ms + refreshIntervalMs;
      clock.tickAt(rafMs);
      expect(presentedIds).toEqual(["frame-0", "frame-1"]);
      expect(t0.close).toHaveBeenCalledOnce();
      expect(t0.releaseImportedTexture).toHaveBeenCalledOnce();

      // Switch back to scheduled WebCodecs: future deadline is respected (not shown early).
      const wcBackMs = rafMs + 1;
      clock.setNow(wcBackMs);
      const wc1 = makeLocalFrame(2, wcBackMs, {
        deadlineFallback: false,
        preparationPath: "webcodecs",
        presentationEpoch: "wc-epoch-2",
        renderDeadlineMs: wcBackMs + 25,
      });
      frameListener!(wc1.presented);
      rafMs = wcBackMs + refreshIntervalMs;
      clock.tickAt(rafMs);
      expect(presentedIds).toEqual(["frame-0", "frame-1"]);

      rafMs = wcBackMs + 26;
      clock.tickAt(rafMs);
      expect(presentedIds).toEqual(["frame-0", "frame-1", "frame-2"]);
    } finally {
      clock.restore();
    }
  });
});
