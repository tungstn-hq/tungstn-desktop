import { describe, expect, it } from "vitest";
import type { VoipScreenShareRuntime } from "@/core/types";
import {
  INITIAL_SCREEN_SHARE_PERFORMANCE_STATE,
  SCREEN_SHARE_PERF_ACTIVATE_TICKS,
  SCREEN_SHARE_PERF_RECOVER_ACTIVE_TICKS,
  SCREEN_SHARE_PERF_RECOVER_IDLE_TICKS,
  SCREEN_SHARE_PERF_WARMUP_TICKS,
  advanceScreenSharePerformance,
  dismissScreenSharePerformanceWarningState,
  type ScreenSharePerformanceSnapshot,
  type ScreenSharePerformanceState,
} from "./screen-share-performance";

interface TickOverrides {
  sessionId?: string;
  generation?: number;
  revision?: number;
  width?: number;
  height?: number;
  targetFps?: number;
  effectiveFpsMillihertz?: number;
  actualFpsMillihertz?: number;
  encoder?: string;
  captureArrivals?: number;
  framesSubmitted?: number;
  outputsDelivered?: number;
  ringFullDrops?: number;
  surfaceStarvationDrops?: number;
  cadenceBufferOverflowDrops?: number;
  droppedFrames?: number;
  encodeSubmitTotalUs?: number;
  encoderPollTotalUs?: number;
  macos?: {
    elapsedUs: number;
    completeFrames: number;
    idleFrames: number;
  } | null;
}

function makeSnapshot(overrides: TickOverrides = {}): ScreenSharePerformanceSnapshot {
  const timing = { samples: 0, total_us: 0, max_us: 0, over_budget: 0 };
  const macosMetrics = overrides.macos
    ? {
      elapsed_us: overrides.macos.elapsedUs,
      complete_frames: overrides.macos.completeFrames,
      idle_frames: overrides.macos.idleFrames,
      blank_frames: 0,
      suspended_frames: 0,
      started_frames: 0,
      stopped_frames: 0,
      other_frames: 0,
      missing_image_frames: 0,
      encoder_pending_frames: 0,
      applied_fps_millihertz: overrides.effectiveFpsMillihertz ?? 60_000,
      capture_queue_depth: 5,
      unavailable_display_time_frames: 0,
      source_interval: timing,
      callback_interval: timing,
      display_to_callback: timing,
      capture_lock_wait: timing,
      capture_callback: timing,
      surface_transfer: timing,
      encode_submit: timing,
      encode_completion: timing,
    }
    : null;

  const runtime: VoipScreenShareRuntime = {
    acceleration: "hardware",
    actual_fps_millihertz: overrides.actualFpsMillihertz ?? 60_000,
    backend: macosMetrics ? "mac_screen_capture_kit" : "linux_portal_pipe_wire",
    codec: "h264",
    dropped_frames: overrides.droppedFrames ?? 0,
    effective_bitrate_bps: 20_000_000,
    effective_fps_millihertz: overrides.effectiveFpsMillihertz ?? 60_000,
    encoded_frames: overrides.outputsDelivered ?? 0,
    encoder: overrides.encoder ?? "nvenc-h264",
    fallback_reason: null,
    height: overrides.height ?? 2160,
    macos_metrics: macosMetrics,
    memory_path: macosMetrics ? "native_surface" : "hardware_zero_copy",
    pipeline_metrics: {
      admission_skips: 0,
      cadence_buffer_depth: 0,
      cadence_buffer_overflow_drops: overrides.cadenceBufferOverflowDrops ?? 0,
      cadence_frames_received: overrides.framesSubmitted ?? 0,
      cadence_rebuffer_events: 0,
      cadence_scheduler_missed_ticks: 0,
      cadence_ticks: overrides.framesSubmitted ?? 0,
      capture_arrivals: overrides.captureArrivals ?? 0,
      conversions_completed: overrides.framesSubmitted ?? 0,
      conversions_submitted: overrides.framesSubmitted ?? 0,
      deadline_lateness_max_us: 0,
      delivery_drops: 0,
      encode_submit_max_us: 0,
      encode_submit_total_us: overrides.encodeSubmitTotalUs ?? 0,
      encoder_poll_max_us: 0,
      encoder_poll_total_us: overrides.encoderPollTotalUs ?? 0,
      frames_forwarded: overrides.framesSubmitted ?? 0,
      frames_submitted: overrides.framesSubmitted ?? 0,
      outputs_delivered: overrides.outputsDelivered ?? 0,
      outputs_ready: overrides.outputsDelivered ?? 0,
      ring_full_drops: overrides.ringFullDrops ?? 0,
      static_suppression_ticks: 0,
      surface_starvation_drops: overrides.surfaceStarvationDrops ?? 0,
      ticks_without_frame: 0,
      vpp_fallbacks: 0,
    },
    requested_bitrate_bps: 20_000_000,
    requested_fps_millihertz: 60_000,
    target_fps: overrides.targetFps ?? 60,
    width: overrides.width ?? 3840,
  };

  return {
    session_id: overrides.sessionId ?? "session-1",
    generation: overrides.generation ?? 1,
    revision: overrides.revision ?? 1,
    runtime,
  };
}

