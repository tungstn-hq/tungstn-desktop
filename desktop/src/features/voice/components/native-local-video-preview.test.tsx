// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Track } from "livekit-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoipScreenShareRuntime } from "@/core/types";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import { NativeVideoCanvas } from "../presentation/native-video-canvas";
import { useNativeMediaRuntimeStore } from "../state/native-media-runtime-store";
import { NativeLocalVideoPreview } from "./native-local-video-preview";

vi.mock("../presentation/native-video-canvas", () => ({ NativeVideoCanvas: vi.fn(() => null) }));
vi.mock("../presentation/encoded-video-shadow-decoder", () => ({
  subscribeEncodedVideoPreviewFrames: vi.fn(),
}));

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
});
