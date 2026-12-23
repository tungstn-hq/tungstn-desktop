import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectPreferredVoiceVideoCodec,
  resolveVoiceVideoCodecPlan,
  selectAutoCodec,
  type CodecCapability,
  type CodecPreferenceCodec,
} from "./codec-capabilities";

function codecPreference(
  codec: CodecCapability["codec"],
  sdpFmtpLine?: string,
): CodecPreferenceCodec {
  return {
    mimeType: `video/${codec.toUpperCase()}`,
    clockRate: 90000,
    ...(sdpFmtpLine ? { sdpFmtpLine } : {}),
  };
}

function capability(
  codec: CodecCapability["codec"],
  overrides: Partial<CodecCapability> = {},
): CodecCapability {
  const result: CodecCapability = {
    codec,
    supported: false,
    sendable: false,
    smooth: false,
    powerEfficient: false,
    mediaCapabilitiesSupported: false,
    webCodecsSupported: false,
    powerEfficientCodecs: [],
    softwareCodecs: [],
    codecPreferences: [],
    ...overrides,
  };
  if (result.supported && result.codecPreferences.length === 0) {
    result.codecPreferences = [codecPreference(codec)];
  }
  if (result.powerEfficient && result.powerEfficientCodecs.length === 0) {
    result.powerEfficientCodecs = result.codecPreferences;
  }
  if (!result.powerEfficient && result.softwareCodecs.length === 0) {
    result.softwareCodecs = result.codecPreferences;
  }
  return result;
}

