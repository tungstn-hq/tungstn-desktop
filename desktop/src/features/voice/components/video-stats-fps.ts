import { counterDelta } from "./video-stats-samples";
import type {
  ExtendedRtpStats,
  PreviousRtpSample,
  VideoFramePacingSnapshot,
} from "./video-stats-types";

function measuredStreamFps(
  stats: ExtendedRtpStats | null,
  previous: PreviousRtpSample | null,
): number | null {
  if (
    !stats
    || !previous
    || stats.id !== previous.id
    || stats.type !== previous.type
    || (stats.ssrc ?? null) !== previous.ssrc
    || (stats.receiverId ?? null) !== previous.receiverId
    || !previous.frameCounter
  ) return null;

  const elapsedMs = stats.timestamp - previous.timestamp;
  const frames = counterDelta(stats[previous.frameCounter], previous.frames);
  if (
    !Number.isFinite(elapsedMs)
    || elapsedMs <= 0
    || previous.frames === null
    || previous.frames < 0
    || frames === null
  ) return null;

  // WebRTC can truncate framesPerSecond to an integer before publishing it.
  // Counter deltas retain fractional cadence and report zero during a stall.
  const fps = frames * 1_000 / elapsedMs;
  return Number.isFinite(fps) ? fps : null;
}

export function formatFps(
  stats: ExtendedRtpStats | null,
  framePacing: VideoFramePacingSnapshot,
  previous: PreviousRtpSample | null = null,
): string {
  const measuredFps = measuredStreamFps(stats, previous);
  const reportedFps = stats?.framesPerSecond;
  let stream: string | null = null;
  if (measuredFps !== null) {
    stream = measuredFps.toFixed(1);
  } else if (reportedFps !== undefined && Number.isFinite(reportedFps) && reportedFps >= 0) {
    const digits = Number.isInteger(reportedFps) ? 0 : 1;
    stream = `${reportedFps.toFixed(digits)} reported`;
  }
  const renderedFps = framePacing.fps;
  const rendered = renderedFps !== null && Number.isFinite(renderedFps) && renderedFps >= 0
    ? `${renderedFps.toFixed(1)} render`
    : null;
  return [stream, rendered].filter((value) => value !== null).join(" / ") || "--";
}
