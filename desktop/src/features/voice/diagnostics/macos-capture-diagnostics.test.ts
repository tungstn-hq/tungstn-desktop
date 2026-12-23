// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoipScreenShareRuntime } from "@/core/types";
import { useNativeMediaRuntimeStore, type NativeScreenShareRuntimeUpdate } from "../state/native-media-runtime-store";
import { counterDelta, LocalPreviewObservation, summarizeMacosCapture } from "./macos-capture-diagnostics";
import { profileMacosLocalPreview } from "./macos-local-preview-profile";

function update(seconds: number): NativeScreenShareRuntimeUpdate {
  const timing = { samples: seconds * 60, total_us: seconds * 60_000, max_us: 4_000, over_budget: 0 };
  const metrics: NonNullable<VoipScreenShareRuntime["macos_metrics"]> = {
    elapsed_us: seconds * 1_000_000, complete_frames: seconds * 60, idle_frames: seconds * 2,
    blank_frames: 0, suspended_frames: 0, started_frames: 0, stopped_frames: 0,
    other_frames: 0, missing_image_frames: 0, encoder_pending_frames: 1,
    applied_fps_millihertz: 60_000, capture_queue_depth: 5, unavailable_display_time_frames: 0,
    source_interval: timing, callback_interval: timing, display_to_callback: timing,
    capture_lock_wait: timing, capture_callback: timing, surface_transfer: timing,
    encode_submit: timing, encode_completion: timing,
  };
  const runtime: VoipScreenShareRuntime = {
    backend: "mac_screen_capture_kit", memory_path: "native_surface", acceleration: "hardware",
    codec: "h264", encoder: "test-hardware", width: 1728, height: 1116, target_fps: 60,
    requested_bitrate_bps: 4_000_000, requested_fps_millihertz: 60_000,
    effective_bitrate_bps: 4_000_000, effective_fps_millihertz: 60_000,
    actual_fps_millihertz: 60_000, encoded_frames: seconds * 60, dropped_frames: 0,
    fallback_reason: null, macos_metrics: metrics,
    pipeline_metrics: {
      capture_arrivals: seconds * 62, admission_skips: 0, surface_starvation_drops: 0,
      cadence_ticks: 0, cadence_frames_received: 0, cadence_rebuffer_events: 0,
      cadence_buffer_depth: 0, cadence_buffer_overflow_drops: 0, cadence_scheduler_missed_ticks: 0,
      conversions_submitted: seconds * 60, conversions_completed: seconds * 60,
      ring_full_drops: 0, frames_forwarded: seconds * 60, frames_submitted: seconds * 60,
      encode_submit_total_us: 0, encode_submit_max_us: 0, encoder_poll_total_us: 0,
      encoder_poll_max_us: 0, deadline_lateness_max_us: 0, outputs_ready: seconds * 60,
      outputs_delivered: seconds * 60, delivery_drops: 0, static_suppression_ticks: 0,
      ticks_without_frame: 0, vpp_fallbacks: 0,
    },
  };
  return { session_id: "local-test", generation: 1, revision: seconds, runtime };
}

function message(rtpTimestamp = 1_500) {
  return {
    kind: "tungstn-encoded-video-frame", trackId: "screen_share", localPreview: true,
    ended: false, rtpTimestamp,
  };
}

describe("macOS local capture diagnostics", () => {
  it("reports window rates independently of idle callbacks and lifetime maxima", () => {
    const result = summarizeMacosCapture(update(10), update(40));
    expect(result.elapsedSeconds).toBe(30);
    expect(result.rates).toEqual({ callbacks: 62, completeImages: 60, idle: 2, submitted: 60, encoded: 60, delivered: 60 });
    expect(result.captureQueueDepth).toBe(5);
    expect(result.timings[0]).toMatchObject({ samples: 1800, meanMs: 1, lifetimeMaxMs: 4 });
  });

  it("rejects stale windows, generation/rate changes, resets, and unsafe integer counters", () => {
    expect(() => summarizeMacosCapture(update(10), update(10))).toThrow(/did not advance/);
    expect(() => summarizeMacosCapture(update(10), update(9))).toThrow();
    expect(() => summarizeMacosCapture(update(10), { ...update(40), generation: 2 })).toThrow(/identity/);
    const changed = update(40);
    changed.runtime!.macos_metrics!.applied_fps_millihertz = 59_940;
    expect(() => summarizeMacosCapture(update(10), changed)).toThrow(/configuration/);
    expect(() => counterDelta(5, 4)).toThrow(/reset/);
    expect(() => counterDelta(0, Number.MAX_SAFE_INTEGER + 1)).toThrow(/precision/);
    expect(() => counterDelta(0, Number.NaN)).toThrow();
  });

  it("only observes local preview metadata, without reading pixels or remote messages", () => {
    const observer = new LocalPreviewObservation();
    observer.observe({ ...message(), localPreview: false }, 0);
    observer.observe({ ...message(), trackId: "remote-track" }, 0);
    observer.observe({ ...message(), kind: "other" }, 0);
    observer.observe(null, 0);
    observer.observe({ ...message(), rtpTimestamp: -1 }, 0);
    observer.observe({ ...message(0xffff_f000), get data() { throw new Error("must not read bytes"); } }, 10);
    observer.observe(message((0xffff_f000 + 1500) >>> 0), 25);
    observer.observe(message((0xffff_f000 + 3000) >>> 0), 43);
    const result = observer.snapshot();
    expect(result.frames).toBe(3);
    expect(result.timestampDiscontinuities).toBe(0);
    expect(result.recentSourceIntervalMs.mean).toBeCloseTo(1000 / 60);
    expect(result.recentArrivalIntervalMs.max).toBe(18);
  });

  it("bounds interval history and counts timestamp discontinuities without giant wrap gaps", () => {
    const observer = new LocalPreviewObservation();
    for (let index = 0; index < 2_000; index += 1) observer.observe(message(index * 1500), index * 17);
    observer.observe(message(1), 34_001);
    const result = observer.snapshot();
    expect(result.frames).toBe(2_001);
    expect(result.timestampDiscontinuities).toBe(1);
    expect(result.recentArrivalIntervalMs.count).toBe(600);
    expect(result.recentSourceIntervalMs.count).toBe(600);
    expect(result.recentSourceIntervalMs.max).toBeCloseTo(1000 / 60);
  });
});

