import type { NativePresentedVideoFrame } from "./native-video-frames";
import { RollingNumberSamples } from "./rolling-number-samples";

const MAX_INTERVAL_SAMPLES = 600;
const MAX_HITCH_SNAPSHOTS = 32;
const CADENCE_SAMPLE_COUNT = 120;
const CADENCE_RECALCULATION_INTERVAL = 30;

interface Distribution {
  count: number;
  max: number | null;
  mean: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

interface HitchSnapshot {
  deadlineLatenessMs: number;
  displayRefreshIntervalMs: number | null;
  displayRefreshIntervals: number | null;
  frameId: string;
  gapMs: number;
  mediaIntervalMs: number | null;
  mediaIntervals: number | null;
  presentationEpoch: string;
  rendererArrivalIntervalMs: number | null;
  rendererArrivalMs: number;
  webrtcDeadlineIntervalMs: number | null;
}

interface PresentationRefreshIntervals {
  four: number;
  one: number;
  other: number;
  three: number;
  two: number;
}

export interface NativeVideoReceiverProfileSnapshot {
  counters: {
    deadlineFallbacks: number;
    cpuUploadFrames: number;
    cpuFrameFrames: number;
    cpuReadbackFrames: number;
    gpuConversionFrames: number;
    directFrames: number;
    due: number;
    electronDeliveryUnmeasured: number;
    gpuBackpressureDrops: number;
    nativeTransferFrames: number;
    presented: number;
    queueOverflowDrops: number;
    released: number;
    rendererArrived: number;
    superseded: number;
    webcodecsFrames: number;
  };
  displayRefreshIntervalMs: number | null;
  distributions: {
    deadlineLatenessMs: Distribution;
    deadlineLeadMs: Distribution;
    electronDeliveryMs: Distribution;
    electronImportMs: Distribution;
    electronQueueWaitMs: Distribution;
    nativeBridgeElapsedMs: Distribution;
    nativeTransferMs: Distribution;
    preparationDurationMs: Distribution;
    presentationCallbackMs: Distribution;
    presentationIntervalMs: Distribution;
    queueDepth: Distribution;
    queueLeadMs: Distribution;
    refreshIntervalMs: Distribution;
    rendererArrivalIntervalMs: Distribution;
    webrtcDeadlineIntervalMs: Distribution;
  };
  height: number | null;
  formatNamespace: "corevideo" | "drm" | "cpu" | "dxgi" | null;
  hitches: HitchSnapshot[];
  preparationPath: NativePresentedVideoFrame["preparationPath"] | null;
  presentationEpoch: string | null;
  presentationRefreshIntervals: PresentationRefreshIntervals;
  trackId: string;
  sourcePixelFormat: number | null;
  surfacePixelFormat: number | null;
  width: number | null;
}

interface TrackProfileState {
  counters: NativeVideoReceiverProfileSnapshot["counters"];
  deadlineLatenessMs: RollingNumberSamples;
  deadlineLeadMs: RollingNumberSamples;
  electronDeliveryMs: RollingNumberSamples;
  electronImportMs: RollingNumberSamples;
  electronQueueWaitMs: RollingNumberSamples;
  height: number | null;
  formatNamespace: "corevideo" | "drm" | "cpu" | "dxgi" | null;
  hitches: HitchSnapshot[];
  lastPresentationMs: number | null;
  lastRefreshMs: number | null;
  lastRendererArrivalMs: number | null;
  lastWebrtcDeadlineUs: number | null;
  nativeBridgeElapsedMs: RollingNumberSamples;
  nativeTransferMs: RollingNumberSamples;
  preparationDurationMs: RollingNumberSamples;
  preparationPath: NativePresentedVideoFrame["preparationPath"] | null;
  presentationEpoch: string | null;
  presentationCallbackMs: RollingNumberSamples;
  presentationIntervalMs: RollingNumberSamples;
  presentationRefreshIntervals: PresentationRefreshIntervals;
  queueDepth: RollingNumberSamples;
  queueLeadMs: RollingNumberSamples;
  refreshIntervalMs: RollingNumberSamples;
  rendererArrivalIntervalMs: RollingNumberSamples;
  sourcePixelFormat: number | null;
  surfacePixelFormat: number | null;
  webrtcDeadlineIntervalMs: RollingNumberSamples;
  width: number | null;
}

interface NativeVideoProfileApi {
  listTrackIds(): string[];
  reset(trackId?: string): void;
  snapshot(trackId: string): NativeVideoReceiverProfileSnapshot | null;
}

const profiles = new Map<string, TrackProfileState>();

export function recordRendererArrival(frame: NativePresentedVideoFrame): void {
  const state = profile(frame.trackId);
  state.counters.rendererArrived += 1;
  state.presentationEpoch = frame.presentationEpoch;
  state.width = frame.frame.codedWidth;
  state.height = frame.frame.codedHeight;
  state.preparationPath = frame.preparationPath;
  state.sourcePixelFormat = frame.sourcePixelFormat;
  state.formatNamespace = frame.formatNamespace ?? null;
  state.surfacePixelFormat = frame.surfacePixelFormat;
  state.preparationDurationMs.push(frame.preparationDurationUs / 1_000);
  if (frame.preparationPath === "direct") state.counters.directFrames += 1;
  else if (frame.preparationPath === "native-pixel-transfer") {
    state.counters.nativeTransferFrames += 1;
    state.nativeTransferMs.push(frame.preparationDurationUs / 1_000);
  } else if (frame.preparationPath === "cpu-upload") {
    state.counters.cpuUploadFrames += 1;
  } else if (frame.preparationPath === "cpu-frame") {
    state.counters.cpuFrameFrames += 1;
  } else if (frame.preparationPath === "cpu-readback") {
    state.counters.cpuReadbackFrames += 1;
  } else if (frame.preparationPath === "gpu-conversion") {
    state.counters.gpuConversionFrames += 1;
  } else {
    state.counters.webcodecsFrames += 1;
  }
  if (frame.deadlineFallback) state.counters.deadlineFallbacks += 1;
  if (frame.electronDeliveryMeasurementUnavailable) {
    state.counters.electronDeliveryUnmeasured += 1;
  }
  recordInterval(
    state.rendererArrivalIntervalMs,
    state.lastRendererArrivalMs,
    frame.rendererArrivalMs,
  );
  state.lastRendererArrivalMs = frame.rendererArrivalMs;
  recordInterval(
    state.webrtcDeadlineIntervalMs,
    state.lastWebrtcDeadlineUs === null ? null : state.lastWebrtcDeadlineUs / 1_000,
    frame.webrtcRenderDeadlineUs / 1_000,
  );
  state.lastWebrtcDeadlineUs = frame.webrtcRenderDeadlineUs;
  state.deadlineLeadMs.push(frame.renderDeadlineMs - frame.rendererArrivalMs);
  state.nativeBridgeElapsedMs.push(frame.nativeBridgeElapsedUs / 1_000);
  state.electronDeliveryMs.push(frame.electronDeliveryUs / 1_000);
  state.electronImportMs.push(frame.electronImportUs / 1_000);
  state.electronQueueWaitMs.push(frame.electronQueueWaitUs / 1_000);
}

export function recordQueued(
  trackId: string,
  queueDepth: number,
  queueLeadMs?: number,
): void {
  const state = profile(trackId);
  state.queueDepth.push(queueDepth);
  if (queueLeadMs !== undefined && Number.isFinite(queueLeadMs)) {
    state.queueLeadMs.push(queueLeadMs);
  }
}

export function recordDue(trackId: string): void {
  profile(trackId).counters.due += 1;
}

export function recordSuperseded(trackId: string): void {
  profile(trackId).counters.superseded += 1;
}

export function recordQueueOverflow(trackId: string): void {
  profile(trackId).counters.queueOverflowDrops += 1;
}

export function recordGpuBackpressureDrop(trackId: string): void {
  profile(trackId).counters.gpuBackpressureDrops += 1;
}

export function recordReleased(trackId: string): void {
  profile(trackId).counters.released += 1;
}

export function recordRefresh(trackId: string, nowMs: number): void {
  const state = profile(trackId);
  recordInterval(state.refreshIntervalMs, state.lastRefreshMs, nowMs);
  state.lastRefreshMs = nowMs;
}

export function recordPresentationCallback(trackId: string, elapsedMs: number): void {
  if (elapsedMs >= 0 && Number.isFinite(elapsedMs)) {
    profile(trackId).presentationCallbackMs.push(elapsedMs);
  }
}

export function recordPresented(nowMs: number, frame: NativePresentedVideoFrame): void {
  const state = profile(frame.trackId);
  state.counters.presented += 1;
  state.deadlineLatenessMs.push(Math.max(0, nowMs - frame.renderDeadlineMs));
  const previousPresentationMs = state.lastPresentationMs;
  const presentationIntervalMs = state.presentationIntervalMs.recentMedian();
  const mediaIntervalMs = state.webrtcDeadlineIntervalMs.recentMedian();
  const displayRefreshIntervalMs = state.refreshIntervalMs.recentMedian();
  const rendererArrivalIntervalMs = state.rendererArrivalIntervalMs.recentMedian();
  recordInterval(state.presentationIntervalMs, previousPresentationMs, nowMs);
  state.lastPresentationMs = nowMs;
  if (previousPresentationMs === null) return;

  const gapMs = nowMs - previousPresentationMs;
  recordPresentationRefreshInterval(
    state.presentationRefreshIntervals,
    gapMs,
    displayRefreshIntervalMs,
  );
  const hitchThresholdMs = Math.max(
    mediaIntervalMs === null ? 0 : mediaIntervalMs * 2,
    presentationIntervalMs === null ? 0 : presentationIntervalMs * 2,
    displayRefreshIntervalMs === null ? 0 : displayRefreshIntervalMs * 2,
  );
  if (hitchThresholdMs <= 0 || gapMs <= hitchThresholdMs) return;
  pushBoundedValue(state.hitches, {
    deadlineLatenessMs: Math.max(0, nowMs - frame.renderDeadlineMs),
    displayRefreshIntervalMs,
    displayRefreshIntervals: ratio(gapMs, displayRefreshIntervalMs),
    frameId: frame.frameId,
    gapMs,
    mediaIntervalMs,
    mediaIntervals: ratio(gapMs, mediaIntervalMs),
    presentationEpoch: frame.presentationEpoch,
    rendererArrivalIntervalMs,
    rendererArrivalMs: frame.rendererArrivalMs,
    webrtcDeadlineIntervalMs: mediaIntervalMs,
  }, MAX_HITCH_SNAPSHOTS);
}

function profile(trackId: string): TrackProfileState {
  let state = profiles.get(trackId);
  if (state) return state;
  state = {
    counters: {
      deadlineFallbacks: 0,
      cpuUploadFrames: 0,
      cpuFrameFrames: 0,
      cpuReadbackFrames: 0,
      gpuConversionFrames: 0,
      directFrames: 0,
      due: 0,
      electronDeliveryUnmeasured: 0,
      gpuBackpressureDrops: 0,
      nativeTransferFrames: 0,
      presented: 0,
      queueOverflowDrops: 0,
      released: 0,
      rendererArrived: 0,
      superseded: 0,
      webcodecsFrames: 0,
    },
    deadlineLatenessMs: numberSamples(),
    deadlineLeadMs: numberSamples(),
    electronDeliveryMs: numberSamples(),
    electronImportMs: numberSamples(),
    electronQueueWaitMs: numberSamples(),
    height: null,
    formatNamespace: null,
    hitches: [],
    lastPresentationMs: null,
    lastRefreshMs: null,
    lastRendererArrivalMs: null,
    lastWebrtcDeadlineUs: null,
    nativeBridgeElapsedMs: numberSamples(),
    nativeTransferMs: numberSamples(),
    preparationDurationMs: numberSamples(),
    preparationPath: null,
    presentationEpoch: null,
    presentationCallbackMs: numberSamples(),
    presentationIntervalMs: numberSamples(),
    presentationRefreshIntervals: {
      four: 0,
      one: 0,
      other: 0,
      three: 0,
      two: 0,
    },
    queueDepth: numberSamples(),
    queueLeadMs: numberSamples(),
    refreshIntervalMs: numberSamples(),
    rendererArrivalIntervalMs: numberSamples(),
    sourcePixelFormat: null,
    surfacePixelFormat: null,
    webrtcDeadlineIntervalMs: numberSamples(),
    width: null,
  };
  profiles.set(trackId, state);
  return state;
}

export function snapshotNativeVideoReceiver(trackId: string): NativeVideoReceiverProfileSnapshot | null {
  const state = profiles.get(trackId);
  if (!state) return null;
  return {
    counters: { ...state.counters },
    displayRefreshIntervalMs: state.refreshIntervalMs.recentMedian(),
    distributions: {
      deadlineLatenessMs: distribution(state.deadlineLatenessMs),
      deadlineLeadMs: distribution(state.deadlineLeadMs),
      electronDeliveryMs: distribution(state.electronDeliveryMs),
      electronImportMs: distribution(state.electronImportMs),
      electronQueueWaitMs: distribution(state.electronQueueWaitMs),
      nativeBridgeElapsedMs: distribution(state.nativeBridgeElapsedMs),
      nativeTransferMs: distribution(state.nativeTransferMs),
      preparationDurationMs: distribution(state.preparationDurationMs),
      presentationCallbackMs: distribution(state.presentationCallbackMs),
      presentationIntervalMs: distribution(state.presentationIntervalMs),
      queueDepth: distribution(state.queueDepth),
      queueLeadMs: distribution(state.queueLeadMs),
      refreshIntervalMs: distribution(state.refreshIntervalMs),
      rendererArrivalIntervalMs: distribution(state.rendererArrivalIntervalMs),
      webrtcDeadlineIntervalMs: distribution(state.webrtcDeadlineIntervalMs),
    },
    height: state.height,
    formatNamespace: state.formatNamespace,
    hitches: [...state.hitches],
    preparationPath: state.preparationPath,
    presentationEpoch: state.presentationEpoch,
    presentationRefreshIntervals: { ...state.presentationRefreshIntervals },
    trackId,
    sourcePixelFormat: state.sourcePixelFormat,
    surfacePixelFormat: state.surfacePixelFormat,
    width: state.width,
  };
}

function ratio(value: number, interval: number | null): number | null {
  if (interval === null || interval <= 0) return null;
  return value / interval;
}

function recordPresentationRefreshInterval(
  intervals: PresentationRefreshIntervals,
  gapMs: number,
  refreshIntervalMs: number | null,
): void {
  const units = ratio(gapMs, refreshIntervalMs);
  if (units === null) return;
  const bucket = Math.round(units);
  if (bucket === 1) intervals.one += 1;
  else if (bucket === 2) intervals.two += 1;
  else if (bucket === 3) intervals.three += 1;
  else if (bucket === 4) intervals.four += 1;
  else intervals.other += 1;
}

function numberSamples(): RollingNumberSamples {
  return new RollingNumberSamples({
    capacity: MAX_INTERVAL_SAMPLES,
    estimateRefreshInterval: CADENCE_RECALCULATION_INTERVAL,
    estimateSampleCount: CADENCE_SAMPLE_COUNT,
  });
}

function distribution(values: RollingNumberSamples): Distribution {
  const sorted = values.toArray().toSorted((a, b) => a - b);
  return {
    count: sorted.length,
    max: sorted.at(-1) ?? null,
    mean: sorted.length === 0
      ? null
      : sorted.reduce((total, value) => total + value, 0) / sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
  };
}

function percentile(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? null;
}

function recordInterval(
  values: RollingNumberSamples,
  previous: number | null,
  current: number,
): void {
  if (previous === null) return;
  const interval = current - previous;
  if (interval > 0 && interval < 10_000) values.push(interval);
}

function pushBoundedValue<T>(
  values: T[],
  value: T,
  limit = MAX_INTERVAL_SAMPLES,
): void {
  values.push(value);
  if (values.length > limit) values.splice(0, values.length - limit);
}

const profileApi: NativeVideoProfileApi = {
  listTrackIds: () => [...profiles.keys()],
  reset(trackId) {
    if (trackId) profiles.delete(trackId);
    else profiles.clear();
  },
  snapshot: snapshotNativeVideoReceiver,
};

Object.assign(globalThis, { __tungstnNativeVideoProfile: profileApi });
