import {
  normalizeVoiceCodecPreference,
  selectAutoCodec,
  type CodecDetectionResult,
  type VoiceCodecPreference,
  type VoiceVideoCodec,
} from "./codec-capabilities";

function currentPlatform(): string {
  return typeof navigator === "undefined" ? "" : navigator.platform;
}

export function isVoiceVideoCodecPublishableOnPlatform(
  codec: VoiceVideoCodec,
  platform = currentPlatform(),
): boolean {
  return codec !== "h265" || !/Linux/i.test(platform);
}

export function normalizeVoiceCodecPublishPreferenceForPlatform(
  value: string,
  platform = currentPlatform(),
): VoiceCodecPreference {
  const preference = normalizeVoiceCodecPreference(value);
  if (
    preference !== "auto" &&
    !isVoiceVideoCodecPublishableOnPlatform(preference, platform)
  ) {
    return "auto";
  }
  return preference;
}

export function constrainCodecDetectionForPublishPlatform(
  detection: CodecDetectionResult,
  platform = currentPlatform(),
): CodecDetectionResult {
  const capabilities = detection.capabilities.filter((capability) =>
    isVoiceVideoCodecPublishableOnPlatform(capability.codec, platform),
  );
  return {
    activeCodec: selectAutoCodec(capabilities),
    capabilities,
  };
}
