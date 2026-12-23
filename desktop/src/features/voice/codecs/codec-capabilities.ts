export type VoiceVideoCodec = "av1" | "h264" | "h265" | "vp8" | "vp9";
export type VoiceCodecPreference = "auto" | VoiceVideoCodec;

export interface CodecPreferenceCodec {
  mimeType: string;
  clockRate?: number;
  channels?: number;
  sdpFmtpLine?: string;
}

export interface CodecCapability {
  codec: VoiceVideoCodec;
  supported: boolean;
  sendable: boolean;
  smooth: boolean;
  powerEfficient: boolean;
  mediaCapabilitiesSupported: boolean;
  webCodecsSupported: boolean;
  powerEfficientCodecs: CodecPreferenceCodec[];
  softwareCodecs: CodecPreferenceCodec[];
  codecPreferences: CodecPreferenceCodec[];
}

export interface CodecDetectionResult {
  activeCodec: VoiceVideoCodec | null;
  capabilities: CodecCapability[];
}

export interface VoiceVideoCodecPlan {
  codec: VoiceVideoCodec;
  powerEfficient: boolean;
  codecPreferences: CodecPreferenceCodec[];
}

export interface VoiceVideoCodecPlanOptions {
  isCodecPreferenceUsable?: (
    preference: CodecPreferenceCodec,
    capability: CodecCapability,
  ) => boolean;
}

const CODEC_CONFIGS: ReadonlyArray<{
  codec: VoiceVideoCodec;
  webrtcMimeType: string;
  webCodec: string;
  /** MIME type as reported by RTCRtpSender.getCapabilities("video"). */
  rtcMimeTypes: readonly string[];
}> = [
  {
    codec: "av1",
    webrtcMimeType: "video/AV1",
    webCodec: "av01.0.08M.08",
    rtcMimeTypes: ["video/av1"],
  },
  {
    codec: "h264",
    webrtcMimeType: "video/H264",
    webCodec: "avc1.42E01F",
    rtcMimeTypes: ["video/h264"],
  },
  {
    codec: "h265",
    webrtcMimeType: "video/H265",
    webCodec: "hvc1.1.6.L123.B0",
    rtcMimeTypes: ["video/h265", "video/hevc"],
  },
  {
    codec: "vp8",
    webrtcMimeType: "video/VP8",
    webCodec: "vp8",
    rtcMimeTypes: ["video/vp8"],
  },
  {
    codec: "vp9",
    webrtcMimeType: "video/VP9",
    webCodec: "vp09.00.10.08",
    rtcMimeTypes: ["video/vp9"],
  },
] as const;

const HARDWARE_CODEC_ORDER: VoiceVideoCodec[] = [
  "h265",
  "h264",
  "vp9",
  "vp8",
];
const SOFTWARE_CODEC_ORDER: VoiceVideoCodec[] = [
  "vp9",
  "vp8",
  "h264",
  "h265",
];

export function normalizeVoiceCodecPreference(value: string): VoiceCodecPreference {
  if (
    value === "av1" ||
    value === "h264" ||
    value === "h265" ||
    value === "vp8" ||
    value === "vp9"
  ) {
    return value;
  }
  return "auto";
}

export function filterCodecCapabilitiesForLiveKitPublish(
  capabilities: CodecCapability[],
  enabledPublishCodecs: Set<VoiceVideoCodec> | null | undefined,
): CodecCapability[] {
  if (!enabledPublishCodecs) return capabilities;
  return capabilities.map((capability) => {
    const enabled = enabledPublishCodecs.has(capability.codec);
    return {
      ...capability,
      supported: capability.supported && enabled,
      sendable: capability.sendable && enabled,
      smooth: capability.smooth && enabled,
      powerEfficient: capability.powerEfficient && enabled,
    };
  });
}

export function constrainCodecDetectionForPublication(
  detection: CodecDetectionResult,
  enabledPublishCodecs: Set<VoiceVideoCodec> | null | undefined,
): CodecDetectionResult {
  const capabilities = filterCodecCapabilitiesForLiveKitPublish(
    detection.capabilities,
    enabledPublishCodecs,
  );
  return {
    activeCodec: selectAutoCodec(capabilities),
    capabilities,
  };
}

