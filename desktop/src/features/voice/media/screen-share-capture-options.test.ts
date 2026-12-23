import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceMediaPreferences } from "./publish-options";
import {
  createScreenShareCaptureOptions,
  screenShareCaptureFramerate,
} from "./devices";

function createMediaPreferences(
  overrides: Partial<VoiceMediaPreferences> = {},
): VoiceMediaPreferences {
  return {
    noiseSuppression: true,
    bitrate: 2_500_000,
    framerate: 24,
    codecPreference: "auto",
    codec: null,
    codecPlan: null,
    resolution: "720p",
    videoAdaptation: "auto",
    ...overrides,
  };
}

describe("screen share capture options", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("oversamples 60 fps capture on macOS", () => {
    const preferences = createMediaPreferences({ framerate: 60 });

    expect(screenShareCaptureFramerate(preferences, null, "MacIntel")).toBe(120);
    expect(screenShareCaptureFramerate(preferences, null, "Win32")).toBe(60);
    expect(
      screenShareCaptureFramerate(
        createMediaPreferences({ framerate: 30 }),
        null,
        "MacIntel",
      ),
    ).toBe(30);
  });

  it("resolves source capture from the selected display", () => {
    expect(
      screenShareCaptureFramerate(
        createMediaPreferences({ framerate: "source" }),
        120,
        "MacIntel",
      ),
    ).toBe(120);
    expect(
      screenShareCaptureFramerate(
        createMediaPreferences({ framerate: "source" }),
        60,
        "MacIntel",
      ),
    ).toBe(120);
  });

  it("creates capture options without source audio by default", () => {
    expect(createScreenShareCaptureOptions(createMediaPreferences())).toEqual({
      audio: false,
      contentHint: "detail",
      video: { frameRate: 24 },
      resolution: { width: 1280, height: 720, frameRate: 24 },
    });
  });

  it("leaves source resolution unconstrained", () => {
    expect(
      createScreenShareCaptureOptions(
        createMediaPreferences({ resolution: "source" }),
      ),
    ).toEqual({
      audio: false,
      contentHint: "detail",
      video: { frameRate: 24 },
      resolution: { width: 0, height: 0, frameRate: 24 },
    });
  });

  it("keeps capture oversampling separate from the publish cap", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });

    expect(
      createScreenShareCaptureOptions(
        createMediaPreferences({ framerate: 60, resolution: "1080p" }),
      ),
    ).toEqual({
      audio: false,
      contentHint: "detail",
      video: { frameRate: 120 },
      resolution: { width: 1920, height: 1080, frameRate: 120 },
    });
  });

  it("caps legacy source capture preferences on non-macOS platforms", () => {
    vi.stubGlobal("navigator", { platform: "Win32" });

    expect(
      createScreenShareCaptureOptions(
        createMediaPreferences({ framerate: "source" }),
        { displaySourceFramerate: 144 },
      ),
    ).toMatchObject({
      video: { frameRate: 60 },
      resolution: { frameRate: 60 },
    });
  });

  it("enables system audio constraints for source-audio sharing", () => {
    expect(
      createScreenShareCaptureOptions(createMediaPreferences(), {
        audioMode: "system",
      }),
    ).toEqual({
      audio: {
        autoGainControl: false,
        echoCancellation: false,
        noiseSuppression: false,
        voiceIsolation: false,
      },
      contentHint: "detail",
      video: { frameRate: 24 },
      resolution: { width: 1280, height: 720, frameRate: 24 },
      systemAudio: "include",
    });
  });
});
