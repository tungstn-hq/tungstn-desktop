import { describe, expect, it } from "vitest";
import { Track } from "livekit-client";
import { nativeLocalPreviewFrameRate } from "./local-preview-rate";

const track = { local: true, source: Track.Source.ScreenShare, frameSourceId: "screen_share" } as const;
describe.each(["mac_screen_capture_kit", "windows_graphics_capture"] as const)("%s local-preview output rate", (backend) => {
  const runtime = { backend, effective_fps_millihertz: 60_000 };
  it("uses the effective contract, not measured FPS or transport feedback", () => {
    const idleRuntime = { ...runtime, actual_fps_millihertz: 1_000, requested_fps_millihertz: 12_000 };
    expect(nativeLocalPreviewFrameRate(track, idleRuntime)).toBe(60_000);
    expect(nativeLocalPreviewFrameRate(track, { ...runtime, effective_fps_millihertz: 59_940 })).toBe(59_940);
  });

  it("does not change remote, camera, Linux, or unknown preview policy", () => {
    expect(nativeLocalPreviewFrameRate({ ...track, local: false }, runtime)).toBeNull();
    expect(nativeLocalPreviewFrameRate({ ...track, source: Track.Source.Camera }, runtime)).toBeNull();
    expect(nativeLocalPreviewFrameRate({ ...track, frameSourceId: "another-track" }, runtime)).toBeNull();
    expect(nativeLocalPreviewFrameRate(track, { ...runtime, backend: "linux_portal_pipe_wire" })).toBeNull();
    expect(nativeLocalPreviewFrameRate(track, null)).toBeNull();
  });

  it("rejects invalid rates without guessing from other counters", () => {
    for (const rate of [0, 999, 60_000.5, 240_001, NaN, Infinity]) {
      expect(nativeLocalPreviewFrameRate(track, { ...runtime, effective_fps_millihertz: rate })).toBeNull();
    }
    for (const rate of [1_000, 30_000, 59_940, 240_000]) {
      expect(nativeLocalPreviewFrameRate(track, { ...runtime, effective_fps_millihertz: rate })).toBe(rate);
    }
  });
});
