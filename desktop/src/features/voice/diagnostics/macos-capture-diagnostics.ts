import type { VoipScreenShareRuntime } from "@/core/types";
import { RollingNumberSamples } from "../presentation/rolling-number-samples";
import type { NativeScreenShareRuntimeUpdate } from "../state/native-media-runtime-store";

export const LOCAL_PREVIEW_TRACK_ID = "screen_share";
const MAX_INTERVAL_SAMPLES = 600;
type MacosMetrics = NonNullable<VoipScreenShareRuntime["macos_metrics"]>;
const TIMING_FIELDS = [
  "source_interval", "callback_interval", "display_to_callback", "capture_lock_wait",
  "capture_callback", "surface_transfer", "encode_submit", "encode_completion",
] as const satisfies readonly (keyof MacosMetrics)[];

export function counterDelta(before: number, after: number): number {
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || before < 0 || after < before) {
    throw new Error("Capture counters reset or exceed safe integer precision; repeat the profile");
  }
  return after - before;
}

export function requireMacosCapture(update: NativeScreenShareRuntimeUpdate | null) {
  if (update?.runtime?.backend !== "mac_screen_capture_kit" || !update.runtime.macos_metrics) {
    throw new Error("An active native macOS screen share is required");
  }
  return { update, runtime: update.runtime, metrics: update.runtime.macos_metrics };
}

export function validateCaptureContinuity(
  previous: NativeScreenShareRuntimeUpdate,
  next: NativeScreenShareRuntimeUpdate,
): void {
  const a = requireMacosCapture(previous);
  const b = requireMacosCapture(next);
  if (
    previous.session_id !== next.session_id
    || previous.generation !== next.generation
    || next.revision < previous.revision
    || a.runtime.width !== b.runtime.width
    || a.runtime.height !== b.runtime.height
    || a.runtime.codec !== b.runtime.codec
    || a.runtime.encoder !== b.runtime.encoder
    || a.runtime.target_fps !== b.runtime.target_fps
    || a.metrics.applied_fps_millihertz !== b.metrics.applied_fps_millihertz
    || a.metrics.capture_queue_depth !== b.metrics.capture_queue_depth
  ) {
    throw new Error("Capture identity/configuration changed; repeat the profile after warm-up");
  }
  counterDelta(a.metrics.elapsed_us, b.metrics.elapsed_us);
  counterDelta(a.runtime.encoded_frames, b.runtime.encoded_frames);
}

/** Cumulative totals are differenced; lifetime maxima must never be subtracted. */
export function summarizeMacosCapture(
  before: NativeScreenShareRuntimeUpdate,
  after: NativeScreenShareRuntimeUpdate,
) {
  validateCaptureContinuity(before, after);
  const a = requireMacosCapture(before);
  const b = requireMacosCapture(after);
  const elapsedSeconds = counterDelta(a.metrics.elapsed_us, b.metrics.elapsed_us) / 1_000_000;
  if (elapsedSeconds <= 0 || before.revision === after.revision) {
    throw new Error("Native metrics did not advance; this is not a valid performance window");
  }
  const perSecond = (start: number, end: number) => counterDelta(start, end) / elapsedSeconds;
  const pipeline = b.runtime.pipeline_metrics;
  const previousPipeline = a.runtime.pipeline_metrics;
  return {
    elapsedSeconds,
    codec: b.runtime.codec,
    encoder: b.runtime.encoder,
    width: b.runtime.width,
    height: b.runtime.height,
    appliedFps: b.metrics.applied_fps_millihertz / 1_000,
    captureQueueDepth: b.metrics.capture_queue_depth,
    rates: {
      callbacks: perSecond(previousPipeline.capture_arrivals, pipeline.capture_arrivals),
      completeImages: perSecond(a.metrics.complete_frames, b.metrics.complete_frames),
      idle: perSecond(a.metrics.idle_frames, b.metrics.idle_frames),
      submitted: perSecond(previousPipeline.frames_submitted, pipeline.frames_submitted),
      encoded: perSecond(a.runtime.encoded_frames, b.runtime.encoded_frames),
      delivered: perSecond(previousPipeline.outputs_delivered, pipeline.outputs_delivered),
    },
    drops: {
      total: counterDelta(a.runtime.dropped_frames, b.runtime.dropped_frames),
      admission: counterDelta(previousPipeline.admission_skips, pipeline.admission_skips),
      surface: counterDelta(previousPipeline.surface_starvation_drops, pipeline.surface_starvation_drops),
      delivery: counterDelta(previousPipeline.delivery_drops, pipeline.delivery_drops),
    },
    pending: { before: a.metrics.encoder_pending_frames, after: b.metrics.encoder_pending_frames },
    unavailableDisplayTimes: counterDelta(
      a.metrics.unavailable_display_time_frames, b.metrics.unavailable_display_time_frames,
    ),
    timings: TIMING_FIELDS.map((stage) => {
      const first = a.metrics[stage];
      const last = b.metrics[stage];
      const samples = counterDelta(first.samples, last.samples);
      const totalUs = counterDelta(first.total_us, last.total_us);
      return {
        stage, samples,
        meanMs: samples === 0 ? null : totalUs / samples / 1_000,
        overBudget: counterDelta(first.over_budget, last.over_budget),
        lifetimeMaxMs: last.max_us / 1_000,
      };
    }),
  };
}

