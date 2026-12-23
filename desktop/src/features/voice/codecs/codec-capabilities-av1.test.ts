import { describe, expect, it } from "vitest";
import {
  normalizeVoiceCodecPreference,
  resolveVoiceVideoCodecPlan,
  selectAutoCodec,
  type CodecCapability,
} from "./codec-capabilities";

function capability(
  codec: CodecCapability["codec"],
  powerEfficient: boolean,
): CodecCapability {
  const codecPreference = { mimeType: `video/${codec.toUpperCase()}` };
  return {
    codec,
    supported: true,
    sendable: true,
    smooth: true,
    powerEfficient,
    mediaCapabilitiesSupported: true,
    webCodecsSupported: true,
    powerEfficientCodecs: powerEfficient ? [codecPreference] : [],
    softwareCodecs: powerEfficient ? [] : [codecPreference],
    codecPreferences: [codecPreference],
  };
}

describe("AV1 codec selection", () => {
  it("normalizes AV1 while keeping legacy or unknown values on auto", () => {
    expect(normalizeVoiceCodecPreference("auto")).toBe("auto");
    expect(normalizeVoiceCodecPreference("vp9")).toBe("vp9");
    expect(normalizeVoiceCodecPreference("av1")).toBe("av1");
    expect(normalizeVoiceCodecPreference("h264")).toBe("h264");
    expect(normalizeVoiceCodecPreference("h265")).toBe("h265");
    expect(normalizeVoiceCodecPreference("opus")).toBe("auto");
  });

  it("keeps AV1 explicit until recipient compatibility is known", () => {
    const capabilities = [capability("av1", true), capability("h264", true)];

    expect(selectAutoCodec(capabilities)).toBe("h264");
    expect(resolveVoiceVideoCodecPlan(capabilities, "av1")).toMatchObject({
      codec: "av1",
      powerEfficient: true,
    });
  });

  it("does not select a software AV1 encoder", () => {
    const plan = resolveVoiceVideoCodecPlan(
      [capability("av1", false), capability("h264", true)],
      "av1",
    );

    expect(plan).toMatchObject({ codec: "h264", powerEfficient: true });
  });
});
