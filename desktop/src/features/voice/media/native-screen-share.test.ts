import { describe, expect, it } from "vitest";
import type { VoiceMediaPreferences } from "./publish-options";
import type { VoipScreenShareCapabilities } from "@/core/types";
import { canUseNativeScreenShareForSession, createNativeScreenShareConfig, nativeScreenSharePickerMode } from "./native-screen-share";

function preferences(
  codecPreference: VoiceMediaPreferences["codecPreference"],
  codec: VoiceMediaPreferences["codec"] = null,
): VoiceMediaPreferences {
  return {
    noiseSuppression: true,
    bitrate: 12_000_000,
    framerate: 60,
    codecPreference,
    codec,
    codecPlan: null,
    resolution: "1440p",
    videoAdaptation: "auto",
  };
}

describe("native screen-share configuration", () => {
  it("forwards an AV1 preference to the Rust publisher", () => {
    expect(createNativeScreenShareConfig(preferences("av1"))).toMatchObject({
      codec: "av1",
    });
  });

  it("preserves explicit codecs so native preflight can report unsupported choices", () => {
    expect(createNativeScreenShareConfig(preferences("vp9", "vp9"))).toMatchObject({
      codec: "vp9",
    });
  });

  it("keeps automatic selection on the H.264 compatibility baseline", () => {
    expect(createNativeScreenShareConfig(preferences("auto", "h264"))).toMatchObject({
      codec: null,
    });
  });

  it("carries native source authority without parsing Electron source identifiers", () => {
    expect(createNativeScreenShareConfig(preferences("h264"), undefined, "opaque-reference")).toMatchObject({
      source: { kind: "selected", reference: "opaque-reference" }, audio_source_id: null,
    });
    expect(createNativeScreenShareConfig(preferences("h264")).source).toBeNull();
  });

  it("routes native room ownership independently of the renderer platform", () => {
    expect(canUseNativeScreenShareForSession(true)).toBe(true);
    expect(canUseNativeScreenShareForSession(false)).toBe(false);
  });

  it("keeps macOS and Linux system pickers, Windows selection, and unavailable backends distinct", () => {
    const capabilities: VoipScreenShareCapabilities = {
      backend: "mac_screen_capture_kit", capture_available: true,
      source_types: ["monitor", "window"], publishable_hardware_codecs: ["h264"],
      publishable_software_codecs: [], detected_hardware_codecs: ["h264"],
      e2ee_supported: true, hardware_zero_copy_eligible: false, portal_interface_version: null, unavailable_reason: null,
    };
    expect(nativeScreenSharePickerMode(capabilities)).toBe("system");
    expect(nativeScreenSharePickerMode({ ...capabilities, backend: "windows_graphics_capture" })).toBe("selected");
    expect(nativeScreenSharePickerMode({ ...capabilities, backend: "windows_graphics_capture", publishable_hardware_codecs: [] })).toBe("unavailable");
    expect(nativeScreenSharePickerMode({ ...capabilities, backend: "linux_portal_pipe_wire" })).toBe("system");
    expect(nativeScreenSharePickerMode({ ...capabilities, capture_available: false })).toBe("unavailable");
    expect(nativeScreenSharePickerMode({ ...capabilities, publishable_hardware_codecs: [] })).toBe("unavailable");
    expect(nativeScreenSharePickerMode({ ...capabilities, backend: "unsupported" })).toBe("unavailable");
  });
});
