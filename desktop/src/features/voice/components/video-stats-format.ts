import type { VoiceAudioTrack } from "../state/voice-store";
import type {
  ExtendedRtpStats,
  PreviousAudioSample,
  PreviousRtpSample,
  RtcCodecStats,
  StatsEnabledVideoTrack,
  VideoFramePacingSnapshot,
  VideoFramePacingState,
} from "./video-stats-types";
import { counterDelta, sameReceiver } from "./video-stats-samples";
export { formatFps } from "./video-stats-fps";
export {
  buildPreviousAudioSample,
  buildPreviousRtpSample,
} from "./video-stats-samples";

export function framePacingSnapshot(state: VideoFramePacingState): VideoFramePacingSnapshot {
  const avgIntervalMs = average(state.intervals);
  const sortedIntervals = [...state.intervals].sort((left, right) => left - right);
  const fps = avgIntervalMs && avgIntervalMs > 0 ? 1_000 / avgIntervalMs : null;
  const jitterMs =
    state.intervals.length > 1 && avgIntervalMs !== null
      ? Math.sqrt(
          average(
            state.intervals.map((interval) => Math.pow(interval - avgIntervalMs, 2)),
          ) ?? 0,
        )
      : null;
  return {
    fps,
    avgIntervalMs,
    intervalP05Ms: percentile(sortedIntervals, 0.05),
    intervalP95Ms: percentile(sortedIntervals, 0.95),
    jitterMs,
    processingMs: average(state.processingDurations),
  };
}