export function resolveVoiceVideoCodecPlan(
  capabilities: CodecCapability[],
  requestedCodec: VoiceCodecPreference = "auto",
  options: VoiceVideoCodecPlanOptions = {},
): VoiceVideoCodecPlan | null {
  const byCodec = new Map(capabilities.map((capability) => [capability.codec, capability]));
  const pickPlan = (
    order: VoiceVideoCodec[],
    resolvePlan: (capability: CodecCapability) => VoiceVideoCodecPlan | null,
  ) => {
    for (const codec of order) {
      const capability = byCodec.get(codec);
      const plan = capability ? resolvePlan(capability) : null;
      if (plan) return plan;
    }
    return null;
  };
  const isCodecPreferenceUsable =
    options.isCodecPreferenceUsable ?? (() => true);
  const usableCodecPreferences = (
    capability: CodecCapability,
    preferences: CodecPreferenceCodec[],
  ) => preferences.filter((preference) =>
    isCodecPreferenceUsable(preference, capability),
  );
  const toHardwarePlan = (
    capability: CodecCapability,
  ): VoiceVideoCodecPlan | null => {
    if (!capability.supported || !capability.powerEfficient) return null;
    const codecPreferences = usableCodecPreferences(
      capability,
      capability.powerEfficientCodecs,
    );
    if (codecPreferences.length === 0) return null;
    return {
      codec: capability.codec,
      powerEfficient: true,
      codecPreferences,
    };
  };
  const softwarePreferenceSource = (
    capability: CodecCapability,
  ): CodecPreferenceCodec[] => {
    if (capability.softwareCodecs.length > 0) return capability.softwareCodecs;
    return capability.powerEfficient ? [] : capability.codecPreferences;
  };
  const toSoftwarePlan = (
    capability: CodecCapability,
  ): VoiceVideoCodecPlan | null => {
    if (!capability.supported) return null;
    const source = softwarePreferenceSource(capability);
    if (capability.powerEfficient && source.length === 0) return null;
    const codecPreferences = usableCodecPreferences(capability, source);
    if (source.length > 0 && codecPreferences.length === 0) return null;
    return {
      codec: capability.codec,
      powerEfficient: false,
      codecPreferences,
    };
  };

  if (requestedCodec !== "auto") {
    const requested = byCodec.get(requestedCodec);
    const requestedHardware = requested ? toHardwarePlan(requested) : null;
    if (requestedHardware) return requestedHardware;

    const requestedSoftware =
      requestedCodec === "av1" || !requested ? null : toSoftwarePlan(requested);
    if (requestedSoftware) return requestedSoftware;
  }

  const hardware = pickPlan(HARDWARE_CODEC_ORDER, toHardwarePlan);
  if (hardware) return hardware;

  const smoothSoftware = pickPlan(
    SOFTWARE_CODEC_ORDER,
    (capability) => (capability.smooth ? toSoftwarePlan(capability) : null),
  );
  if (smoothSoftware) return smoothSoftware;

  return pickPlan(
    SOFTWARE_CODEC_ORDER,
    toSoftwarePlan,
  );
}

export function selectAutoCodec(capabilities: CodecCapability[]): VoiceVideoCodec | null {
  return resolveVoiceVideoCodecPlan(capabilities)?.codec ?? null;
}

export async function detectPreferredVoiceVideoCodec(): Promise<CodecDetectionResult> {
  // RTCRtpSender.getCapabilities is the WebRTC stack's own answer — synchronous,
  // flag-free, and the most reliable "actually sendable" signal available.
  const rtcSendCapabilities =
    typeof RTCRtpSender !== "undefined"
      ? RTCRtpSender.getCapabilities("video")
      : null;
  const capabilities = await Promise.all(
    CODEC_CONFIGS.map((cfg) => probeCodecCapability(cfg, rtcSendCapabilities)),
  );
  return {
    activeCodec: selectAutoCodec(capabilities),
    capabilities,
  };
}

