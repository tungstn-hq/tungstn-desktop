import { describe, expect, it } from "vitest";
import {
  buildDeviceSelectOptions,
  buildCodecSelectOptions,
  type NativeScreenShareCapabilityState,
  formatBitrate,
  hasConfiguredPushToTalkBinding,
  normalizeResolution,
} from "./voice-settings-model";

describe("voice-settings-model", () => {
  it("detects configured push-to-talk bindings", () => {
    expect(hasConfiguredPushToTalkBinding("")).toBe(false);
    expect(hasConfiguredPushToTalkBinding(JSON.stringify([{
      commandId: "voice.pushToTalk",
      enabled: true,
      preferredTrigger: "Space",
    }]))).toBe(true);
  });

  it("adds a placeholder for an unavailable selected device", () => {
    const options = buildDeviceSelectOptions([], "missing-device", "Missing device");
    expect(options).toEqual([{ value: "missing-device", label: "Missing device" }]);
  });

  it("normalizes legacy resolution and formats bitrate labels", () => {
    expect(normalizeResolution("hd")).toBe("720p");
    expect(normalizeResolution("source")).toBe("source");
    expect(formatBitrate(2_500_000)).toBe("2.5 Mbit/s");
  });

  it("keeps H265 out of the Linux codec selector only", () => {
    const detection = { status: "loading" } as const;

    expect(
      buildCodecSelectOptions(detection, "Linux x86_64").map(
        (option) => option.value,
      ),
    ).not.toContain("h265");
    expect(
      buildCodecSelectOptions(detection, "Linux x86_64").map(
        (option) => option.value,
      ),
    ).toContain("av1");
    expect(
      buildCodecSelectOptions(detection, "MacIntel").map(
        (option) => option.value,
      ),
    ).toContain("h265");
  });

  it("uses native publishable codecs, including software encoders", () => {
    const detection: NativeScreenShareCapabilityState = {
      status: "ready",
      capabilities: {
        backend: "linux_portal_pipe_wire",
        capture_available: true,
        source_types: ["monitor", "window"],
        detected_hardware_codecs: ["h264", "av1", "vp9"],
        publishable_hardware_codecs: ["h264", "av1"],
        publishable_software_codecs: ["vp8"],
        e2ee_supported: true,
        hardware_zero_copy_eligible: true,
        portal_interface_version: 5,
        unavailable_reason: null,
      },
    };

    const options = buildCodecSelectOptions(detection, "Linux x86_64");
    expect(options.filter((option) => !option.disabled).map((option) => option.value))
      .toEqual(["auto", "av1", "h264", "vp8"]);
    expect(options.find((option) => option.value === "vp9")?.disabled).toBe(true);
    expect(buildCodecSelectOptions({
      ...detection,
      capabilities: { ...detection.capabilities, capture_available: false },
    }).filter((option) => !option.disabled).map((option) => option.value))
      .toEqual(["auto"]);
  });

  it.each<NativeScreenShareCapabilityState>([
    { status: "loading" },
    { status: "error", message: "Backend unavailable" },
  ])("keeps Auto available while native capabilities are $status", (state) => {
    expect(buildCodecSelectOptions(state).filter((option) => !option.disabled)
      .map((option) => option.value)).toEqual(["auto"]);
  });
});
