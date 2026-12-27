import type { VoipScreenShareRuntime } from "@/core/types";

export const SCREEN_SHARE_PERF_WARMUP_TICKS = 3;
export const SCREEN_SHARE_PERF_MIN_TARGET_FPS = 15;
export const SCREEN_SHARE_PERF_ACTIVE_MOTION_RATIO = 0.9;
export const SCREEN_SHARE_PERF_SHORTFALL_RATIO = 0.85;
export const SCREEN_SHARE_PERF_RECOVERY_RATIO = 0.92;
export const SCREEN_SHARE_PERF_ENCODE_BUDGET_RATIO = 0.95;
export const SCREEN_SHARE_PERF_ACTIVATE_TICKS = 4;
export const SCREEN_SHARE_PERF_RECOVER_ACTIVE_TICKS = 3;
export const SCREEN_SHARE_PERF_RECOVER_IDLE_TICKS = 6;
export const SCREEN_SHARE_PERF_FPS_EMA_ALPHA = 0.35;
export const SCREEN_SHARE_PERF_DISPLAY_FPS_DEADBAND = 0.75;

const MIN_MACOS_ELAPSED_US = 100_000;
const MIN_OBSERVED_ELAPSED_SECONDS = 0.5;
const DEFAULT_TICK_SECONDS = 1;

export interface ScreenSharePerformanceSnapshot {
  session_id: string;
  generation: number;
  revision: number;
  runtime: VoipScreenShareRuntime | null;
}

export interface ScreenSharePerformanceWarning {
  sessionId: string;
  actualFps: number;
  targetFps: number;
  dismissed: boolean;
}

interface ScreenSharePerformanceConfig {
  sessionId: string;
  generation: number;
  width: number;
  height: number;
  targetFps: number;
  effectiveFpsMillihertz: number;
  encoder: string;
  hasMacosMetrics: boolean;
}

interface ScreenSharePerformanceBaseline {
  captureArrivals: number;
  framesSubmitted: number;
  outputsDelivered: number;
  ringFullDrops: number;
  surfaceStarvationDrops: number;
  cadenceBufferOverflowDrops: number;
  droppedFrames: number;
  encodeSubmitTotalUs: number;
  encoderPollTotalUs: number;
  macosCompleteFrames: number | null;
  macosElapsedUs: number | null;
  observedAtMs: number | null;
}

export interface ScreenSharePerformanceState {
  config: ScreenSharePerformanceConfig | null;
  baseline: ScreenSharePerformanceBaseline | null;
  ticksSeen: number;
  bottleneckStreak: number;
  recoveryActiveStreak: number;
  recoveryIdleStreak: number;
  smoothedActualFps: number | null;
  dismissed: boolean;
  warning: ScreenSharePerformanceWarning | null;
}

export const INITIAL_SCREEN_SHARE_PERFORMANCE_STATE: ScreenSharePerformanceState = {
  config: null,
  baseline: null,
  ticksSeen: 0,
  bottleneckStreak: 0,
  recoveryActiveStreak: 0,
  recoveryIdleStreak: 0,
  smoothedActualFps: null,
  dismissed: false,
  warning: null,
};

function extractConfig(
  snapshot: ScreenSharePerformanceSnapshot,
  runtime: VoipScreenShareRuntime,
): ScreenSharePerformanceConfig {
  return {
    sessionId: snapshot.session_id,
    generation: snapshot.generation,
    width: runtime.width,
    height: runtime.height,
    targetFps: runtime.target_fps,
    effectiveFpsMillihertz: runtime.effective_fps_millihertz,
    encoder: runtime.encoder,
    hasMacosMetrics: runtime.macos_metrics !== null,
  };
}

function configsMatch(
  previous: ScreenSharePerformanceConfig | null,
  next: ScreenSharePerformanceConfig,
): boolean {
  if (!previous) return false;
  return (
    previous.sessionId === next.sessionId
    && previous.generation === next.generation
    && previous.width === next.width
    && previous.height === next.height
    && previous.targetFps === next.targetFps
    && previous.effectiveFpsMillihertz === next.effectiveFpsMillihertz
    && previous.encoder === next.encoder
    && previous.hasMacosMetrics === next.hasMacosMetrics
  );
}

