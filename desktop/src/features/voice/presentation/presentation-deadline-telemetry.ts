import {
  isUnscheduledLocalFrame,
  type NativePresentedVideoFrame,
} from "./native-video-frames";
import { RollingNumberSamples } from "./rolling-number-samples";

const REPORT_INTERVAL_MS = 5_000;
const DEFAULT_REFRESH_INTERVAL_MS = 1_000 / 60;
const MIN_REFRESH_INTERVAL_MS = 2;
const MAX_REFRESH_INTERVAL_MS = 250;

/** Rolling receiver timing telemetry; deliberately reports once per interval, never per frame. */
export class PresentationDeadlineTelemetry {
  private arrivalLeadTotalMs = 0;
  private bridgeLatencyTotalMs = 0;
  private decodeToDrawTotalMs = 0;
  private deadlineLatenessTotalMs = 0;
  private lateAtRenderer = 0;
  private lateOverOneRefresh = 0;
  private deadlineFallbacks = 0;
  private electronDeliveryUnmeasured = 0;
  private maxDeadlineLatenessMs = 0;
  private presented = 0;
  private queueOverflowDrops = 0;
  private superseded = 0;
  private lastRefreshMs: number | null = null;
  private readonly refreshIntervalSamples = new RollingNumberSamples({
    capacity: 60,
    estimateRefreshInterval: 15,
    estimateSampleCount: 60,
  });
  private startedAtMs: number;

  constructor(
    private readonly trackId: string,
    startedAtMs = performance.now(),
  ) {
    this.startedAtMs = startedAtMs;
  }

  recordRefresh(nowMs: number): void {
    if (!Number.isFinite(nowMs)) return;
    const previous = this.lastRefreshMs;
    this.lastRefreshMs = nowMs;
    if (previous === null) return;
    const intervalMs = nowMs - previous;
    if (
      intervalMs >= MIN_REFRESH_INTERVAL_MS
      && intervalMs <= MAX_REFRESH_INTERVAL_MS
    ) {
      this.refreshIntervalSamples.push(intervalMs);
    }
  }

  resetRefreshTracking(): void {
    this.lastRefreshMs = null;
  }

  oneRefreshThresholdMs(refreshIntervalMs?: number | null): number {
    if (
      typeof refreshIntervalMs === "number"
      && Number.isFinite(refreshIntervalMs)
      && refreshIntervalMs >= MIN_REFRESH_INTERVAL_MS
      && refreshIntervalMs <= MAX_REFRESH_INTERVAL_MS
    ) {
      return refreshIntervalMs;
    }
    return this.refreshIntervalSamples.recentMedian()
      ?? DEFAULT_REFRESH_INTERVAL_MS;
  }

  recordQueueOverflow(): void {
    this.queueOverflowDrops += 1;
  }

  recordSuperseded(): void {
    this.superseded += 1;
  }

  record(
    nowMs: number,
    frame: NativePresentedVideoFrame,
    refreshIntervalMs?: number | null,
    latenessThresholdMs?: number | null,
  ): void {
    if (!Number.isFinite(nowMs)) return;
    const unscheduledLocal = isUnscheduledLocalFrame(frame);
    const deadlineLatenessMs = unscheduledLocal
      ? 0
      : Math.max(0, nowMs - frame.renderDeadlineMs);
    const arrivalLeadMs = frame.renderDeadlineMs - frame.rendererArrivalMs;
    const bridgeLatencyMs = Math.max(
      0,
      (frame.nativeBridgeElapsedUs + frame.electronDeliveryUs) / 1_000,
    );
    const decodeToDrawMs = bridgeLatencyMs
      + Math.max(0, nowMs - frame.rendererArrivalMs);
    this.presented += 1;
    this.arrivalLeadTotalMs += arrivalLeadMs;
    this.bridgeLatencyTotalMs += bridgeLatencyMs;
    this.deadlineLatenessTotalMs += deadlineLatenessMs;
    this.decodeToDrawTotalMs += decodeToDrawMs;
    this.maxDeadlineLatenessMs = Math.max(
      this.maxDeadlineLatenessMs,
      deadlineLatenessMs,
    );
    if (!unscheduledLocal) {
      const thresholdMs =
        typeof latenessThresholdMs === "number"
        && Number.isFinite(latenessThresholdMs)
        && latenessThresholdMs > 0
          ? latenessThresholdMs
          : this.oneRefreshThresholdMs(refreshIntervalMs);
      if (deadlineLatenessMs > thresholdMs) {
        this.lateOverOneRefresh += 1;
      }
    }
    if (arrivalLeadMs < 0) this.lateAtRenderer += 1;
    if (frame.deadlineFallback) this.deadlineFallbacks += 1;
    if (frame.electronDeliveryMeasurementUnavailable) {
      this.electronDeliveryUnmeasured += 1;
    }
    if (nowMs - this.startedAtMs >= REPORT_INTERVAL_MS) this.report(nowMs);
  }

  private report(nowMs: number): void {
    if (this.presented > 0) {
      console.debug(
        `[native-video] receiver deadline timing track=${this.trackId} presented=${this.presented} superseded=${this.superseded} queueOverflowDrops=${this.queueOverflowDrops} deadlineFallbacks=${this.deadlineFallbacks} electronDeliveryUnmeasured=${this.electronDeliveryUnmeasured} lateAtRenderer=${this.lateAtRenderer} lateOverOneRefresh=${this.lateOverOneRefresh} averageArrivalLeadMs=${(this.arrivalLeadTotalMs / this.presented).toFixed(2)} averageBridgeLatencyMs=${(this.bridgeLatencyTotalMs / this.presented).toFixed(2)} averageDeadlineLatenessMs=${(this.deadlineLatenessTotalMs / this.presented).toFixed(2)} maxDeadlineLatenessMs=${this.maxDeadlineLatenessMs.toFixed(2)} averageDecodeToDrawMs=${(this.decodeToDrawTotalMs / this.presented).toFixed(2)}`,
      );
    }
    this.arrivalLeadTotalMs = 0;
    this.bridgeLatencyTotalMs = 0;
    this.decodeToDrawTotalMs = 0;
    this.deadlineLatenessTotalMs = 0;
    this.lateAtRenderer = 0;
    this.lateOverOneRefresh = 0;
    this.deadlineFallbacks = 0;
    this.electronDeliveryUnmeasured = 0;
    this.maxDeadlineLatenessMs = 0;
    this.presented = 0;
    this.queueOverflowDrops = 0;
    this.superseded = 0;
    this.startedAtMs = nowMs;
  }
}
