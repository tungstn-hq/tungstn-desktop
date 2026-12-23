import * as preferenceBridge from "@/core/bridge/preferences";
import {
  accountScopedPreferenceKey,
  preferenceKeys,
} from "@/core/preferences/preference-keys";
import {
  detectPreferredVoiceVideoCodec,
  filterCodecCapabilitiesForLiveKitPublish,
  resolveVoiceVideoCodecPlan,
  type CodecDetectionResult,
  type VoiceVideoCodec,
} from "../codecs/codec-capabilities";
import {
  constrainCodecDetectionForPublishPlatform,
  normalizeVoiceCodecPublishPreferenceForPlatform,
} from "../codecs/codec-publish-platform-policy";
import {
  DEFAULT_VOICE_NOISE_SUPPRESSION,
  DEFAULT_VOICE_RESOLUTION,
  normalizeResolutionPreference,
} from "./devices";
import type { VoiceMediaPreferences } from "./publish-options";
import { logVoiceDebug } from "../model/voice-debug";
import {
  DEFAULT_VOICE_VIDEO_ADAPTATION,
  normalizeVoiceVideoAdaptationPreference,
} from "./video-adaptation";
import {
  DEFAULT_VOICE_FRAMERATE,
  normalizeVoiceFrameratePreference,
} from "./video-framerate";

const DEFAULT_VOICE_BITRATE = 2_500_000;
const MIN_VOICE_BITRATE = 500_000;
const MAX_VOICE_BITRATE = 50_000_000;

type PreferenceGetter = (key: string) => Promise<unknown>;
type CodecDetector = () => Promise<CodecDetectionResult | null>;

export const voiceMediaPreferenceKeys = new Set<string>([
  preferenceKeys.voipNoiseGate,
  preferenceKeys.voipBitrate,
  preferenceKeys.voipFramerate,
  preferenceKeys.voipCodec,
  preferenceKeys.voipResolution,
  preferenceKeys.voipVideoAdaptation,
]);

interface ReadVoiceMediaPreferencesOptions {
  enabledPublishCodecs?: Set<VoiceVideoCodec> | null;
  platform?: string;
  getPreference?: PreferenceGetter;
  detectCodecCapabilities?: CodecDetector;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

async function getPreferenceValue<T extends string | number | boolean>(
  getPreference: PreferenceGetter,
  key: string,
  fallback: T,
  legacyKey?: string,
): Promise<T> {
  try {
    let value = await getPreference(key);
    if (value === null && legacyKey) {
      value = await getPreference(legacyKey);
    }
    return typeof value === typeof fallback ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

async function getFrameratePreference(
  getPreference: PreferenceGetter,
  key: string,
  legacyKey: string,
): Promise<unknown> {
  try {
    const value = await getPreference(key);
    return value === null ? await getPreference(legacyKey) : value;
  } catch {
    return DEFAULT_VOICE_FRAMERATE;
  }
}

export async function readVoiceMediaPreferences(
  clientId: string,
  options: ReadVoiceMediaPreferencesOptions = {},
): Promise<VoiceMediaPreferences> {
  const getPreference = options.getPreference ?? preferenceBridge.getPreference;
  const detectCodecCapabilities =
    options.detectCodecCapabilities ?? detectPreferredVoiceVideoCodec;
  const key = (preferenceKey: string) =>
    accountScopedPreferenceKey(clientId, preferenceKey);
  const [
    noiseSuppression,
    bitrate,
    framerate,
    codec,
    resolution,
    videoAdaptation,
  ] = await Promise.all([
    getPreferenceValue(
      getPreference,
      key(preferenceKeys.voipNoiseGate),
      DEFAULT_VOICE_NOISE_SUPPRESSION,
      preferenceKeys.voipNoiseGate,
    ),
    getPreferenceValue(
      getPreference,
      key(preferenceKeys.voipBitrate),
      DEFAULT_VOICE_BITRATE,
      preferenceKeys.voipBitrate,
    ),
    getFrameratePreference(
      getPreference,
      key(preferenceKeys.voipFramerate),
      preferenceKeys.voipFramerate,
    ),
    getPreferenceValue(
      getPreference,
      key(preferenceKeys.voipCodec),
      "auto",
      preferenceKeys.voipCodec,
    ),
    getPreferenceValue(
      getPreference,
      key(preferenceKeys.voipResolution),
      DEFAULT_VOICE_RESOLUTION,
      preferenceKeys.voipResolution,
    ),
    getPreferenceValue(
      getPreference,
      key(preferenceKeys.voipVideoAdaptation),
      DEFAULT_VOICE_VIDEO_ADAPTATION,
      preferenceKeys.voipVideoAdaptation,
    ),
  ]);

  const normalizedCodec = normalizeVoiceCodecPublishPreferenceForPlatform(
    codec,
    options.platform,
  );
  const codecDetection = await detectCodecCapabilities().catch(() => null);
  const enabledPublishCodecs = options.enabledPublishCodecs ?? null;
  const platformDetection = constrainCodecDetectionForPublishPlatform(
    codecDetection ?? { activeCodec: null, capabilities: [] },
    options.platform,
  );
  const publishableCapabilities = filterCodecCapabilitiesForLiveKitPublish(
    platformDetection.capabilities,
    enabledPublishCodecs,
  );
  const codecPlan =
    publishableCapabilities.length > 0
      ? resolveVoiceVideoCodecPlan(publishableCapabilities, normalizedCodec)
      : null;
  const detectedCodec = codecPlan?.codec ?? null;

  logVoiceDebug("[voice] media-preferences:codec", {
    requestedCodec: normalizedCodec,
    selectedCodec: detectedCodec,
    selectedCodecPowerEfficient: codecPlan?.powerEfficient ?? null,
    selectedCodecPreferences: codecPlan?.codecPreferences ?? null,
    enabledPublishCodecs: enabledPublishCodecs
      ? Array.from(enabledPublishCodecs)
      : null,
    detectedCapabilities: codecDetection?.capabilities ?? null,
    publishableCapabilities,
  });

  return {
    noiseSuppression,
    bitrate: clampNumber(
      bitrate,
      DEFAULT_VOICE_BITRATE,
      MIN_VOICE_BITRATE,
      MAX_VOICE_BITRATE,
    ),
    framerate: normalizeVoiceFrameratePreference(framerate),
    codecPreference: normalizedCodec,
    codec: detectedCodec,
    codecPlan,
    resolution: normalizeResolutionPreference(resolution),
    videoAdaptation: normalizeVoiceVideoAdaptationPreference(videoAdaptation),
  };
}