function average(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function percentile(sortedValues: number[], fraction: number): number | null {
  if (sortedValues.length === 0) return null;
  const index = Math.floor((sortedValues.length - 1) * fraction);
  return sortedValues[index] ?? null;
}

export function formatCodec(codecStats?: RtcCodecStats, rtpStats?: ExtendedRtpStats | null): string {
  const mimeType = codecStats?.mimeType ?? rtpStats?.mimeType;
  if (!mimeType) return "--";
  const codec = mimeType.split("/").pop()?.toUpperCase() ?? mimeType;
  return codecStats?.payloadType !== undefined ? `${codec} (${codecStats.payloadType})` : codec;
}

export function formatImplementation(track: StatsEnabledVideoTrack, stats: ExtendedRtpStats | null): string {
  const implementation = track.isLocal
    ? stats?.encoderImplementation
    : stats?.decoderImplementation ?? track.getDecoderImplementation?.();
  const powerEfficient = track.isLocal
    ? stats?.powerEfficientEncoder
    : stats?.powerEfficientDecoder;
  return formatImplementationDetails(track.isLocal, implementation, powerEfficient);
}

export function formatImplementationDetails(
  outgoing: boolean,
  implementation: string | undefined,
  powerEfficient: boolean | undefined,
): string {
  const path = powerEfficient === undefined
    ? !outgoing && implementation ? "acceleration unknown" : null
    : powerEfficient ? "hardware" : "software";
  const label = outgoing ? "enc" : "dec";
  if (!implementation && !path) return `${label}: --`;
  return `${label}: ${implementation ?? "unknown"}${path ? ` (${path})` : ""}`;
}

function formatDimensions(
  width: number | undefined,
  height: number | undefined,
): string {
  if (!width || !height) return "--";
  return `${Math.round(width)}x${Math.round(height)}`;
}

export function formatTransportResolution(
  stats: ExtendedRtpStats | null,
): string {
  return formatDimensions(stats?.frameWidth, stats?.frameHeight);
}

export function formatCaptureResolution(
  settings: MediaTrackSettings,
): string {
  return formatDimensions(settings.width, settings.height);
}

export function formatViewportResolution(
  videoEl: Element | null,
): string {
  if (!videoEl) return "--";
  const bounds = videoEl.getBoundingClientRect();
  return formatDimensions(bounds.width, bounds.height);
}

export function formatNetwork(stats: ExtendedRtpStats | null): string {
  if (!stats) return "--";
  const parts = [
    stats.roundTripTime !== undefined
      ? `${formatNumber(stats.roundTripTime * 1_000, 1)}ms RTT`
      : null,
    stats.fractionLost !== undefined
      ? `${formatNumber(stats.fractionLost * 100, 2)}% remote loss`
      : null,
    stats.jitter !== undefined
      ? `${formatNumber(stats.jitter * 1_000, 1)}ms jitter`
      : null,
    stats.availableIncomingBitrate !== undefined
      ? `${formatNumber(stats.availableIncomingBitrate / 1_000_000, 2)} Mbps available`
      : null,
    stats.candidatePairId ? `pair ${stats.candidatePairId}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" / ") : "--";
}

export function formatBitrate(
  stats: ExtendedRtpStats | null,
  previousSample: PreviousRtpSample | null,
): string {
  const bytes = stats?.bytesSent ?? stats?.bytesReceived;
  if (!stats || bytes === undefined || !previousSample?.bytes) return "--";
  const elapsedSeconds = (stats.timestamp - previousSample.timestamp) / 1_000;
  if (elapsedSeconds <= 0) return "--";
  const bitsPerSecond = ((bytes - previousSample.bytes) * 8) / elapsedSeconds;
  if (bitsPerSecond < 1_000_000) return `${formatNumber(bitsPerSecond / 1_000, 0)} Kbps`;
  return `${formatNumber(bitsPerSecond / 1_000_000, 2)} Mbps`;
}

export function formatKeyframes(
  stats: ExtendedRtpStats | null,
  previousSample: PreviousRtpSample | null,
): string {
  const keyframes = stats?.keyFramesEncoded ?? stats?.keyFramesDecoded;
  if (keyframes === undefined) return "--";
  if (!stats || previousSample?.keyframes === null || previousSample?.keyframes === undefined) {
    return `${keyframes}`;
  }
  const elapsedSeconds = (stats.timestamp - previousSample.timestamp) / 1_000;
  const rate = elapsedSeconds > 0 ? (keyframes - previousSample.keyframes) / elapsedSeconds : 0;
  return `${keyframes} (${formatNumber(rate, 2)}/s)`;
}

export function formatFrames(
  stats: ExtendedRtpStats | null,
  playbackQuality?: VideoPlaybackQuality,
): string {
  if (!stats) return "--";
  if (stats.framesEncoded !== undefined || stats.framesSent !== undefined) {
    return [
      `enc ${stats.framesEncoded ?? "--"}`,
      `sent ${stats.framesSent ?? "--"}`,
      `drop ${stats.framesDropped ?? "--"}`,
    ].join(" / ");
  }
  return [
    `dec ${stats.framesDecoded ?? "--"}`,
    `recv ${stats.framesReceived ?? "--"}`,
    `drop ${stats.framesDropped ?? playbackQuality?.droppedVideoFrames ?? "--"}`,
  ].join(" / ");
}

export function formatPacing(
  stats: ExtendedRtpStats | null,
  framePacing: VideoFramePacingSnapshot,
  previousSample: PreviousRtpSample | null = null,
): string {
  const totalInterFrameDelay = stats?.totalInterFrameDelay;
  const decodedFrames = stats?.framesDecoded;
  const receiverMatches = sameReceiver(stats, previousSample);
  const totalInterFrameDelayDelta = receiverMatches
    ? counterDelta(totalInterFrameDelay, previousSample?.totalInterFrameDelay)
    : null;
  const decodedFramesDelta = receiverMatches
    ? counterDelta(decodedFrames, previousSample?.frames)
    : null;
  const receivePacingMs =
    totalInterFrameDelayDelta !== null && decodedFramesDelta && decodedFramesDelta > 0
      ? (totalInterFrameDelayDelta / decodedFramesDelta) * 1_000
      : null;
  const values = [
    framePacing.avgIntervalMs !== null
      ? `${formatNumber(framePacing.avgIntervalMs, 1)}ms avg`
      : null,
    framePacing.intervalP05Ms !== null && framePacing.intervalP95Ms !== null
      ? `${formatNumber(framePacing.intervalP05Ms, 1)}–${formatNumber(framePacing.intervalP95Ms, 1)}ms p5–p95`
      : null,
    framePacing.jitterMs !== null ? `${formatNumber(framePacing.jitterMs, 1)}ms jitter` : null,
    receivePacingMs !== null ? `${formatNumber(receivePacingMs, 1)}ms recv` : null,
    framePacing.processingMs !== null ? `${formatNumber(framePacing.processingMs, 1)}ms proc` : null,
  ].filter(Boolean);
  return values.length > 0 ? values.join(" / ") : "--";
}

export function formatBuffer(
  stats: ExtendedRtpStats | null,
  previousSample: PreviousRtpSample | null = null,
): string {
  if (!stats) return "--";
  const receiverMatches = sameReceiver(stats, previousSample);
  const emittedDelta = receiverMatches
    ? counterDelta(
        stats.jitterBufferEmittedCount,
        previousSample?.jitterBufferEmittedCount,
      )
    : null;
  const intervalAverage = (current: number | undefined, previous: number | null | undefined) => {
    if (!emittedDelta || emittedDelta <= 0) return null;
    const delayDelta = counterDelta(current, previous);
    return delayDelta === null ? null : (delayDelta / emittedDelta) * 1_000;
  };
  const actualMs = intervalAverage(
    stats.jitterBufferDelay,
    previousSample?.jitterBufferDelay,
  );
  const targetMs = intervalAverage(
    stats.jitterBufferTargetDelay,
    previousSample?.jitterBufferTargetDelay,
  );
  const networkMinimumMs = intervalAverage(
    stats.jitterBufferMinimumDelay,
    previousSample?.jitterBufferMinimumDelay,
  );
  const configuredFloorMs = stats.configuredJitterBufferMinimumDelay === undefined
    ? null
    : stats.configuredJitterBufferMinimumDelay * 1_000;
  const state = stats.jitterBufferMinimumDelayState;
  const confirmed = configuredFloorMs !== null
    && targetMs !== null
    && targetMs >= configuredFloorMs - 5;
  let configuredFloor: string | null = null;
  if (configuredFloorMs !== null) {
    const confirmation = confirmed ? " confirmed" : "";
    configuredFloor = `floor ${formatNumber(configuredFloorMs, 1)}ms ${state ?? "unknown"}${confirmation}`;
  }
  const values = [
    formatBufferDelay("actual", actualMs),
    formatBufferDelay("target", targetMs),
    formatBufferDelay("net min", networkMinimumMs),
    configuredFloor,
  ].filter(Boolean);
  return values.length > 0 ? values.join(" / ") : "--";
}

function formatBufferDelay(label: string, valueMs: number | null): string {
  if (valueMs === null) return `${label} --`;
  return `${label} ${formatNumber(valueMs, 1)}ms`;
}

export function formatPackets(stats: ExtendedRtpStats | null): string {
  if (!stats) return "--";
  const packets = stats.packetsSent ?? stats.packetsReceived;
  const lost = stats.packetsLost;
  const parts = [
    packets !== undefined ? `${packets} pkts` : null,
    lost !== undefined ? `${lost} lost` : null,
    stats.nackCount !== undefined ? `${stats.nackCount} nack` : null,
    stats.pliCount !== undefined ? `${stats.pliCount} pli` : null,
    stats.firCount !== undefined ? `${stats.firCount} fir` : null,
    stats.retransmittedPacketsReceived !== undefined
      ? `${stats.retransmittedPacketsReceived} rtx`
      : null,
    stats.packetsDiscarded !== undefined ? `${stats.packetsDiscarded} discarded` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" / ") : "--";
}

export function formatQuality(stats: ExtendedRtpStats | null): string {
  if (!stats) return "--";
  const parts = [
    stats.qualityLimitationReason ? `limit ${stats.qualityLimitationReason}` : null,
    stats.targetBitrate !== undefined
      ? `target ${formatNumber(stats.targetBitrate / 1_000_000, 2)} Mbps`
      : null,
    stats.rid ? `rid ${stats.rid}` : null,
    stats.scalabilityMode ? stats.scalabilityMode : null,
    stats.receiverId ? `receiver ${stats.receiverId}` : null,
    stats.mid ? `mid ${stats.mid}` : null,
    stats.ssrc !== undefined ? `ssrc ${stats.ssrc}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" / ") : "--";
}

export function formatQp(
  stats: ExtendedRtpStats | null,
  previousSample: PreviousRtpSample | null,
): string {
  const qpSum = stats?.qpSum;
  const frames = stats?.framesEncoded ?? stats?.framesDecoded;
  if (qpSum === undefined || frames === undefined || frames <= 0) return "--";
  if (
    previousSample?.qpSum !== null &&
    previousSample?.qpSum !== undefined &&
    previousSample.frames !== null &&
    previousSample.frames !== undefined &&
    frames > previousSample.frames
  ) {
    return formatNumber((qpSum - previousSample.qpSum) / (frames - previousSample.frames), 1);
  }
  return formatNumber(qpSum / frames, 1);
}

export function formatAudioStreamStats(
  track: VoiceAudioTrack,
  stats: ExtendedRtpStats | null,
  codecStats: RtcCodecStats | undefined,
  previousSample: PreviousAudioSample | null,
): string {
  const label =
    track.source === "screen_share_audio" ? "screen" : "mic";
  const settings = track.track.mediaStreamTrack.getSettings();
  const parts = [
    label,
    formatCodec(codecStats, stats),
    formatAudioBitrate(stats, previousSample),
    formatAudioLevel(stats),
    formatAudioSettings(settings),
    formatAudioJitter(stats),
  ].filter((part) => part && part !== "--");
  return parts.length > 0 ? parts.join(" / ") : `${label} --`;
}

function formatAudioBitrate(
  stats: ExtendedRtpStats | null,
  previousSample: PreviousAudioSample | null,
): string {
  const bytes = stats?.bytesSent ?? stats?.bytesReceived;
  if (!stats || bytes === undefined || !previousSample?.bytes) return "--";
  const elapsedSeconds = (stats.timestamp - previousSample.timestamp) / 1_000;
  if (elapsedSeconds <= 0) return "--";
  const bitsPerSecond = ((bytes - previousSample.bytes) * 8) / elapsedSeconds;
  return `${formatNumber(bitsPerSecond / 1_000, 0)} Kbps`;
}

function formatAudioLevel(stats: ExtendedRtpStats | null): string {
  if (!stats) return "--";
  if (stats.audioLevel !== undefined) {
    return `lvl ${formatNumber(stats.audioLevel, 3)}`;
  }
  if (
    stats.totalAudioEnergy !== undefined &&
    stats.totalSamplesDuration !== undefined &&
    stats.totalSamplesDuration > 0
  ) {
    return `avg ${formatNumber(
      stats.totalAudioEnergy / stats.totalSamplesDuration,
      3,
    )}`;
  }
  return "--";
}

function formatAudioSettings(settings: MediaTrackSettings): string {
  const parts = [
    settings.sampleRate ? `${settings.sampleRate}Hz` : null,
    settings.channelCount ? `${settings.channelCount}ch` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : "--";
}

function formatAudioJitter(stats: ExtendedRtpStats | null): string {
  if (!stats?.jitter) return "--";
  return `${formatNumber(stats.jitter * 1_000, 1)}ms jitter`;
}

function formatNumber(value: number, maximumFractionDigits: number): string {
  return new Intl.NumberFormat(undefined, {
    maximumFractionDigits,
    minimumFractionDigits: maximumFractionDigits,
  }).format(value);
}
