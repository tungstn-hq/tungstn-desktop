import type {
  ExtendedRtpStats,
  PreviousAudioSample,
  PreviousRtpSample,
} from "./video-stats-types";

export function buildPreviousRtpSample(
  stats: ExtendedRtpStats | null,
): PreviousRtpSample | null {
  if (!stats) return null;
  const frameCounter = (["framesEncoded", "framesDecoded", "framesSent", "framesReceived"] as const)
    .find((field) => stats[field] !== undefined) ?? null;
  return {
    id: stats.id,
    type: stats.type,
    ssrc: stats.ssrc ?? null,
    bytes: stats.bytesSent ?? stats.bytesReceived ?? null,
    frames: frameCounter ? stats[frameCounter] ?? null : null,
    frameCounter,
    jitterBufferDelay: stats.jitterBufferDelay ?? null,
    jitterBufferEmittedCount: stats.jitterBufferEmittedCount ?? null,
    jitterBufferMinimumDelay: stats.jitterBufferMinimumDelay ?? null,
    jitterBufferTargetDelay: stats.jitterBufferTargetDelay ?? null,
    keyframes: stats.keyFramesEncoded ?? stats.keyFramesDecoded ?? null,
    qpSum: stats.qpSum ?? null,
    receiverId: stats.receiverId ?? null,
    timestamp: stats.timestamp,
    totalInterFrameDelay: stats.totalInterFrameDelay ?? null,
  };
}

export function buildPreviousAudioSample(
  stats: ExtendedRtpStats | null,
): PreviousAudioSample | null {
  if (!stats) return null;
  return {
    bytes: stats.bytesSent ?? stats.bytesReceived ?? null,
    timestamp: stats.timestamp,
  };
}

export function sameReceiver(
  stats: ExtendedRtpStats | null,
  previousSample: PreviousRtpSample | null,
): boolean {
  if (!stats || !previousSample) return false;
  return (stats.receiverId ?? null) === previousSample.receiverId;
}

export function counterDelta(
  current: number | undefined,
  previous: number | null | undefined,
): number | null {
  if (
    current === undefined
    || previous === undefined
    || previous === null
    || !Number.isFinite(current)
    || !Number.isFinite(previous)
    || current < previous
  ) {
    return null;
  }
  return current - previous;
}
