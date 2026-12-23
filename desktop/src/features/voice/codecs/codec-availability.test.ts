import { describe, expect, it } from "vitest";
import {
  constrainCodecDetectionForPublication,
  type CodecCapability,
  type CodecDetectionResult,
  type VoiceVideoCodec,
} from "./codec-capabilities";

function capability(codec: VoiceVideoCodec): CodecCapability {
  const preference = { mimeType: `video/${codec.toUpperCase()}` };
  return {
    codec,
    supported: true,
    sendable: true,
    smooth: true,
    powerEfficient: true,
    mediaCapabilitiesSupported: true,
    webCodecsSupported: true,
    powerEfficientCodecs: [preference],
    softwareCodecs: [preference],
    codecPreferences: [preference],
  };
}

const detection: CodecDetectionResult = {
  activeCodec: "h264",
  capabilities: [capability("h264"), capability("vp8")],
};

describe("voice codec publication availability", () => {
  it("intersects local WebRTC support with LiveKit publish codecs", () => {
    expect(
      constrainCodecDetectionForPublication(
        detection,
        new Set<VoiceVideoCodec>(["vp8"]),
      ),
    ).toMatchObject({
      activeCodec: "vp8",
      capabilities: [
        { codec: "h264", supported: false, sendable: false },
        { codec: "vp8", supported: true, sendable: true },
      ],
    });
  });

  it("keeps the hardware-ranked auto codec when LiveKit permits it", () => {
    expect(
      constrainCodecDetectionForPublication(
        detection,
        new Set<VoiceVideoCodec>(["h264", "vp8"]),
      ),
    ).toMatchObject({
      activeCodec: "h264",
      capabilities: [
        { codec: "h264", supported: true, sendable: true },
        { codec: "vp8", supported: true, sendable: true },
      ],
    });
  });
});