describe("opt-in local preview profiling lifetime", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "requestAnimationFrame", "cancelAnimationFrame"] });
    useNativeMediaRuntimeStore.setState({ activeSessionId: "local-test", screenShare: update(10) });
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("does not run for Linux, missing captures, invalid durations, or an aborted signal", async () => {
    useNativeMediaRuntimeStore.setState({ screenShare: null });
    await expect(profileMacosLocalPreview()).rejects.toThrow(/macOS/);
    const linux = update(10);
    linux.runtime!.backend = "linux_portal_pipe_wire";
    useNativeMediaRuntimeStore.setState({ screenShare: linux });
    await expect(profileMacosLocalPreview()).rejects.toThrow(/macOS/);
    await expect(profileMacosLocalPreview({ durationMs: 60_001 })).rejects.toThrow(/duration/);
    await expect(profileMacosLocalPreview({ signal: AbortSignal.abort() })).rejects.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("measures only same-window local messages and cleans up without resetting shared diagnostics", async () => {
    const remove = vi.spyOn(window, "removeEventListener");
    const reset = vi.fn();
    vi.stubGlobal("__tungstnNativeVideoProfile", { reset, snapshot: () => null });
    const canvas = document.createElement("canvas");
    canvas.dataset.nativeVideoFrameSource = "screen_share";
    document.body.append(canvas);
    // Happy DOM does not implement this browser API yet; stub only this test-owned canvas.
    Object.defineProperty(canvas, "checkVisibility", { value: () => true, configurable: true });
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    const promise = profileMacosLocalPreview({ durationMs: 1_000 });
    await expect(profileMacosLocalPreview()).rejects.toThrow(/already active/);
    window.dispatchEvent(new MessageEvent("message", { data: message(), source: null }));
    window.dispatchEvent(new MessageEvent("message", { data: message(), origin: "https://player.vimeo.com", source: window }));
    window.dispatchEvent(new MessageEvent("message", { data: { ...message(), localPreview: false }, source: window }));
    window.dispatchEvent(new MessageEvent("message", { data: message(), source: window }));
    useNativeMediaRuntimeStore.setState({ screenShare: update(11) });
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;
    expect(result.local.frames).toBe(1);
    expect(result.native.rates.encoded).toBe(60);
    expect(result.visibility.visibleAtEverySample).toBe(true);
    expect(reset).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels listeners, timers, and the store subscription on abort", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(window, "removeEventListener");
    const promise = profileMacosLocalPreview({ signal: controller.signal });
    const rejected = expect(promise).rejects.toThrow(/abort/i);
    controller.abort();
    await rejected;
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
    // A new run proves the module's single-observer guard was released too.
    const second = profileMacosLocalPreview({ durationMs: 1_000 });
    const failure = expect(second).rejects.toThrow(/macOS/);
    useNativeMediaRuntimeStore.setState({ screenShare: null });
    await failure;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects capture restarts and ended local messages and records a hidden preview honestly", async () => {
    const first = profileMacosLocalPreview();
    const firstFailure = expect(first).rejects.toThrow(/identity/);
    useNativeMediaRuntimeStore.setState({ screenShare: { ...update(11), generation: 2 } });
    await firstFailure;
    const second = profileMacosLocalPreview();
    const secondFailure = expect(second).rejects.toThrow(/ended/);
    window.dispatchEvent(new MessageEvent("message", { data: { ...message(), ended: true }, source: window }));
    await secondFailure;
    useNativeMediaRuntimeStore.setState({ screenShare: update(10) });
    const third = profileMacosLocalPreview({ durationMs: 1_000 });
    useNativeMediaRuntimeStore.setState({ screenShare: update(11) });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await third).visibility.visibleAtEverySample).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects frozen or stale metrics instead of reporting old counters as a fresh profile", async () => {
    const frozen = profileMacosLocalPreview({ durationMs: 1_000 });
    const failure = expect(frozen).rejects.toThrow(/did not advance/);
    await vi.advanceTimersByTimeAsync(1_000);
    await failure;
    const stale = profileMacosLocalPreview({ durationMs: 5_000 });
    const staleFailure = expect(stale).rejects.toThrow(/stale/);
    useNativeMediaRuntimeStore.setState({ screenShare: update(11) });
    await vi.advanceTimersByTimeAsync(5_000);
    await staleFailure;
    expect(vi.getTimerCount()).toBe(0);
  });
});
