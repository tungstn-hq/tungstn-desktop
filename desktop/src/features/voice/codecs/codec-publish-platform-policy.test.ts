import { describe, expect, it } from "vitest";
import type {
  CodecCapability,
  CodecDetectionResult,
  VoiceVideoCodec,
} from "./codec-capabilities";
import {
  constrainCodecDetectionForPublishPlatform,
  isVoiceVideoCodecPublishableOnPlatform,
  normalizeVoiceCodecPublishPreferenceForPlatform,
} from "./codec-publish-platform-policy";

function capability(codec: VoiceVideoCodec): CodecCapability {
  const codecPreference = { mimeType: `video/${codec.toUpperCase()}` };
  return {
    codec,
    supported: true,
    sendable: true,
    smooth: true,
    powerEfficient: true,
    mediaCapabilitiesSupported: true,
    webCodecsSupported: true,
    powerEfficientCodecs: [codecPreference],
    softwareCodecs: [],
    codecPreferences: [codecPreference],
  };
}

function detection(): CodecDetectionResult {
  return {
    activeCodec: "h265",
    capabilities: [capability("h265"), capability("h264")],
  };
}

describe("voice codec publish platform policy", () => {
  it("excludes H265 and normalizes a persisted H265 preference on Linux", () => {
    expect(isVoiceVideoCodecPublishableOnPlatform("h265", "Linux x86_64")).toBe(
      false,
    );
    expect(
      normalizeVoiceCodecPublishPreferenceForPlatform("h265", "Linux x86_64"),
    ).toBe("auto");
    expect(
      constrainCodecDetectionForPublishPlatform(detection(), "Linux x86_64"),
    ).toMatchObject({
      activeCodec: "h264",
      capabilities: [{ codec: "h264" }],
    });
  });

  it("retains H265 on platforms where Chromium can expose it", () => {
    expect(isVoiceVideoCodecPublishableOnPlatform("h265", "MacIntel")).toBe(true);
    expect(normalizeVoiceCodecPublishPreferenceForPlatform("h265", "Win32")).toBe(
      "h265",
    );
    expect(
      constrainCodecDetectionForPublishPlatform(detection(), "MacIntel"),
    ).toMatchObject({
      activeCodec: "h265",
      capabilities: [{ codec: "h265" }, { codec: "h264" }],
    });
  });
});
