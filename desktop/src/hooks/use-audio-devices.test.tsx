// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  normalizeAudioDevicePreference,
} from "@/shared/audio-device-service";
import { useAudioDeviceInventory } from "./use-audio-devices";

const voipMocks = vi.hoisted(() => ({
  getNativeVoiceAudioDevices: vi.fn(),
}));

vi.mock("@/core/bridge/voip", () => ({
  getNativeVoiceAudioDevices: voipMocks.getNativeVoiceAudioDevices,
}));

describe("useAudioDeviceInventory", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("deduplicates default and repeated native audio device entries", async () => {
    voipMocks.getNativeVoiceAudioDevices.mockResolvedValue([
      { id: "index:0", name: "default: Steinberg UR44C Pro", kind: "input" },
      { id: "default", name: "Default Microphone", kind: "input" },
      { id: "linux-webrtc-input-1", name: "Steinberg UR44C Pro", kind: "input" },
      { id: "linux-webrtc-input-1", name: "Steinberg UR44C Pro", kind: "input" },
      { id: "index:0", name: "default: Steinberg UR44C Pro", kind: "output" },
      { id: "DEFAULT", name: "Default Output", kind: "output" },
      { id: "linux-webrtc-output-1", name: "Steinberg UR44C Pro", kind: "output" },
    ]);

    let latest: ReturnType<typeof useAudioDeviceInventory> | null = null;
    function Harness() {
      latest = useAudioDeviceInventory();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest).not.toBeNull();
    expect(latest!.inputs.map((device) => device.deviceId)).toEqual([
      SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
      "linux-webrtc-input-1",
    ]);
    expect(latest!.outputs.map((device) => device.deviceId)).toEqual([
      SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
      "linux-webrtc-output-1",
    ]);
  });

  it("normalizes legacy index:0 and blank preferences to the system default", () => {
    expect(normalizeAudioDevicePreference("index:0")).toBe(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    expect(normalizeAudioDevicePreference("DEFAULT")).toBe(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    expect(normalizeAudioDevicePreference("   ")).toBe(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    expect(normalizeAudioDevicePreference("linux-webrtc-input-abc")).toBe("linux-webrtc-input-abc");
  });
});
