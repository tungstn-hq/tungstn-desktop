import { describe, expect, it } from "vitest";
import type { VoiceVideoCodecPlan } from "../codecs/codec-capabilities";
import { voiceVideoPublicationPolicy } from "./video-publication-policy";

const h264Plan: VoiceVideoCodecPlan = {
  codec: "h264",
  powerEfficient: true,
  codecPreferences: [{ mimeType: "video/H264", clockRate: 90_000 }],
};

describe("voice video publication policy", () => {
  it("keeps a matching local hardware codec plan", () => {
    expect(
      voiceVideoPublicationPolicy.resolve({
        requestedCodec: "h264",
        codecPlan: h264Plan,
      }),
    ).toEqual({
      codec: "h264",
      codecPlan: h264Plan,
      reason: "local-capability",
    });
  });

  it("drops a mismatched codec plan", () => {
    expect(
      voiceVideoPublicationPolicy.resolve({
        requestedCodec: "vp8",
        codecPlan: h264Plan,
      }),
    ).toEqual({
      codec: "vp8",
      codecPlan: null,
      reason: "local-capability",
    });
  });

  it("uses the SDK baseline when no local codec is selected", () => {
    expect(
      voiceVideoPublicationPolicy.resolve({
        requestedCodec: null,
        codecPlan: null,
      }),
    ).toEqual({
      codec: "vp8",
      codecPlan: null,
      reason: "sdk-baseline",
    });
  });
});
