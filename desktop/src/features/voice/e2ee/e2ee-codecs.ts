import type { Room } from "livekit-client";
import type { VoiceVideoCodec } from "../codecs/codec-capabilities";
import {
  e2eeVideoCodecFromMimeType,
  logVoiceDebug,
} from "../model/voice-debug";

const E2EE_UNSUPPORTED_VIDEO_CODEC_MIME_TYPES = new Set([
  "video/av1",
]);

interface LiveKitAdvertisedCodec {
  mime?: string;
}

interface LiveKitLocalParticipantWithPublishCodecs {
  enabledPublishVideoCodecs?: LiveKitAdvertisedCodec[];
}

export function getEnabledPublishVideoCodecs(
  room: Room | null | undefined,
): Set<VoiceVideoCodec> | null {
  const localParticipant =
    room?.localParticipant as
      | LiveKitLocalParticipantWithPublishCodecs
      | undefined;
  const codecs = localParticipant?.enabledPublishVideoCodecs;
  if (!Array.isArray(codecs) || codecs.length === 0) return null;

  const enabled = new Set<VoiceVideoCodec>();
  for (const codec of codecs) {
    const normalized = e2eeVideoCodecFromMimeType(codec.mime);
    if (
      normalized === "h264" ||
      normalized === "h265" ||
      normalized === "vp8" ||
      normalized === "vp9"
    ) {
      enabled.add(normalized);
    }
  }
  return enabled.size > 0 ? enabled : null;
}

export function restrictLiveKitPublishCodecsForE2ee(room: Room): void {
  const localParticipant =
    room.localParticipant as unknown as LiveKitLocalParticipantWithPublishCodecs;
  const codecs = localParticipant.enabledPublishVideoCodecs;
  if (!Array.isArray(codecs) || codecs.length === 0) return;

  const e2eeSupportedCodecs = codecs.filter(
    (codec) =>
      !E2EE_UNSUPPORTED_VIDEO_CODEC_MIME_TYPES.has(
        codec.mime?.toLowerCase() ?? "",
      ),
  );
  const nextCodecs =
    e2eeSupportedCodecs.length > 0
      ? e2eeSupportedCodecs
      : [{ mime: "video/VP8" }];
  if (
    nextCodecs.length === codecs.length &&
    nextCodecs.every((codec, index) => codec.mime === codecs[index]?.mime)
  ) {
    return;
  }

  localParticipant.enabledPublishVideoCodecs = nextCodecs;
  logVoiceDebug("[voice] livekit:publish-codecs:restricted", {
    before: codecs.map((codec) => codec.mime),
    after: nextCodecs.map((codec) => codec.mime),
  });
}
