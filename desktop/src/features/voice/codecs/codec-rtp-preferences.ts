import type { CodecPreferenceCodec } from "./codec-capabilities";

export function resolveRtpCodecPreferences(
  preferences: CodecPreferenceCodec[],
): RTCRtpCodec[] {
  const capabilities =
    typeof RTCRtpSender !== "undefined"
      ? RTCRtpSender.getCapabilities?.("video")?.codecs ?? []
      : [];
  const selected = preferences
    .map((preference) =>
      capabilities.find((capability) =>
        codecPreferenceMatches(preference, capability),
      ),
    )
    .filter((codec): codec is RTCRtpCodec => Boolean(codec));
  const auxiliary = capabilities.filter((capability) =>
    isAuxiliaryVideoCodec(capability.mimeType),
  );
  return dedupeRtpCodecs([...selected, ...auxiliary]);
}

function codecPreferenceMatches(
  preference: CodecPreferenceCodec,
  capability: RTCRtpCodec,
): boolean {
  return (
    preference.mimeType.toLowerCase() === capability.mimeType.toLowerCase() &&
    preference.clockRate === capability.clockRate &&
    preference.channels === capability.channels &&
    (preference.sdpFmtpLine ?? "") === (capability.sdpFmtpLine ?? "")
  );
}

function isAuxiliaryVideoCodec(mimeType: string): boolean {
  const normalized = mimeType.toLowerCase();
  return (
    normalized === "video/rtx" ||
    normalized === "video/red" ||
    normalized === "video/ulpfec"
  );
}

function dedupeRtpCodecs(codecs: RTCRtpCodec[]): RTCRtpCodec[] {
  const seen = new Set<string>();
  return codecs.filter((codec) => {
    const key = [
      codec.mimeType.toLowerCase(),
      codec.clockRate ?? "",
      codec.channels ?? "",
      codec.sdpFmtpLine ?? "",
    ].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