function extractBaseline(
  runtime: VoipScreenShareRuntime,
  observedAtMs: number | null,
): ScreenSharePerformanceBaseline {
  const pipeline = runtime.pipeline_metrics;
  return {
    captureArrivals: pipeline.capture_arrivals,
    framesSubmitted: pipeline.frames_submitted,
    outputsDelivered: pipeline.outputs_delivered,
    ringFullDrops: pipeline.ring_full_drops,
    surfaceStarvationDrops: pipeline.surface_starvation_drops,
    cadenceBufferOverflowDrops: pipeline.cadence_buffer_overflow_drops,
    droppedFrames: runtime.dropped_frames,
    encodeSubmitTotalUs: pipeline.encode_submit_total_us,
    encoderPollTotalUs: pipeline.encoder_poll_total_us,
    macosCompleteFrames: runtime.macos_metrics?.complete_frames ?? null,
    macosElapsedUs: runtime.macos_metrics?.elapsed_us ?? null,
    observedAtMs,
  };
}

function hasMonotonicReset(
  previous: ScreenSharePerformanceBaseline,
  next: ScreenSharePerformanceBaseline,
): boolean {
  if (
    next.captureArrivals < previous.captureArrivals
    || next.framesSubmitted < previous.framesSubmitted
    || next.outputsDelivered < previous.outputsDelivered
    || next.ringFullDrops < previous.ringFullDrops
    || next.surfaceStarvationDrops < previous.surfaceStarvationDrops
    || next.cadenceBufferOverflowDrops < previous.cadenceBufferOverflowDrops
    || next.droppedFrames < previous.droppedFrames
    || next.encodeSubmitTotalUs < previous.encodeSubmitTotalUs
    || next.encoderPollTotalUs < previous.encoderPollTotalUs
  ) {
    return true;
  }
  if (
    previous.macosCompleteFrames !== null
    && next.macosCompleteFrames !== null
    && next.macosCompleteFrames < previous.macosCompleteFrames
  ) {
    return true;
  }
  if (
    previous.macosElapsedUs !== null
    && next.macosElapsedUs !== null
    && next.macosElapsedUs < previous.macosElapsedUs
  ) {
    return true;
  }
  return false;
}

function resolveElapsedSeconds(
  previous: ScreenSharePerformanceBaseline,
  next: ScreenSharePerformanceBaseline,
): number {
  if (previous.macosElapsedUs !== null && next.macosElapsedUs !== null) {
    const deltaUs = next.macosElapsedUs - previous.macosElapsedUs;
    if (deltaUs >= MIN_MACOS_ELAPSED_US) {
      return deltaUs / 1_000_000;
    }
  }
  if (previous.observedAtMs !== null && next.observedAtMs !== null) {
    const deltaSeconds = (next.observedAtMs - previous.observedAtMs) / 1_000;
    if (Number.isFinite(deltaSeconds) && deltaSeconds >= MIN_OBSERVED_ELAPSED_SECONDS) {
      return deltaSeconds;
    }
  }
  return DEFAULT_TICK_SECONDS;
}

function resolveTargetFps(runtime: VoipScreenShareRuntime): number {
  if (runtime.effective_fps_millihertz > 0) {
    return runtime.effective_fps_millihertz / 1_000;
  }
  return runtime.target_fps;
}

function resetForNewCapture(
  config: ScreenSharePerformanceConfig,
  baseline: ScreenSharePerformanceBaseline,
): ScreenSharePerformanceState {
  return {
    config,
    baseline,
    ticksSeen: 1,
    bottleneckStreak: 0,
    recoveryActiveStreak: 0,
    recoveryIdleStreak: 0,
    smoothedActualFps: null,
    dismissed: false,
    warning: null,
  };
}

function updateWarningReference(
  existing: ScreenSharePerformanceWarning | null,
  sessionId: string,
  actualFps: number,
  targetFps: number,
  dismissed: boolean,
): ScreenSharePerformanceWarning {
  if (
    existing !== null
    && existing.sessionId === sessionId
    && existing.actualFps === actualFps
    && existing.targetFps === targetFps
    && existing.dismissed === dismissed
  ) {
    return existing;
  }
  return {
    sessionId,
    actualFps,
    targetFps,
    dismissed,
  };
}

