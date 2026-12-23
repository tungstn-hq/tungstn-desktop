export const VOICE_FRAMERATE_PRESETS = [
  15,
  24,
  30,
  60,
] as const;

export type VoiceFrameratePreference = number | "source";

export const DEFAULT_VOICE_FRAMERATE: VoiceFrameratePreference = 30;
export const DEFAULT_SOURCE_VOICE_FRAMERATE = 60;

const MIN_VOICE_FRAMERATE = 1;
export const MAX_VOICE_FRAMERATE = 60;

export function isVoiceFrameratePreference(
  value: unknown,
): value is VoiceFrameratePreference {
  return (
    value === "source" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export function normalizeVoiceFrameratePreference(
  value: unknown,
): VoiceFrameratePreference {
  if (value === "source") return value;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_VOICE_FRAMERATE;
  }
  return Math.min(
    MAX_VOICE_FRAMERATE,
    Math.max(MIN_VOICE_FRAMERATE, Math.round(value)),
  );
}

export function resolveVoiceFramerate(
  preference: VoiceFrameratePreference,
  sourceFramerate?: number | null,
): number {
  if (preference !== "source") {
    return Math.min(
      MAX_VOICE_FRAMERATE,
      Math.max(MIN_VOICE_FRAMERATE, preference),
    );
  }
  if (
    typeof sourceFramerate !== "number" ||
    !Number.isFinite(sourceFramerate) ||
    sourceFramerate <= 0
  ) {
    return DEFAULT_SOURCE_VOICE_FRAMERATE;
  }
  return Math.min(MAX_VOICE_FRAMERATE, sourceFramerate);
}
