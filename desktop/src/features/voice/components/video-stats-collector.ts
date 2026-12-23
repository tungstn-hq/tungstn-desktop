import type { MutableRefObject } from "react";
import type { VoiceAudioTrack, VoiceVideoTrack } from "../state/voice-store";
import {
  buildPreviousAudioSample,
  buildPreviousRtpSample,
  formatBitrate,
  formatBuffer,
  formatAudioStreamStats,
  formatCaptureResolution,
  formatCodec,
  formatFps,
  formatFrames,
  formatImplementation,
  formatKeyframes,
  formatNetwork,
  formatPacing,
  formatPackets,
  formatQp,
  formatQuality,
  formatTransportResolution,
  formatViewportResolution,
} from "./video-stats-format";
import type {
  ExtendedRtpStats,
  PreviousAudioSample,
  PreviousRtpSample,
  RtcCodecStats,
  StatsEnabledAudioTrack,
  StatsEnabledVideoTrack,
  VideoDebugStats,
  VideoFramePacingSnapshot,
} from "./video-stats-types";

export async function collectVideoDebugStats(
  videoTrack: VoiceVideoTrack,
  audioTracks: VoiceAudioTrack[],
  videoEl: HTMLVideoElement | null,
  framePacing: VideoFramePacingSnapshot,
  previousSampleRef: MutableRefObject<PreviousRtpSample | null>,
  previousAudioSamplesRef: MutableRefObject<
    Map<string, PreviousAudioSample>
  >,
): Promise<VideoDebugStats> {
  const track = videoTrack.track as StatsEnabledVideoTrack;
  const report = await track.getRTCStatsReport?.().catch(() => undefined);
  const rtpStats = report ? pickPrimaryVideoRtpStats(report, track.isLocal) : null;
  const codecStats =
    report && rtpStats?.codecId
      ? (report.get(rtpStats.codecId) as RtcCodecStats | undefined)
      : undefined;
  const captureSettings = track.mediaStreamTrack.getSettings();
  const playbackQuality = videoEl?.getVideoPlaybackQuality();
  const previousSample = previousSampleRef.current;
  const nextSample = buildPreviousRtpSample(rtpStats);
  previousSampleRef.current = nextSample;

  return {
    captureResolution: formatCaptureResolution(captureSettings),
    codec: formatCodec(codecStats, rtpStats),
    implementation: formatImplementation(track, rtpStats),
    transportDirection: track.isLocal ? "transmit" : "receive",
    transportResolution: formatTransportResolution(rtpStats),
    viewportResolution: formatViewportResolution(videoEl),
    fps: formatFps(rtpStats, framePacing, previousSample),
    bitrate: formatBitrate(rtpStats, previousSample),
    keyframes: formatKeyframes(rtpStats, previousSample),
    frames: formatFrames(rtpStats, playbackQuality),
    pacing: formatPacing(rtpStats, framePacing, previousSample),
    buffer: formatBuffer(rtpStats, previousSample),
    packets: formatPackets(rtpStats),
    network: formatNetwork(rtpStats),
    quality: formatQuality(rtpStats),
    qp: formatQp(rtpStats, previousSample),
    audioStreams: await collectAudioDebugStats(
      audioTracks,
      previousAudioSamplesRef,
    ),
    timestamp: Date.now(),
  };
}

function pickPrimaryVideoRtpStats(
  report: RTCStatsReport,
  isLocal: boolean,
): ExtendedRtpStats | null {
  const targetType = isLocal ? "outbound-rtp" : "inbound-rtp";
  const candidates: ExtendedRtpStats[] = [];
  report.forEach((entry) => {
    const stats = entry as ExtendedRtpStats;
    if (stats.type !== targetType) return;
    if (stats.kind !== "video" && stats.mediaType !== "video") return;
    candidates.push(stats);
  });

  return candidates.sort((a, b) => videoStatsWeight(b) - videoStatsWeight(a))[0] ?? null;
}

async function collectAudioDebugStats(
  audioTracks: VoiceAudioTrack[],
  previousAudioSamplesRef: MutableRefObject<
    Map<string, PreviousAudioSample>
  >,
): Promise<string[]> {
  const nextSamples = new Map<string, PreviousAudioSample>();
  const summaries = await Promise.all(
    audioTracks.map(async (audioTrack) => {
      const track = audioTrack.track as StatsEnabledAudioTrack;
      const report = await track.getRTCStatsReport?.().catch(() => undefined);
      const rtpStats = report
        ? pickPrimaryAudioRtpStats(report, track.isLocal)
        : null;
      const codecStats =
        report && rtpStats?.codecId
          ? (report.get(rtpStats.codecId) as RtcCodecStats | undefined)
          : undefined;
      const previousSample = previousAudioSamplesRef.current.get(
        audioTrack.trackSid,
      );
      const nextSample = buildPreviousAudioSample(rtpStats);
      if (nextSample) nextSamples.set(audioTrack.trackSid, nextSample);
      return formatAudioStreamStats(
        audioTrack,
        rtpStats,
        codecStats,
        previousSample ?? null,
      );
    }),
  );
  previousAudioSamplesRef.current = nextSamples;
  return summaries;
}

function pickPrimaryAudioRtpStats(
  report: RTCStatsReport,
  isLocal: boolean,
): ExtendedRtpStats | null {
  const targetType = isLocal ? "outbound-rtp" : "inbound-rtp";
  const candidates: ExtendedRtpStats[] = [];
  report.forEach((entry) => {
    const stats = entry as ExtendedRtpStats;
    if (stats.type !== targetType) return;
    if (stats.kind !== "audio" && stats.mediaType !== "audio") return;
    candidates.push(stats);
  });

  return (
    candidates.sort((a, b) => audioStatsWeight(b) - audioStatsWeight(a))[0] ??
    null
  );
}

function audioStatsWeight(stats: ExtendedRtpStats): number {
  return stats.bytesSent ?? stats.bytesReceived ?? 0;
}

function videoStatsWeight(stats: ExtendedRtpStats): number {
  const pixels = (stats.frameWidth ?? 0) * (stats.frameHeight ?? 0);
  const bytes = stats.bytesSent ?? stats.bytesReceived ?? 0;
  return pixels * 1_000_000 + bytes;
}