class MetricDriver {
  state: ScreenSharePerformanceState = INITIAL_SCREEN_SHARE_PERFORMANCE_STATE;
  revision = 0;
  observedAtMs = 10_000;
  captureArrivals = 0;
  framesSubmitted = 0;
  outputsDelivered = 0;
  ringFullDrops = 0;
  surfaceStarvationDrops = 0;
  cadenceBufferOverflowDrops = 0;
  droppedFrames = 0;
  encodeSubmitTotalUs = 0;
  encoderPollTotalUs = 0;
  macosElapsedUs = 0;
  macosCompleteFrames = 0;
  macosIdleFrames = 0;

  step(delta: {
    elapsedMs?: number;
    actualFps?: number;
    arrivals?: number;
    submitted?: number;
    ringFullDrops?: number;
    surfaceStarvationDrops?: number;
    cadenceBufferOverflowDrops?: number;
    droppedFrames?: number;
    encodeSubmitUs?: number;
    encoderPollUs?: number;
    macosCompleteDelta?: number;
    macosIdleDelta?: number;
    macosElapsedUsDelta?: number;
    useMacos?: boolean;
    config?: Partial<
      Pick<
        TickOverrides,
        "sessionId" | "generation" | "width" | "height" | "targetFps" | "effectiveFpsMillihertz" | "encoder"
      >
    >;
  }): ScreenSharePerformanceState {
    this.revision += 1;
    this.observedAtMs += delta.elapsedMs ?? 1_000;
    this.captureArrivals += delta.arrivals ?? 0;
    this.framesSubmitted += delta.submitted ?? 0;
    this.outputsDelivered += delta.submitted ?? 0;
    this.ringFullDrops += delta.ringFullDrops ?? 0;
    this.surfaceStarvationDrops += delta.surfaceStarvationDrops ?? 0;
    this.cadenceBufferOverflowDrops += delta.cadenceBufferOverflowDrops ?? 0;
    this.droppedFrames += delta.droppedFrames ?? 0;
    this.encodeSubmitTotalUs += delta.encodeSubmitUs ?? 0;
    this.encoderPollTotalUs += delta.encoderPollUs ?? 0;
    if (delta.useMacos) {
      this.macosElapsedUs += delta.macosElapsedUsDelta ?? 1_000_000;
      this.macosCompleteFrames += delta.macosCompleteDelta ?? 0;
      this.macosIdleFrames += delta.macosIdleDelta ?? 0;
    }

    const snapshot = makeSnapshot({
      ...delta.config,
      revision: this.revision,
      actualFpsMillihertz: Math.round((delta.actualFps ?? 60) * 1_000),
      captureArrivals: this.captureArrivals,
      framesSubmitted: this.framesSubmitted,
      outputsDelivered: this.outputsDelivered,
      ringFullDrops: this.ringFullDrops,
      surfaceStarvationDrops: this.surfaceStarvationDrops,
      cadenceBufferOverflowDrops: this.cadenceBufferOverflowDrops,
      droppedFrames: this.droppedFrames,
      encodeSubmitTotalUs: this.encodeSubmitTotalUs,
      encoderPollTotalUs: this.encoderPollTotalUs,
      macos: delta.useMacos
        ? {
          elapsedUs: this.macosElapsedUs,
          completeFrames: this.macosCompleteFrames,
          idleFrames: this.macosIdleFrames,
        }
        : null,
    });

    this.state = advanceScreenSharePerformance(this.state, snapshot, this.observedAtMs);
    return this.state;
  }