async function probeCodecCapability(
  config: (typeof CODEC_CONFIGS)[number],
  rtcSendCapabilities: RTCRtpCapabilities | null,
): Promise<CodecCapability> {
  // RTCRtpSender.getCapabilities is the ground-truth check: if the WebRTC
  // stack lists this codec it can genuinely be used in an RTP session.
  // mimeType comparisons are case-insensitive per the spec.
  const rtpCodecs =
    rtcSendCapabilities?.codecs
      .filter((c) => config.rtcMimeTypes.includes(c.mimeType.toLowerCase()))
      .map(toCodecPreferenceCodec) ?? [];

  const base: CodecCapability = {
    codec: config.codec,
    supported: false,
    sendable: rtpCodecs.length > 0,
    smooth: false,
    powerEfficient: false,
    mediaCapabilitiesSupported: false,
    webCodecsSupported: false,
    powerEfficientCodecs: [],
    softwareCodecs: rtpCodecs,
    codecPreferences: rtpCodecs,
  };

  if (
    rtpCodecs.length > 0 &&
    typeof navigator !== "undefined" &&
    "mediaCapabilities" in navigator &&
    navigator.mediaCapabilities?.encodingInfo
  ) {
    const variantResults = await Promise.all(
      rtpCodecs.map(async (rtpCodec) => {
        try {
          const info = await navigator.mediaCapabilities.encodingInfo({
            type: "webrtc",
            video: {
              contentType: toWebrtcContentType(config.webrtcMimeType, rtpCodec),
              width: 1280,
              height: 720,
              bitrate: 1_000_000,
              framerate: 30,
            },
          });
          return { rtpCodec, info };
        } catch {
          return null;
        }
      }),
    );
    const powerEfficientCodecs: CodecPreferenceCodec[] = [];
    for (const result of variantResults) {
      if (!result) continue;
      base.mediaCapabilitiesSupported =
        base.mediaCapabilitiesSupported || result.info.supported;
      base.smooth = base.smooth || result.info.smooth;
      base.powerEfficient = base.powerEfficient || result.info.powerEfficient;
      if (result.info.supported && result.info.powerEfficient) {
        powerEfficientCodecs.push(result.rtpCodec);
      }
    }
    base.powerEfficientCodecs = powerEfficientCodecs;
    base.softwareCodecs = rtpCodecs.filter(
      (rtpCodec) => !powerEfficientCodecs.some((efficient) => codecsMatch(efficient, rtpCodec)),
    );
    base.codecPreferences =
      powerEfficientCodecs.length > 0 ? powerEfficientCodecs : rtpCodecs;
  }

  const videoEncoderCtor = globalThis.VideoEncoder;
  if (videoEncoderCtor?.isConfigSupported) {
    const baseConfig = {
      codec: config.webCodec,
      width: 1280,
      height: 720,
      bitrate: 1_000_000,
      framerate: 30,
      latencyMode: "realtime" as const,
    };
    try {
      // Default query (no hardware preference) — reliable supported/smooth signal.
      const defaultResult = await videoEncoderCtor.isConfigSupported(baseConfig);
      const webCodecsSupported = Boolean(defaultResult.supported);
      base.webCodecsSupported = webCodecsSupported;
      base.smooth = base.smooth || webCodecsSupported;
    } catch {
      // Ignore WebCodecs probe failures; browser support is uneven.
    }
  }

  // For publishing, WebRTC's send capabilities are the support gate. The
  // MediaCapabilities and WebCodecs probes only rank smoothness. Keep
  // powerEfficient tied to MediaCapabilities' WebRTC query; WebCodecs can use
  // a system encoder even when WebRTC publishes through OpenH264.
  base.supported = base.sendable;
  base.smooth = base.supported && base.smooth;
  base.powerEfficient = base.supported && base.powerEfficient;

  return base;
}

function toCodecPreferenceCodec(codec: RTCRtpCodec): CodecPreferenceCodec {
  return {
    mimeType: codec.mimeType,
    clockRate: codec.clockRate,
    channels: codec.channels,
    sdpFmtpLine: codec.sdpFmtpLine,
  };
}

function toWebrtcContentType(
  mimeType: string,
  codec: CodecPreferenceCodec,
): string {
  const fmtp = codec.sdpFmtpLine?.trim();
  return fmtp ? `${mimeType};${fmtp}` : mimeType;
}

function codecsMatch(
  left: CodecPreferenceCodec,
  right: CodecPreferenceCodec,
): boolean {
  return (
    left.mimeType.toLowerCase() === right.mimeType.toLowerCase() &&
    left.clockRate === right.clockRate &&
    left.channels === right.channels &&
    (left.sdpFmtpLine ?? "") === (right.sdpFmtpLine ?? "")
  );
}