/** Metadata-only observer. It never reads/retains frame bytes or subscribes to a decoder. */
export class LocalPreviewObservation {
  private frames = 0;
  private discontinuities = 0;
  private previousArrivalMs: number | null = null;
  private previousRtp: number | null = null;
  private readonly arrivals = intervalSamples();
  private readonly source = intervalSamples();

  observe(message: unknown, arrivalMs: number): void {
    if (!message || typeof message !== "object") return;
    const value = message as Record<string, unknown>;
    if (value.kind !== "tungstn-encoded-video-frame" || value.localPreview !== true
      || value.trackId !== LOCAL_PREVIEW_TRACK_ID) return;
    if (value.ended === true) throw new Error("Local screen share ended during the profile");
    const rtp = value.rtpTimestamp;
    if (typeof rtp !== "number" || !Number.isInteger(rtp) || rtp < 0 || rtp > 0xffff_ffff
      || !Number.isFinite(arrivalMs)) return;
    if (this.previousArrivalMs !== null && arrivalMs > this.previousArrivalMs) {
      this.arrivals.push(arrivalMs - this.previousArrivalMs);
    }
    if (this.previousRtp !== null) {
      const ticks = (rtp - this.previousRtp) >>> 0;
      if (ticks > 0 && ticks < 0x8000_0000) this.source.push(ticks / 90);
      else this.discontinuities += 1;
    }
    this.frames += 1;
    this.previousArrivalMs = arrivalMs;
    this.previousRtp = rtp;
  }

  snapshot() {
    return {
      frames: this.frames,
      timestampDiscontinuities: this.discontinuities,
      recentArrivalIntervalMs: intervalDistribution(this.arrivals),
      recentSourceIntervalMs: intervalDistribution(this.source),
    };
  }
}

export function intervalSamples(): RollingNumberSamples {
  return new RollingNumberSamples({
    capacity: MAX_INTERVAL_SAMPLES, estimateRefreshInterval: 30, estimateSampleCount: 120,
  });
}

export function intervalDistribution(samples: RollingNumberSamples) {
  const sorted = samples.toArray().toSorted((a, b) => a - b);
  const percentile = (fraction: number) => sorted[Math.floor((sorted.length - 1) * fraction)] ?? null;
  return {
    count: sorted.length,
    mean: sorted.length ? sorted.reduce((sum, value) => sum + value, 0) / sorted.length : null,
    max: sorted.at(-1) ?? null,
    p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99),
  };
}
