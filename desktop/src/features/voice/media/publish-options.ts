import type {
  TrackPublishOptions,
  VideoCodec,
  VideoResolution,
} from "livekit-client";
import type {
  VoiceCodecPreference,
  VoiceVideoCodecPlan,
} from "../codecs/codec-capabilities";
import type { VoiceSession } from "../model/voice-types";
import {
  toRtcDegradationPreference,
  type VoiceVideoAdaptationPreference,
} from "./video-adaptation";
import {
  resolveVoiceFramerate,
  type VoiceFrameratePreference,
} from "./video-framerate";
import { voiceVideoPublicationPolicy } from "./video-publication-policy";

export type VoiceResolutionPreference =
  | "480p"
  | "720p"
  | "1080p"
  | "1440p"
  | "source";

export interface VoiceMediaPreferences {
  noiseSuppression: boolean;
  bitrate: number;
  framerate: VoiceFrameratePreference;
  codecPreference: VoiceCodecPreference;
  codec: VideoCodec | null;
  codecPlan: VoiceVideoCodecPlan | null;
  resolution: VoiceResolutionPreference;
  videoAdaptation: VoiceVideoAdaptationPreference;
}

export const UNCONSTRAINED_SCREEN_SHARE_RESOLUTION: VideoResolution = {
  width: 0,
  height: 0,
};

const FALLBACK_OPEN_VIDEO_CODEC: VideoCodec = "vp8";
const E2EE_AV1_FALLBACK_VIDEO_CODEC: VideoCodec = "vp9";

function isSvcVideoCodec(codec: VideoCodec | null): boolean {
  return codec === "av1" || codec === "vp9";
}

function getE2eeScalabilityMode(
  codec: VideoCodec,
  options: { forceSingleLayerSvc?: boolean },
): TrackPublishOptions["scalabilityMode"] | undefined {
  if (!options.forceSingleLayerSvc || !isSvcVideoCodec(codec)) return undefined;
  return "L1T1" as TrackPublishOptions["scalabilityMode"];
}

function getLocalVideoPublishCodec(
  codec: VideoCodec | null,
  options: {
    allowSvcCodec?: boolean;
    allowAv1?: boolean;
  } = {},
): VideoCodec {
  if (!codec) return FALLBACK_OPEN_VIDEO_CODEC;
  const allowSvcCodec = options.allowSvcCodec ?? true;
  const allowAv1 = options.allowAv1 ?? true;
  if (!allowAv1 && codec === "av1") {
    return allowSvcCodec
      ? E2EE_AV1_FALLBACK_VIDEO_CODEC
      : FALLBACK_OPEN_VIDEO_CODEC;
  }
  if (!allowSvcCodec && isSvcVideoCodec(codec)) return FALLBACK_OPEN_VIDEO_CODEC;
  return codec;
}

function createCameraPublishOptions(
  preferences: VoiceMediaPreferences,
  options: {
    allowSvcCodec?: boolean;
    allowAv1?: boolean;
    forceSingleLayerSvc?: boolean;
  } = {},
): TrackPublishOptions {
  const videoCodec = getLocalVideoPublishCodec(preferences.codec, options);
  const scalabilityMode = getE2eeScalabilityMode(videoCodec, options);
  const degradationPreference = toRtcDegradationPreference(
    preferences.videoAdaptation,
  );
  return {
    simulcast: !isSvcVideoCodec(videoCodec),
    videoEncoding: {
      maxBitrate: preferences.bitrate,
      maxFramerate: resolveVoiceFramerate(preferences.framerate),
    },
    ...(degradationPreference ? { degradationPreference } : {}),
    ...(scalabilityMode ? { scalabilityMode } : {}),
    videoCodec,
  };
}

function createScreenSharePublishOptions(
  preferences: VoiceMediaPreferences,
  sourceFramerate: number | null | undefined,
  options: {
    allowSvcCodec?: boolean;
    allowAv1?: boolean;
    forceSingleLayerSvc?: boolean;
  } = {},
): TrackPublishOptions {
  const videoCodec = getLocalVideoPublishCodec(preferences.codec, options);
  const scalabilityMode = getE2eeScalabilityMode(videoCodec, options);
  const degradationPreference = toRtcDegradationPreference(
    preferences.videoAdaptation,
  );
  return {
    simulcast: !isSvcVideoCodec(videoCodec),
    screenShareEncoding: {
      maxBitrate: preferences.bitrate,
      maxFramerate: resolveVoiceFramerate(
        preferences.framerate,
        sourceFramerate,
      ),
    },
    ...(degradationPreference ? { degradationPreference } : {}),
    ...(scalabilityMode ? { scalabilityMode } : {}),
    videoCodec,
  };
}

export function createCameraPublishOptionsForState(
  preferences: VoiceMediaPreferences,
  state: VoiceSession,
): TrackPublishOptions {
  const isE2EEActive = state.e2eeRequired || state.e2eeEnabled;
  const decision = voiceVideoPublicationPolicy.resolve({
    requestedCodec: preferences.codec,
    codecPlan: preferences.codecPlan,
  });
  return createCameraPublishOptions(
    { ...preferences, codec: decision.codec },
    {
      allowSvcCodec: !state.isScreenSharing,
      allowAv1: !isE2EEActive,
      forceSingleLayerSvc: isE2EEActive,
    },
  );
}

export function createScreenSharePublishOptionsForState(
  preferences: VoiceMediaPreferences,
  state: VoiceSession,
  sourceFramerate?: number | null,
): TrackPublishOptions {
  const isE2EEActive = state.e2eeRequired || state.e2eeEnabled;
  const decision = voiceVideoPublicationPolicy.resolve({
    requestedCodec: preferences.codec,
    codecPlan: preferences.codecPlan,
  });
  return createScreenSharePublishOptions(
    { ...preferences, codec: decision.codec },
    sourceFramerate,
    {
      allowSvcCodec: !state.isCameraSharing,
      allowAv1: !isE2EEActive,
      forceSingleLayerSvc: isE2EEActive,
    },
  );
}
