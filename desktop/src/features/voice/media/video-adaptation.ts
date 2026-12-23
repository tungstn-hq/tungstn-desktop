export const DEFAULT_VOICE_VIDEO_ADAPTATION = "auto" as const;

export type VoiceVideoAdaptationPreference =
  | typeof DEFAULT_VOICE_VIDEO_ADAPTATION
  | "balanced"
  | "maintain-framerate"
  | "maintain-resolution"
  | "maintain-framerate-and-resolution";

const VIDEO_ADAPTATION_PREFERENCES = new Set<VoiceVideoAdaptationPreference>([
  DEFAULT_VOICE_VIDEO_ADAPTATION,
  "balanced",
  "maintain-framerate",
  "maintain-resolution",
  "maintain-framerate-and-resolution",
]);

export function normalizeVoiceVideoAdaptationPreference(
  value: unknown,
): VoiceVideoAdaptationPreference {
  return typeof value === "string" &&
    VIDEO_ADAPTATION_PREFERENCES.has(value as VoiceVideoAdaptationPreference)
    ? (value as VoiceVideoAdaptationPreference)
    : DEFAULT_VOICE_VIDEO_ADAPTATION;
}

export function toRtcDegradationPreference(
  preference: VoiceVideoAdaptationPreference,
): RTCDegradationPreference | undefined {
  if (preference === DEFAULT_VOICE_VIDEO_ADAPTATION) return undefined;

  // Chrome 144+ supports the fourth value; TypeScript 5.9's DOM types lag it.
  return preference as RTCDegradationPreference;
}
