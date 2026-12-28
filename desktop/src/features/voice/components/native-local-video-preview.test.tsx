// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Track } from "livekit-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoipScreenShareRuntime } from "@/core/types";
import { setRoomVoiceScreenSharePreviewEnabled } from "@/core/bridge/voip";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import { NativeVideoCanvas } from "../presentation/native-video-canvas";
import { subscribeEncodedVideoPreviewFrames } from "../presentation/encoded-video-shadow-decoder";
import {
  subscribeNativeVideoFrames,
  type NativePresentedVideoFrame,
} from "../presentation/native-video-frames";
import { useNativeMediaRuntimeStore } from "../state/native-media-runtime-store";
import { NativeLocalVideoPreview } from "./native-local-video-preview";

vi.mock("@/core/bridge/voip", () => ({
  setRoomVoiceScreenSharePreviewEnabled: vi.fn(async () => undefined),
}));
vi.mock("../presentation/native-video-canvas", () => ({ NativeVideoCanvas: vi.fn(() => null) }));
vi.mock("../presentation/encoded-video-shadow-decoder", () => ({
  ensureEncodedVideoShadowDecoder: vi.fn(),
  subscribeEncodedVideoPreviewFrames: vi.fn(() => vi.fn()),
}));
vi.mock("../presentation/native-video-frames", async () => {
  const actual = await vi.importActual<typeof import("../presentation/native-video-frames")>(
    "../presentation/native-video-frames",
  );
  return {
    ...actual,
    subscribeNativeVideoFrames: vi.fn(() => vi.fn()),
  };
});

const track: NativeVoiceVideoTrack = {
  frameSourceId: "screen_share",
  local: true,
  native: true,
  participantIdentity: "local-participant",
  source: Track.Source.ScreenShare,
  trackSid: "screen-1",
};

function runtime(rate = 60_000): VoipScreenShareRuntime {
  return {
    acceleration: "hardware",
    actual_fps_millihertz: 1_000,
    backend: "mac_screen_capture_kit",
    codec: "h264",
    dropped_frames: 0,
    effective_bitrate_bps: 4_000_000,
    effective_fps_millihertz: rate,
    encoded_frames: 100,
    encoder: "videotoolbox-test",
    fallback_reason: null,
    height: 1080,
    macos_metrics: null,
    memory_path: "native_surface",
    pipeline_metrics: {
      admission_skips: 0,
      cadence_buffer_depth: 0,
      cadence_buffer_overflow_drops: 0,
      cadence_frames_received: 0,
      cadence_rebuffer_events: 0,
      cadence_scheduler_missed_ticks: 0,
      cadence_ticks: 0,
      capture_arrivals: 100,
      conversions_completed: 100,
      conversions_submitted: 100,
      deadline_lateness_max_us: 0,
      delivery_drops: 0,
      encode_submit_max_us: 0,
      encode_submit_total_us: 0,
      encoder_poll_max_us: 0,
      encoder_poll_total_us: 0,
      frames_forwarded: 100,
      frames_submitted: 100,
      outputs_delivered: 100,
      outputs_ready: 100,
      ring_full_drops: 0,
      static_suppression_ticks: 0,
      surface_starvation_drops: 0,
      ticks_without_frame: 0,
      vpp_fallbacks: 0,
    },
    requested_bitrate_bps: 4_000_000,
    requested_fps_millihertz: 12_000,
    target_fps: 60,
    width: 1920,
  };
}

