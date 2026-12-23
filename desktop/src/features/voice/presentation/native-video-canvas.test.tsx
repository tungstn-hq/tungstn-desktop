// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Track } from "livekit-client";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import {
  NativeVideoCanvas,
  presentationSurfaceSize,
  type NativeVideoFrameSubscriber,
} from "./native-video-canvas";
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
});
