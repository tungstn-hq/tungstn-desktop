import type { VideoFramePacingState } from "./video-stats-types";

const MAX_FRAME_PACING_SAMPLES = 120;

export function recordFramePacingInterval(
  state: VideoFramePacingState,
  intervalMs: number,
): void {
  state.intervalCursor = pushCircularSample(
    state.intervals,
    intervalMs,
    state.intervalCursor,
  );
}

export function recordFrameProcessingDuration(
  state: VideoFramePacingState,
  processingMs: number,
): void {
  state.processingDurationCursor = pushCircularSample(
    state.processingDurations,
    processingMs,
    state.processingDurationCursor,
  );
}

function pushCircularSample(
  samples: number[],
  value: number,
  cursor: number,
): number {
  if (!Number.isFinite(value)) return cursor;
  if (samples.length < MAX_FRAME_PACING_SAMPLES) {
    samples.push(value);
    return samples.length % MAX_FRAME_PACING_SAMPLES;
  }
  samples[cursor] = value;
  return (cursor + 1) % MAX_FRAME_PACING_SAMPLES;
}