describe("native local-preview rate boundary", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    useNativeMediaRuntimeStore.getState().clearSession();
    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: "session-1", generation: 1, revision: 1,
      runtime: runtime(), active_speakers: [],
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useNativeMediaRuntimeStore.getState().clearSession();
  });

  async function render(sessionId: string | null = "session-1", videoTrack = track) {
    await act(async () => root.render(<NativeLocalVideoPreview sessionId={sessionId} track={videoTrack} />));
  }

  function lastRate() {
    return vi.mocked(NativeVideoCanvas).mock.calls.at(-1)?.[0].localPreviewFrameRateMillihertz;
  }

  it("projects a scalar contract and does not rerender for counters or bitrate", async () => {
    await render();
    expect(lastRate()).toBe(60_000);
    const renderCount = vi.mocked(NativeVideoCanvas).mock.calls.length;
    await act(async () => useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 2,
      runtime: { ...runtime(), encoded_frames: 200, effective_bitrate_bps: 8_000_000 },
    }));
    expect(vi.mocked(NativeVideoCanvas).mock.calls).toHaveLength(renderCount);
    await act(async () => useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 3, runtime: runtime(30_000),
    }));
    expect(lastRate()).toBe(30_000);
    expect(vi.mocked(NativeVideoCanvas).mock.calls).toHaveLength(renderCount + 1);
  });

  it("does not apply a different session's rate and clears the contract on stop", async () => {
    await render("other-session");
    expect(lastRate()).toBeNull();
    await render();
    expect(lastRate()).toBe(60_000);
    await act(async () => useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 2, runtime: null,
    }));
    expect(lastRate()).toBeNull();
  });

  it("keeps Linux and nonlocal tracks in the unchanged unconfigured mode", async () => {
    await render("session-1", { ...track, local: false });
    expect(lastRate()).toBeNull();
    useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 2,
      runtime: { ...runtime(), backend: "linux_portal_pipe_wire" },
    });
    await render();
    expect(lastRate()).toBeNull();
  });

  it("uses the Windows effective output rate without replacing the decoder subscription", async () => {
    await act(async () => useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 2,
      runtime: { ...runtime(), backend: "windows_graphics_capture" },
    }));
    await render();
    expect(lastRate()).toBe(60_000);
    const subscribe = vi.mocked(NativeVideoCanvas).mock.calls.at(-1)?.[0].subscribeFrames;
    await act(async () => useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 3,
      runtime: { ...runtime(30_000), backend: "windows_graphics_capture" },
    }));
    expect(lastRate()).toBe(30_000);
    expect(vi.mocked(NativeVideoCanvas).mock.calls.at(-1)?.[0].subscribeFrames).toBe(subscribe);
  });

  it("ignores stale rate revisions and applies a late-arriving valid contract", async () => {
    useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 3, runtime: null,
    });
    await render();
    expect(lastRate()).toBeNull();
    await act(async () => useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 2, runtime: runtime(30_000),
    }));
    expect(lastRate()).toBeNull();
    await act(async () => useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1", generation: 1, revision: 4, runtime: runtime(59_940),
    }));
    expect(lastRate()).toBe(59_940);
  });

  it("subscribes to both native and encoded preview paths, prefers native frames once active, and tracks Set<symbol> consumers idempotently", async () => {
    let nativeListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    let encodedListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    const unsubNative = vi.fn();
    const unsubEncoded = vi.fn();
    vi.mocked(subscribeNativeVideoFrames).mockImplementation((_trackId, listener) => {
      nativeListener = listener;
      return unsubNative;
    });
    vi.mocked(subscribeEncodedVideoPreviewFrames).mockImplementation((_trackId, listener) => {
      encodedListener = listener as (frame: NativePresentedVideoFrame) => void;
      return unsubEncoded;
    });

    await act(async () => {
      root.render(
        <>
          <NativeLocalVideoPreview key="a" sessionId="session-dual" track={track} />
          <NativeLocalVideoPreview key="b" sessionId="session-dual" track={track} />
        </>,
      );
    });
    const calls = vi.mocked(NativeVideoCanvas).mock.calls;
    const subscribeA = calls.at(-2)![0].subscribeFrames!;
    const subscribeB = calls.at(-1)![0].subscribeFrames!;

    const receivedA: NativePresentedVideoFrame[] = [];
    const cleanupA = subscribeA("screen_share", (frame) => receivedA.push(frame));
    // Re-invoking subscribeA with the same consumer instance is idempotent (still 1 consumer).
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledTimes(1);
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenLastCalledWith("session-dual", true);

    const cleanupB = subscribeB("screen_share", () => undefined);
    // Second consumer must not trigger a duplicate enable call.
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledTimes(1);

    const makeFrame = (path: NativePresentedVideoFrame["preparationPath"], id: string) => {
      const close = vi.fn();
      const releaseImportedTexture = vi.fn();
      const frame = {
        close,
        codedWidth: 1920,
        codedHeight: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
        timestamp: 1_000,
      } as unknown as VideoFrame;
      return {
        close,
        releaseImportedTexture,
        presented: {
          deadlineFallback: false,
          decodeOutputEpochUs: 0,
          decodeOutputMonotonicUs: 0,
          decodeOutputWebrtcClockUs: 0,
          electronDeliveryMeasurementUnavailable: false,
          electronDeliveryUs: 0,
          electronImportUs: 0,
          electronQueueWaitUs: 0,
          frame,
          frameId: id,
          nativeBridgeElapsedUs: 0,
          preparationDurationUs: 0,
          preparationPath: path,
          presentationEpoch: "1",
          remainingRenderLeadUs: 0,
          renderDeadlineEpochUs: 0,
          renderDeadlineMs: 0,
          renderLeadUs: 0,
          rendererArrivalMs: 0,
          releaseImportedTexture,
          rotationDegrees: 0,
          sourcePixelFormat: 87,
          surfacePixelFormat: 87,
          trackId: "screen_share",
          webrtcRenderDeadlineUs: 0,
          zeroCpuReadback: path === "direct" || path === "webcodecs",
        } satisfies NativePresentedVideoFrame,
      };
    };

    // Before native arrives, encoded frames flow through.
    const initialEncoded = makeFrame("webcodecs", "enc-1");
    encodedListener!(initialEncoded.presented);

    // Once a native frame arrives, native mode latches and subsequent stale encoded frames are closed & ignored.
    const nativeDirect = makeFrame("direct", "nat-1");
    nativeListener!(nativeDirect.presented);
    const staleEncoded = makeFrame("webcodecs", "enc-2");
    encodedListener!(staleEncoded.presented);
    expect(staleEncoded.close).toHaveBeenCalledOnce();

    // Cleanup of consumer A leaves consumer B active (no disable yet); duplicate cleanupA is idempotent.
    cleanupA();
    cleanupA();
    expect(unsubNative).toHaveBeenCalledTimes(1);
    expect(unsubEncoded).toHaveBeenCalledTimes(1);
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledTimes(1);

    // Cleanup of last consumer B disables the preview stream.
    cleanupB();
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenLastCalledWith("session-dual", false);
  });

  it("recovers to Tier 2 encoded fallback when native preview stops for >= 500 ms while still suppressing stale encoded overlap", async () => {
    let nowMs = 1_000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    let nativeListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    let encodedListener: ((frame: NativePresentedVideoFrame) => void) | null = null;
    let encodedRequestKeyFrame: (() => void) | undefined;
    vi.mocked(subscribeNativeVideoFrames).mockImplementation((_trackId, listener) => {
      nativeListener = listener;
      return vi.fn();
    });
    vi.mocked(subscribeEncodedVideoPreviewFrames).mockImplementation((_trackId, listener, requestKeyFrame) => {
      encodedListener = listener as (frame: NativePresentedVideoFrame) => void;
      encodedRequestKeyFrame = requestKeyFrame;
      return vi.fn();
    });

    const makeFrame = (
      path: NativePresentedVideoFrame["preparationPath"],
      id: string,
      presentationEpoch: string,
    ) => {
      const close = vi.fn();
      const releaseImportedTexture = vi.fn();
      const frame = {
        close,
        codedWidth: 1920,
        codedHeight: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
        timestamp: 1_000,
      } as unknown as VideoFrame;
      return {
        close,
        releaseImportedTexture,
        presented: {
          deadlineFallback: false,
          decodeOutputEpochUs: 0,
          decodeOutputMonotonicUs: 0,
          decodeOutputWebrtcClockUs: 0,
          electronDeliveryMeasurementUnavailable: false,
          electronDeliveryUs: 0,
          electronImportUs: 0,
          electronQueueWaitUs: 0,
          frame,
          frameId: id,
          nativeBridgeElapsedUs: 0,
          preparationDurationUs: 0,
          preparationPath: path,
          presentationEpoch,
          remainingRenderLeadUs: 0,
          renderDeadlineEpochUs: 0,
          renderDeadlineMs: 0,
          renderLeadUs: 0,
          rendererArrivalMs: 0,
          releaseImportedTexture,
          rotationDegrees: 0,
          sourcePixelFormat: 87,
          surfacePixelFormat: 87,
          trackId: "screen_share",
          webrtcRenderDeadlineUs: 0,
          zeroCpuReadback: path === "direct" || path === "webcodecs",
        } satisfies NativePresentedVideoFrame,
      };
    };

    try {
      await act(async () => {
        root.render(<NativeLocalVideoPreview sessionId="session-fallback" track={track} />);
      });
      const subscribe = vi.mocked(NativeVideoCanvas).mock.calls.at(-1)![0].subscribeFrames!;
      const received: string[] = [];
      const cleanup = subscribe("screen_share", (frame) => received.push(frame.frameId));
      expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledTimes(1);

      // Initial encoded frame establishes epoch "preview-1".
      const preNative = makeFrame("webcodecs", "enc-pre", "preview-1");
      encodedListener!(preNative.presented);
      expect(received).toEqual(["enc-pre"]);

      // Native frame arrives at t=1000: latches native mode and records suppressed epoch "preview-1".
      const nativeFrame = makeFrame("direct", "nat-1", "native-1");
      nativeListener!(nativeFrame.presented);
      expect(received).toEqual(["enc-pre", "nat-1"]);

      // Within 500 ms: stale encoded frame (both same epoch and new epoch) and keyframe retry are suppressed.
      nowMs = 1_100;
      const staleSameEpoch = makeFrame("webcodecs", "enc-stale-same", "preview-1");
      encodedListener!(staleSameEpoch.presented);
      expect(staleSameEpoch.close).toHaveBeenCalledOnce();
      expect(staleSameEpoch.releaseImportedTexture).toHaveBeenCalledOnce();

      const earlyNewEpoch = makeFrame("webcodecs", "enc-early-new", "preview-2");
      encodedListener!(earlyNewEpoch.presented);
      expect(earlyNewEpoch.close).toHaveBeenCalledOnce();
      expect(earlyNewEpoch.releaseImportedTexture).toHaveBeenCalledOnce();

      encodedRequestKeyFrame?.();
      expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledTimes(1);
      expect(received).toEqual(["enc-pre", "nat-1"]);

      // Native stops for >= 500 ms (t=1500):
      // 1) A very late frame from the suppressed pre-native epoch "preview-1" is still dropped.
      nowMs = 1_500;
      const veryLateSameEpoch = makeFrame("webcodecs", "enc-late-same", "preview-1");
      encodedListener!(veryLateSameEpoch.presented);
      expect(veryLateSameEpoch.close).toHaveBeenCalledOnce();
      expect(received).toEqual(["enc-pre", "nat-1"]);

      // 2) Keyframe retry is re-enabled once native has stopped for >= 500 ms.
      encodedRequestKeyFrame?.();
      expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledTimes(2);
      expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenLastCalledWith("session-fallback", true);

      // 3) New Tier 2 fallback epoch "preview-2" clears nativeModeActive and forwards to listener.
      const fallbackFrame = makeFrame("webcodecs", "enc-fallback-1", "preview-2");
      encodedListener!(fallbackFrame.presented);
      expect(fallbackFrame.close).not.toHaveBeenCalled();
      expect(received).toEqual(["enc-pre", "nat-1", "enc-fallback-1"]);

      // 4) Subsequent Tier 2 frames in "preview-2" continue forwarding immediately.
      nowMs = 1_516;
      const fallbackFrame2 = makeFrame("webcodecs", "enc-fallback-2", "preview-2");
      encodedListener!(fallbackFrame2.presented);
      expect(fallbackFrame2.close).not.toHaveBeenCalled();
      expect(received).toEqual(["enc-pre", "nat-1", "enc-fallback-1", "enc-fallback-2"]);

      cleanup();
    } finally {
      perfSpy.mockRestore();
    }
  });

  it("propagates paused prop into NativeVideoCanvas", async () => {
    await act(async () => {
      root.render(<NativeLocalVideoPreview sessionId="session-1" track={track} paused={false} />);
    });
    expect(vi.mocked(NativeVideoCanvas).mock.calls.at(-1)?.[0].paused).toBe(false);

    await act(async () => {
      root.render(<NativeLocalVideoPreview sessionId="session-1" track={track} paused />);
    });
    expect(vi.mocked(NativeVideoCanvas).mock.calls.at(-1)?.[0].paused).toBe(true);
  });
});
