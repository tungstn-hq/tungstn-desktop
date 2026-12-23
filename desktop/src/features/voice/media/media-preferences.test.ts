import { describe, expect, it, vi } from "vitest";
import {
  accountScopedPreferenceKey,
  preferenceKeys,
} from "@/core/preferences/preference-keys";
import type {
  CodecCapability,
  VoiceVideoCodec,
} from "../codecs/codec-capabilities";
import {
  filterCodecCapabilitiesForLiveKitPublish,
} from "../codecs/codec-capabilities";
import {
  readVoiceMediaPreferences,
  voiceMediaPreferenceKeys,
} from "./media-preferences";

function preferenceGetter(values: Map<string, unknown>) {
  return async (key: string): Promise<unknown> =>
    values.has(key) ? values.get(key) : null;
}

function capability(
  codec: VoiceVideoCodec,
  overrides: Partial<CodecCapability> = {},
): CodecCapability {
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
    softwareCodecs: [codecPreference],
    codecPreferences: [codecPreference],
    ...overrides,
  };
}

describe("voice media preferences", () => {
  it("returns defaults when preferences and codec detection are unavailable", async () => {
    await expect(
      readVoiceMediaPreferences("client-1", {
        getPreference: preferenceGetter(new Map()),
        detectCodecCapabilities: async () => null,
      }),
    ).resolves.toMatchObject({
      noiseSuppression: true,
      bitrate: 2_500_000,
      framerate: 30,
      codecPreference: "auto",
      codec: null,
      codecPlan: null,
      resolution: "720p",
      videoAdaptation: "auto",
    });
  });

  it("reads account-scoped preferences, falls back to legacy keys, and clamps ranges", async () => {
    const values = new Map<string, unknown>([
      [
        accountScopedPreferenceKey("client-1", preferenceKeys.voipNoiseGate),
        false,
      ],
      [
        accountScopedPreferenceKey("client-1", preferenceKeys.voipBitrate),
        100_000_000,
      ],
      [
        accountScopedPreferenceKey("client-1", preferenceKeys.voipFramerate),
        0,
      ],
      [
        accountScopedPreferenceKey("client-1", preferenceKeys.voipCodec),
        "h265",
      ],
      [preferenceKeys.voipResolution, "1440p"],
      [
        accountScopedPreferenceKey(
          "client-1",
          preferenceKeys.voipVideoAdaptation,
        ),
        "maintain-framerate-and-resolution",
      ],
    ]);

    const preferences = await readVoiceMediaPreferences("client-1", {
      getPreference: preferenceGetter(values),
      platform: "Linux",
      enabledPublishCodecs: new Set(["vp9"]),
      detectCodecCapabilities: async () => ({
        activeCodec: null,
        capabilities: [capability("h265"), capability("vp9")],
      }),
    });

    expect(preferences).toMatchObject({
      noiseSuppression: false,
      bitrate: 50_000_000,
      framerate: 1,
      codecPreference: "auto",
      codec: "vp9",
      resolution: "1440p",
      videoAdaptation: "maintain-framerate-and-resolution",
    });
    expect(preferences.codecPlan).toMatchObject({
      codec: "vp9",
      powerEfficient: true,
    });
  });

  it.each([false, true])("ignores retired adaptive-layers value %s without deleting stored values", async (legacyValue) => {
    const legacyKey = "voip.simulcast";
    const values = new Map<string, unknown>([
      [legacyKey, legacyValue],
      [accountScopedPreferenceKey("client-1", legacyKey), legacyValue],
    ]);
    const getPreference = vi.fn(preferenceGetter(values));
    const preferences = await readVoiceMediaPreferences("client-1", {
      getPreference,
      detectCodecCapabilities: async () => null,
    });

    expect(voiceMediaPreferenceKeys.has(legacyKey)).toBe(false);
    expect(preferences).not.toHaveProperty("simulcast");
    expect(getPreference).not.toHaveBeenCalledWith(legacyKey);
    expect(getPreference).not.toHaveBeenCalledWith(
      accountScopedPreferenceKey("client-1", legacyKey),
    );
    expect(values.get(legacyKey)).toBe(legacyValue);
    expect(values.get(accountScopedPreferenceKey("client-1", legacyKey))).toBe(legacyValue);
  });

  it("filters codec capabilities against LiveKit enabled publish codecs", () => {
    expect(
      filterCodecCapabilitiesForLiveKitPublish(
        [capability("h265"), capability("vp9")],
        new Set(["vp9"]),
      ),
    ).toMatchObject([
      {
        codec: "h265",
        supported: false,
        sendable: false,
        smooth: false,
        powerEfficient: false,
      },
      {
        codec: "vp9",
        supported: true,
        sendable: true,
        smooth: true,
        powerEfficient: true,
      },
    ]);
  });

  it("preserves the source framerate preference", async () => {
    const values = new Map<string, unknown>([
      [
        accountScopedPreferenceKey("client-1", preferenceKeys.voipFramerate),
        "source",
      ],
    ]);

    await expect(
      readVoiceMediaPreferences("client-1", {
        getPreference: preferenceGetter(values),
        detectCodecCapabilities: async () => null,
      }),
    ).resolves.toMatchObject({ framerate: "source" });
  });

  it("treats a persisted H265 preference as auto on Linux", async () => {
    const values = new Map<string, unknown>([
      [
        accountScopedPreferenceKey("client-1", preferenceKeys.voipCodec),
        "h265",
      ],
    ]);

    const preferences = await readVoiceMediaPreferences("client-1", {
      platform: "Linux x86_64",
      getPreference: preferenceGetter(values),
      detectCodecCapabilities: async () => ({
        activeCodec: "h265",
        capabilities: [capability("h265"), capability("h264")],
      }),
    });

    expect(preferences).toMatchObject({
      codecPreference: "auto",
      codec: "h264",
      codecPlan: {
        codec: "h264",
        powerEfficient: true,
      },
    });
  });

  it("applies an H265 preference on other supported platforms", async () => {
    const values = new Map<string, unknown>([
      [
        accountScopedPreferenceKey("client-1", preferenceKeys.voipCodec),
        "h265",
      ],
    ]);

    const preferences = await readVoiceMediaPreferences("client-1", {
      platform: "MacIntel",
      getPreference: preferenceGetter(values),
      detectCodecCapabilities: async () => ({
        activeCodec: "h265",
        capabilities: [capability("h265"), capability("h264")],
      }),
    });

    expect(preferences).toMatchObject({
      codecPreference: "h265",
      codec: "h265",
      codecPlan: {
        codec: "h265",
        powerEfficient: true,
      },
    });
  });

  it("preserves a native AV1 preference when browser publication falls back", async () => {
    const values = new Map<string, unknown>([
      [
        accountScopedPreferenceKey("client-1", preferenceKeys.voipCodec),
        "av1",
      ],
    ]);

    const preferences = await readVoiceMediaPreferences("client-1", {
      platform: "Linux x86_64",
      getPreference: preferenceGetter(values),
      detectCodecCapabilities: async () => ({
        activeCodec: "h264",
        capabilities: [capability("h264")],
      }),
    });

    expect(preferences).toMatchObject({
      codecPreference: "av1",
      codec: "h264",
      codecPlan: { codec: "h264" },
    });
  });
});