export function advanceScreenSharePerformance(
  state: ScreenSharePerformanceState,
  snapshot: ScreenSharePerformanceSnapshot | null,
  observedAtMs?: number,
): ScreenSharePerformanceState {
  if (!snapshot || !snapshot.runtime) {
    return INITIAL_SCREEN_SHARE_PERFORMANCE_STATE;
  }

  const runtime = snapshot.runtime;
  const resolvedObservedAtMs =
    typeof observedAtMs === "number" && Number.isFinite(observedAtMs)
      ? observedAtMs
      : null;
  const nextConfig = extractConfig(snapshot, runtime);
  const nextBaseline = extractBaseline(runtime, resolvedObservedAtMs);

  if (
    !state.baseline
    || !configsMatch(state.config, nextConfig)
    || hasMonotonicReset(state.baseline, nextBaseline)
  ) {
    return resetForNewCapture(nextConfig, nextBaseline);
  }

  const previousBaseline = state.baseline;
  const nextTicksSeen = state.ticksSeen + 1;
  if (nextTicksSeen <= SCREEN_SHARE_PERF_WARMUP_TICKS) {
    return {
      ...state,
      baseline: nextBaseline,
      ticksSeen: nextTicksSeen,
    };
  }

  const targetFps = resolveTargetFps(runtime);
  if (!Number.isFinite(targetFps) || targetFps < SCREEN_SHARE_PERF_MIN_TARGET_FPS) {
    return {
      ...state,
      baseline: nextBaseline,
      ticksSeen: nextTicksSeen,
      bottleneckStreak: 0,
      recoveryActiveStreak: 0,
      recoveryIdleStreak: 0,
      smoothedActualFps: null,
      warning: null,
    };
  }

  const elapsedSeconds = resolveElapsedSeconds(previousBaseline, nextBaseline);
  const activeSourceFrames =
    previousBaseline.macosCompleteFrames !== null && nextBaseline.macosCompleteFrames !== null
      ? nextBaseline.macosCompleteFrames - previousBaseline.macosCompleteFrames
      : nextBaseline.captureArrivals - previousBaseline.captureArrivals;
  const activeSourceFps = activeSourceFrames / elapsedSeconds;
  const isActivelyMoving = activeSourceFps >= targetFps * SCREEN_SHARE_PERF_ACTIVE_MOTION_RATIO;

  const actualFps = Math.max(0, runtime.actual_fps_millihertz / 1_000);
  const localDropsDelta =
    (nextBaseline.ringFullDrops - previousBaseline.ringFullDrops)
    + (nextBaseline.surfaceStarvationDrops - previousBaseline.surfaceStarvationDrops)
    + (nextBaseline.cadenceBufferOverflowDrops - previousBaseline.cadenceBufferOverflowDrops)
    + (nextBaseline.droppedFrames - previousBaseline.droppedFrames);

  const submittedDelta = nextBaseline.framesSubmitted - previousBaseline.framesSubmitted;
  const encodeWorkDeltaUs =
    (nextBaseline.encodeSubmitTotalUs - previousBaseline.encodeSubmitTotalUs)
    + (nextBaseline.encoderPollTotalUs - previousBaseline.encoderPollTotalUs);
  const frameBudgetUs = 1_000_000 / targetFps;
  const isOverEncodeBudget =
    submittedDelta > 0
    && (encodeWorkDeltaUs / submittedDelta) >= frameBudgetUs * SCREEN_SHARE_PERF_ENCODE_BUDGET_RATIO;

  const isBottleneckedTick =
    isActivelyMoving
    && actualFps < targetFps * SCREEN_SHARE_PERF_SHORTFALL_RATIO
    && (localDropsDelta > 0 || isOverEncodeBudget);

  const isHealthyActiveTick =
    isActivelyMoving
    && localDropsDelta === 0
    && actualFps >= targetFps * SCREEN_SHARE_PERF_RECOVERY_RATIO;

  const isDropFreeIdleTick = !isActivelyMoving && localDropsDelta === 0;

  if (state.warning === null) {
    if (!isBottleneckedTick) {
      return {
        ...state,
        baseline: nextBaseline,
        ticksSeen: nextTicksSeen,
        bottleneckStreak: 0,
        recoveryActiveStreak: 0,
        recoveryIdleStreak: 0,
        smoothedActualFps: null,
      };
    }

    const nextStreak = state.bottleneckStreak + 1;
    const nextSmoothed =
      state.smoothedActualFps === null
        ? actualFps
        : (
          SCREEN_SHARE_PERF_FPS_EMA_ALPHA * actualFps
          + (1 - SCREEN_SHARE_PERF_FPS_EMA_ALPHA) * state.smoothedActualFps
        );

    if (nextStreak < SCREEN_SHARE_PERF_ACTIVATE_TICKS) {
      return {
        ...state,
        baseline: nextBaseline,
        ticksSeen: nextTicksSeen,
        bottleneckStreak: nextStreak,
        recoveryActiveStreak: 0,
        recoveryIdleStreak: 0,
        smoothedActualFps: nextSmoothed,
      };
    }

    return {
      ...state,
      baseline: nextBaseline,
      ticksSeen: nextTicksSeen,
      bottleneckStreak: nextStreak,
      recoveryActiveStreak: 0,
      recoveryIdleStreak: 0,
      smoothedActualFps: nextSmoothed,
      warning: updateWarningReference(
        null,
        nextConfig.sessionId,
        Math.round(nextSmoothed),
        Math.round(targetFps),
        state.dismissed,
      ),
    };
  }

  if (isBottleneckedTick) {
    const nextSmoothed =
      state.smoothedActualFps === null
        ? actualFps
        : (
          SCREEN_SHARE_PERF_FPS_EMA_ALPHA * actualFps
          + (1 - SCREEN_SHARE_PERF_FPS_EMA_ALPHA) * state.smoothedActualFps
        );
    const displayActualFps =
      Math.abs(nextSmoothed - state.warning.actualFps) >= SCREEN_SHARE_PERF_DISPLAY_FPS_DEADBAND
        ? Math.round(nextSmoothed)
        : state.warning.actualFps;

    return {
      ...state,
      baseline: nextBaseline,
      ticksSeen: nextTicksSeen,
      bottleneckStreak: state.bottleneckStreak + 1,
      recoveryActiveStreak: 0,
      recoveryIdleStreak: 0,
      smoothedActualFps: nextSmoothed,
      warning: updateWarningReference(
        state.warning,
        nextConfig.sessionId,
        displayActualFps,
        Math.round(targetFps),
        state.dismissed,
      ),
    };
  }

  if (isHealthyActiveTick) {
    const nextRecoveryActive = state.recoveryActiveStreak + 1;
    if (nextRecoveryActive >= SCREEN_SHARE_PERF_RECOVER_ACTIVE_TICKS) {
      return {
        ...state,
        baseline: nextBaseline,
        ticksSeen: nextTicksSeen,
        bottleneckStreak: 0,
        recoveryActiveStreak: 0,
        recoveryIdleStreak: 0,
        smoothedActualFps: null,
        warning: null,
      };
    }
    return {
      ...state,
      baseline: nextBaseline,
      ticksSeen: nextTicksSeen,
      recoveryActiveStreak: nextRecoveryActive,
      recoveryIdleStreak: 0,
    };
  }

  if (isDropFreeIdleTick) {
    const nextRecoveryIdle = state.recoveryIdleStreak + 1;
    if (nextRecoveryIdle >= SCREEN_SHARE_PERF_RECOVER_IDLE_TICKS) {
      return {
        ...state,
        baseline: nextBaseline,
        ticksSeen: nextTicksSeen,
        bottleneckStreak: 0,
        recoveryActiveStreak: 0,
        recoveryIdleStreak: 0,
        smoothedActualFps: null,
        warning: null,
      };
    }
    return {
      ...state,
      baseline: nextBaseline,
      ticksSeen: nextTicksSeen,
      recoveryActiveStreak: 0,
      recoveryIdleStreak: nextRecoveryIdle,
    };
  }

  return {
    ...state,
    baseline: nextBaseline,
    ticksSeen: nextTicksSeen,
    recoveryActiveStreak: 0,
    recoveryIdleStreak: 0,
  };
}

export function dismissScreenSharePerformanceWarningState(
  state: ScreenSharePerformanceState,
): ScreenSharePerformanceState {
  if (!state.warning || state.dismissed) {
    return state;
  }
  return {
    ...state,
    dismissed: true,
    warning: {
      ...state.warning,
      dismissed: true,
    },
  };
}