  warmup(count = SCREEN_SHARE_PERF_WARMUP_TICKS, useMacos = false): void {
    for (let index = 0; index < count; index += 1) {
      this.step({
        actualFps: 60,
        arrivals: 60,
        submitted: 60,
        encodeSubmitUs: 60 * 8_000,
        useMacos,
        macosCompleteDelta: 60,
      });
    }
  }
}

describe("screen-share performance bottleneck detector", () => {
  it("ignores severe drops during the 3-tick cold-start warmup window", () => {
    const driver = new MetricDriver();
    for (let index = 0; index < SCREEN_SHARE_PERF_WARMUP_TICKS; index += 1) {
      driver.step({
        actualFps: 30,
        arrivals: 100,
        submitted: 30,
        ringFullDrops: 15,
        encodeSubmitUs: 30 * 25_000,
      });
      expect(driver.state.warning).toBeNull();
      expect(driver.state.bottleneckStreak).toBe(0);
    }

    // Even 3 more ticks after warmup still stay below the 4-tick activation threshold.
    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS - 1; index += 1) {
      driver.step({
        actualFps: 45,
        arrivals: 100,
        submitted: 45,
        ringFullDrops: 5,
      });
      expect(driver.state.warning).toBeNull();
    }

    // 4th consecutive bottlenecked post-warmup tick activates the warning.
    driver.step({
      actualFps: 45,
      arrivals: 100,
      submitted: 45,
      ringFullDrops: 5,
    });
    expect(driver.state.warning).toEqual({
      sessionId: "session-1",
      actualFps: 45,
      targetFps: 60,
      dismissed: false,
    });
  });

  it("never triggers on a static Linux/Windows desktop or 30fps video on a 60fps share", () => {
    const driver = new MetricDriver();
    driver.warmup();

    // Static desktop: 2 arrivals/s, 2 actual fps, even with occasional drop or slow encode.
    for (let index = 0; index < 10; index += 1) {
      driver.step({
        actualFps: 2,
        arrivals: 2,
        submitted: 2,
        ringFullDrops: 1,
        encodeSubmitUs: 2 * 20_000,
      });
      expect(driver.state.warning).toBeNull();
    }

    // 30fps source video on a 60fps share (arrivals=30 < 54 active threshold).
    for (let index = 0; index < 10; index += 1) {
      driver.step({
        actualFps: 30,
        arrivals: 30,
        submitted: 30,
        ringFullDrops: 1,
      });
      expect(driver.state.warning).toBeNull();
    }
  });

  it("uses macOS complete_frames and cumulative elapsed_us delta so static idle callbacks never trigger", () => {
    const driver = new MetricDriver();
    driver.warmup(SCREEN_SHARE_PERF_WARMUP_TICKS, true);

    // 60 capture_arrivals/s composed of 2 complete_frames + 58 idle_frames.
    for (let index = 0; index < 8; index += 1) {
      driver.step({
        useMacos: true,
        actualFps: 2,
        arrivals: 60,
        submitted: 2,
        surfaceStarvationDrops: 1,
        macosCompleteDelta: 2,
        macosIdleDelta: 58,
        macosElapsedUsDelta: 1_000_000,
      });
      expect(driver.state.warning).toBeNull();
    }

    // Active macOS full-motion bottleneck (60 complete_frames/s, 46 actual fps, surface drops).
    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      driver.step({
        useMacos: true,
        actualFps: 46,
        arrivals: 60,
        submitted: 46,
        surfaceStarvationDrops: 4,
        macosCompleteDelta: 60,
        macosIdleDelta: 0,
        macosElapsedUsDelta: 1_000_000,
      });
    }
    expect(driver.state.warning).toEqual({
      sessionId: "session-1",
      actualFps: 46,
      targetFps: 60,
      dismissed: false,
    });
  });

  it("never triggers when target FPS is below the 15 fps floor", () => {
    const driver = new MetricDriver();
    const lowTarget = { targetFps: 10, effectiveFpsMillihertz: 10_000 };
    for (let index = 0; index < 10; index += 1) {
      driver.step({
        config: lowTarget,
        actualFps: 5,
        arrivals: 10,
        submitted: 5,
        ringFullDrops: 3,
      });
      expect(driver.state.warning).toBeNull();
    }
  });

  it("triggers on surface starvation, cadence overflow, dropped_frames, or over-budget encode/poll work", () => {
    const pressureCases: Array<Parameters<MetricDriver["step"]>[0]> = [
      { actualFps: 48, arrivals: 100, submitted: 48, ringFullDrops: 2 },
      { actualFps: 48, arrivals: 100, submitted: 48, surfaceStarvationDrops: 2 },
      { actualFps: 48, arrivals: 100, submitted: 48, cadenceBufferOverflowDrops: 2 },
      { actualFps: 48, arrivals: 100, submitted: 48, droppedFrames: 2 },
      // Over-budget encode_submit_total_us (> 15.83 ms/frame at 60 fps) with zero drops.
      { actualFps: 48, arrivals: 100, submitted: 48, encodeSubmitUs: 48 * 17_000 },
      // Windows split: submit + poll exceeds 95% of 16.67 ms budget.
      {
        actualFps: 48,
        arrivals: 100,
        submitted: 48,
        encodeSubmitUs: 48 * 9_000,
        encoderPollUs: 48 * 8_000,
      },
    ];

    for (const tickDelta of pressureCases) {
      const driver = new MetricDriver();
      driver.warmup();
      for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS - 1; index += 1) {
        driver.step(tickDelta);
        expect(driver.state.warning).toBeNull();
      }
      driver.step(tickDelta);
      expect(driver.state.warning).toEqual({
        sessionId: "session-1",
        actualFps: 48,
        targetFps: 60,
        dismissed: false,
      });
    }
  });

  it("ignores a brief 3-second spike and resets the streak when a healthy tick arrives", () => {
    const driver = new MetricDriver();
    driver.warmup();

    for (let index = 0; index < 3; index += 1) {
      driver.step({ actualFps: 44, arrivals: 100, submitted: 44, ringFullDrops: 4 });
    }
    expect(driver.state.warning).toBeNull();

    // One healthy tick resets the streak.
    driver.step({ actualFps: 60, arrivals: 100, submitted: 60 });
    expect(driver.state.bottleneckStreak).toBe(0);

    // 3 more bottleneck ticks still do not activate.
    for (let index = 0; index < 3; index += 1) {
      driver.step({ actualFps: 44, arrivals: 100, submitted: 44, ringFullDrops: 4 });
    }
    expect(driver.state.warning).toBeNull();
  });

  it("smooths displayed FPS with a 0.75 deadband and keeps warning referentially stable", () => {
    const driver = new MetricDriver();
    driver.warmup();

    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      driver.step({ actualFps: 48, arrivals: 100, submitted: 48, ringFullDrops: 3 });
    }
    const firstWarning = driver.state.warning;
    expect(firstWarning).toEqual({
      sessionId: "session-1",
      actualFps: 48,
      targetFps: 60,
      dismissed: false,
    });

    // Small +-1 fps oscillation around 48 stays within deadband -> exact same object reference.
    driver.step({ actualFps: 47, arrivals: 100, submitted: 47, ringFullDrops: 3 });
    expect(driver.state.warning).toBe(firstWarning);
    driver.step({ actualFps: 49, arrivals: 100, submitted: 49, ringFullDrops: 3 });
    expect(driver.state.warning).toBe(firstWarning);

    // Sustained drop to 40 fps eventually crosses the deadband and updates cleanly.
    for (let index = 0; index < 4; index += 1) {
      driver.step({ actualFps: 40, arrivals: 100, submitted: 40, ringFullDrops: 5 });
    }
    expect(driver.state.warning).not.toBe(firstWarning);
    expect(driver.state.warning?.actualFps).toBeLessThanOrEqual(43);
  });

  it("auto-clears after 3 healthy active ticks without flashing recovered FPS first", () => {
    const driver = new MetricDriver();
    driver.warmup();

    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      driver.step({ actualFps: 47, arrivals: 100, submitted: 47, ringFullDrops: 3 });
    }
    const activeWarning = driver.state.warning;
    expect(activeWarning?.actualFps).toBe(47);

    // Ticks 1 and 2 of recovery preserve the exact warning reference and old 47 fps display.
    for (let index = 0; index < SCREEN_SHARE_PERF_RECOVER_ACTIVE_TICKS - 1; index += 1) {
      driver.step({ actualFps: 59, arrivals: 100, submitted: 59 });
      expect(driver.state.warning).toBe(activeWarning);
    }

    // 3rd consecutive healthy active tick clears the warning.
    driver.step({ actualFps: 59, arrivals: 100, submitted: 59 });
    expect(driver.state.warning).toBeNull();
  });

  it("auto-clears after 6 drop-free static/idle ticks without showing static 2 fps", () => {
    const driver = new MetricDriver();
    driver.warmup();

    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      driver.step({ actualFps: 48, arrivals: 100, submitted: 48, ringFullDrops: 3 });
    }
    const activeWarning = driver.state.warning;
    expect(activeWarning?.actualFps).toBe(48);

    for (let index = 0; index < SCREEN_SHARE_PERF_RECOVER_IDLE_TICKS - 1; index += 1) {
      driver.step({ actualFps: 2, arrivals: 2, submitted: 2 });
      expect(driver.state.warning).toBe(activeWarning);
    }

    driver.step({ actualFps: 2, arrivals: 2, submitted: 2 });
    expect(driver.state.warning).toBeNull();
  });

  it("preserves dismissal across recovery on the same config and resets on config or session change", () => {
    const driver = new MetricDriver();
    driver.warmup();

    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      driver.step({ actualFps: 47, arrivals: 100, submitted: 47, ringFullDrops: 3 });
    }
    driver.state = dismissScreenSharePerformanceWarningState(driver.state);
    expect(driver.state.dismissed).toBe(true);
    expect(driver.state.warning?.dismissed).toBe(true);

    // Temporary active recovery clears the warning while keeping dismissal for this config.
    for (let index = 0; index < SCREEN_SHARE_PERF_RECOVER_ACTIVE_TICKS; index += 1) {
      driver.step({ actualFps: 60, arrivals: 100, submitted: 60 });
    }
    expect(driver.state.warning).toBeNull();
    expect(driver.state.dismissed).toBe(true);

    // Re-entering a bottleneck on the same share config keeps dismissed=true.
    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      driver.step({ actualFps: 47, arrivals: 100, submitted: 47, ringFullDrops: 3 });
    }
    expect(driver.state.warning?.dismissed).toBe(true);

    // Changing resolution resets dismissal and warmup cleanly.
    driver.step({
      config: { width: 2560, height: 1440 },
      actualFps: 47,
      arrivals: 100,
      submitted: 47,
      ringFullDrops: 3,
    });
    expect(driver.state.dismissed).toBe(false);
    expect(driver.state.warning).toBeNull();
    expect(driver.state.ticksSeen).toBe(1);

    // After warmup + 4 bottleneck ticks on the new config, warning surfaces undismissed.
    driver.step({ config: { width: 2560, height: 1440 }, actualFps: 60, arrivals: 100, submitted: 60 });
    driver.step({ config: { width: 2560, height: 1440 }, actualFps: 60, arrivals: 100, submitted: 60 });
    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      driver.step({
        config: { width: 2560, height: 1440 },
        actualFps: 45,
        arrivals: 100,
        submitted: 45,
        ringFullDrops: 3,
      });
    }
    expect(driver.state.warning).toEqual({
      sessionId: "session-1",
      actualFps: 45,
      targetFps: 60,
      dismissed: false,
    });

    // Stopping screen share (runtime: null) resets completely to initial singleton.
    const cleared = advanceScreenSharePerformance(
      driver.state,
      { session_id: "session-1", generation: 1, revision: driver.revision + 1, runtime: null },
      driver.observedAtMs + 1_000,
    );
    expect(cleared).toBe(INITIAL_SCREEN_SHARE_PERFORMANCE_STATE);
  });

  it("resets warmup and streaks cleanly when monotonic counters decrease", () => {
    const driver = new MetricDriver();
    driver.warmup();
    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      driver.step({ actualFps: 45, arrivals: 100, submitted: 45, ringFullDrops: 3 });
    }
    expect(driver.state.warning).not.toBeNull();

    // Simulate worker counter restart with lower capture_arrivals.
    const resetSnapshot = makeSnapshot({
      revision: driver.revision + 1,
      actualFpsMillihertz: 45_000,
      captureArrivals: 10,
      framesSubmitted: 10,
      outputsDelivered: 10,
      ringFullDrops: 0,
      encodeSubmitTotalUs: 0,
    });
    const next = advanceScreenSharePerformance(driver.state, resetSnapshot, driver.observedAtMs + 1_000);
    expect(next.warning).toBeNull();
    expect(next.ticksSeen).toBe(1);
    expect(next.bottleneckStreak).toBe(0);
  });

  it("handles coalesced 2s ticks, 5ms IPC bursts, and 30s sleep gaps safely via observedAtMs", () => {
    // 2s coalesced tick: 120 arrivals over 2s = 60 fps active -> triggers properly.
    const coalesced = new MetricDriver();
    coalesced.warmup();
    for (let index = 0; index < SCREEN_SHARE_PERF_ACTIVATE_TICKS; index += 1) {
      coalesced.step({
        elapsedMs: 2_000,
        actualFps: 45,
        arrivals: 120,
        submitted: 90,
        ringFullDrops: 4,
      });
    }
    expect(coalesced.state.warning?.actualFps).toBe(45);

    // 5ms IPC burst with only 3 static arrivals falls back to 1s (3 fps, not 600 fps!).
    const burst = new MetricDriver();
    burst.warmup();
    for (let index = 0; index < 8; index += 1) {
      burst.step({
        elapsedMs: 5,
        actualFps: 3,
        arrivals: 3,
        submitted: 3,
        ringFullDrops: 1,
      });
      expect(burst.state.warning).toBeNull();
    }

    // 30s sleep gap with 60 arrivals = 2 fps average -> treated as non-active, no false positive.
    const sleep = new MetricDriver();
    sleep.warmup();
    sleep.step({
      elapsedMs: 30_000,
      actualFps: 40,
      arrivals: 60,
      submitted: 40,
      ringFullDrops: 5,
    });
    expect(sleep.state.bottleneckStreak).toBe(0);
    expect(sleep.state.warning).toBeNull();
  });
});