describe("codec-capabilities", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("prefers power-efficient H265 before software fallbacks", () => {
    const result = selectAutoCodec([
      capability("h264", { supported: true, smooth: true, powerEfficient: true }),
      capability("h265", { supported: true, smooth: true, powerEfficient: true }),
      capability("vp8", { supported: true, smooth: true, powerEfficient: true }),
      capability("vp9", { supported: true, smooth: true, powerEfficient: true }),
    ]);

    expect(result).toBe("h265");
  });

  it("honors a usable manual software preference before other hardware", () => {
    const plan = resolveVoiceVideoCodecPlan(
      [
        capability("h264", { supported: true, smooth: true }),
        capability("h265", { supported: true, smooth: true, powerEfficient: true }),
      ],
      "h264",
    );

    expect(plan).toMatchObject({
      codec: "h264",
      powerEfficient: false,
    });
  });

  it("uses a manual software preference when no hardware plan exists", () => {
    const plan = resolveVoiceVideoCodecPlan(
      [
        capability("h264", { supported: true, smooth: true }),
        capability("vp8", { supported: true, smooth: true }),
      ],
      "h264",
    );

    expect(plan).toMatchObject({
      codec: "h264",
      powerEfficient: false,
    });
  });

  it("filters hardware plans to usable RTP variants", () => {
    const usableH265 = codecPreference(
      "h265",
      "level-id=186;profile-id=1;tier-flag=0;tx-mode=SRST",
    );
    const collidingH265 = codecPreference(
      "h265",
      "level-id=186;profile-id=2;tier-flag=0;tx-mode=SRST",
    );

    const plan = resolveVoiceVideoCodecPlan(
      [
        capability("h265", {
          supported: true,
          smooth: true,
          powerEfficient: true,
          codecPreferences: [collidingH265, usableH265],
          powerEfficientCodecs: [collidingH265, usableH265],
        }),
      ],
      "h265",
      {
        isCodecPreferenceUsable: (preference) => preference === usableH265,
      },
    );

    expect(plan).toMatchObject({
      codec: "h265",
      powerEfficient: true,
      codecPreferences: [usableH265],
    });
  });

  it("skips unusable requested hardware before software fallback", () => {
    const h265 = codecPreference(
      "h265",
      "level-id=186;profile-id=1;tier-flag=0;tx-mode=SRST",
    );
    const h264 = codecPreference(
      "h264",
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
    );

    const plan = resolveVoiceVideoCodecPlan(
      [
        capability("h265", {
          supported: true,
          smooth: true,
          powerEfficient: true,
          codecPreferences: [h265],
          powerEfficientCodecs: [h265],
        }),
        capability("h264", {
          supported: true,
          smooth: true,
          powerEfficient: true,
          codecPreferences: [h264],
          powerEfficientCodecs: [h264],
        }),
        capability("vp8", { supported: true, smooth: true }),
      ],
      "h265",
      {
        isCodecPreferenceUsable: (preference) => preference !== h265,
      },
    );

    expect(plan).toMatchObject({
      codec: "h264",
      powerEfficient: true,
      codecPreferences: [h264],
    });
  });

  it("uses software only after all hardware variants are unusable", () => {
    const h265 = codecPreference(
      "h265",
      "level-id=186;profile-id=1;tier-flag=0;tx-mode=SRST",
    );
    const h264Software = codecPreference(
      "h264",
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    );

    const plan = resolveVoiceVideoCodecPlan(
      [
        capability("h265", {
          supported: true,
          smooth: true,
          powerEfficient: true,
          codecPreferences: [h265],
          powerEfficientCodecs: [h265],
        }),
        capability("h264", {
          supported: true,
          smooth: true,
          codecPreferences: [h264Software],
          softwareCodecs: [h264Software],
        }),
      ],
      "h265",
      {
        isCodecPreferenceUsable: (preference) => preference !== h265,
      },
    );

    expect(plan).toMatchObject({
      codec: "h264",
      powerEfficient: false,
      codecPreferences: [h264Software],
    });
  });

  it("does not auto-select software-only H264", () => {
    const result = selectAutoCodec([
      capability("vp8", { supported: true, smooth: true }),
      capability("vp9", { supported: true, smooth: true }),
      capability("h264", { supported: true, smooth: true }),
      capability("h265", { supported: true, smooth: true }),
    ]);

    expect(result).toBe("vp9");
  });

  it("prefers open software fallback over software H265", () => {
    const result = selectAutoCodec([
      capability("h265", { supported: true, smooth: true }),
      capability("vp8", { supported: true, smooth: true }),
    ]);

    expect(result).toBe("vp8");
  });

  it("falls back to smooth codecs before merely supported ones", () => {
    const result = selectAutoCodec([
      capability("vp8", { supported: true, smooth: false }),
      capability("vp9", { supported: true, smooth: true }),
      capability("h264", { supported: true, smooth: false }),
      capability("h265", { supported: true, smooth: false }),
    ]);

    expect(result).toBe("vp9");
  });

  it("returns null when no codec support is detected", () => {
    expect(
      selectAutoCodec([
        capability("av1"),
        capability("h264"),
        capability("h265"),
        capability("vp8"),
        capability("vp9"),
      ]),
    ).toBeNull();
  });

  it("treats WebRTC sendability as support even when capability probes fail", async () => {
    vi.stubGlobal("RTCRtpSender", {
      getCapabilities: () => ({
        codecs: [{ mimeType: "video/H264" }],
        headerExtensions: [],
      }),
    });
    vi.stubGlobal("navigator", {
      mediaCapabilities: {
        encodingInfo: vi.fn().mockResolvedValue({
          supported: false,
          smooth: false,
          powerEfficient: false,
        }),
      },
    });
    vi.stubGlobal("VideoEncoder", {
      isConfigSupported: vi.fn().mockResolvedValue({ supported: false }),
    });

    const result = await detectPreferredVoiceVideoCodec();
    const h264 = result.capabilities.find((capability) => capability.codec === "h264");

    expect(h264).toMatchObject({
      supported: true,
      sendable: true,
      mediaCapabilitiesSupported: false,
      webCodecsSupported: false,
    });
    expect(result.activeCodec).toBe("h264");
  });

  it("queries MediaCapabilities with WebRTC RTP MIME types", async () => {
    const encodingInfo = vi.fn().mockResolvedValue({
      supported: true,
      smooth: true,
      powerEfficient: false,
    });
    vi.stubGlobal("RTCRtpSender", {
      getCapabilities: () => ({
        codecs: [
          { mimeType: "video/AV1" },
          { mimeType: "video/H264" },
          { mimeType: "video/H265" },
          { mimeType: "video/VP8" },
          { mimeType: "video/VP9" },
        ],
        headerExtensions: [],
      }),
    });
    vi.stubGlobal("navigator", {
      mediaCapabilities: { encodingInfo },
    });

    await detectPreferredVoiceVideoCodec();

    expect(encodingInfo.mock.calls.map(([config]) => config.video.contentType)).toEqual([
      "video/AV1",
      "video/H264",
      "video/H265",
      "video/VP8",
      "video/VP9",
    ]);
  });

  it("keeps only power-efficient RTP variants in hardware codec preferences", async () => {
    const encodingInfo = vi.fn(async (config) => ({
      supported: true,
      smooth: true,
      powerEfficient: config.video.contentType.includes("42001f"),
    }));
    vi.stubGlobal("RTCRtpSender", {
      getCapabilities: () => ({
        codecs: [
          {
            mimeType: "video/H264",
            clockRate: 90000,
            sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
          },
          {
            mimeType: "video/H264",
            clockRate: 90000,
            sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
          },
        ],
        headerExtensions: [],
      }),
    });
    vi.stubGlobal("navigator", {
      mediaCapabilities: { encodingInfo },
    });

    const result = await detectPreferredVoiceVideoCodec();
    const h264 = result.capabilities.find((capability) => capability.codec === "h264");

    expect(h264).toMatchObject({
      supported: true,
      powerEfficient: true,
      powerEfficientCodecs: [
        {
          mimeType: "video/H264",
          clockRate: 90000,
          sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
        },
      ],
    });
    expect(resolveVoiceVideoCodecPlan(result.capabilities, "h264")).toMatchObject({
      codec: "h264",
      powerEfficient: true,
      codecPreferences: [
        {
          mimeType: "video/H264",
          clockRate: 90000,
          sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
        },
      ],
    });
  });

  it("does not treat WebCodecs hardware support as WebRTC hardware support", async () => {
    vi.stubGlobal("RTCRtpSender", {
      getCapabilities: () => ({
        codecs: [{ mimeType: "video/H264" }],
        headerExtensions: [],
      }),
    });
    vi.stubGlobal("VideoEncoder", {
      isConfigSupported: vi.fn().mockResolvedValue({ supported: true }),
    });

    const result = await detectPreferredVoiceVideoCodec();
    const h264 = result.capabilities.find((capability) => capability.codec === "h264");

    expect(h264).toMatchObject({
      supported: true,
      sendable: true,
      webCodecsSupported: true,
      powerEfficient: false,
    });
  });
});
