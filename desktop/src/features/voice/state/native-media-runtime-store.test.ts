import { beforeEach, describe, expect, it } from "vitest";
import type { VoipScreenShareRuntime } from "@/core/types";
import { INITIAL_SCREEN_SHARE_PERFORMANCE_STATE } from "../model/screen-share-performance";
import { useVoiceStore } from "./voice-store";
import {
  selectNativeParticipantSpeaking,
  selectScreenSharePerformanceBottleneck,
  selectScreenSharePerformanceWarning,
  selectScreenShareRuntime,
  useNativeMediaRuntimeStore,
} from "./native-media-runtime-store";

function runtime(encodedFrames: number): VoipScreenShareRuntime {
  return {
    acceleration: "hardware",
    actual_fps_millihertz: 60_000,
    backend: "linux_portal_pipe_wire",
    codec: "av1",
    dropped_frames: 0,
    effective_bitrate_bps: 4_000_000,
    effective_fps_millihertz: 60_000,
    encoded_frames: encodedFrames,
    encoder: "vaapi",
    fallback_reason: null,
    height: 1080,
    macos_metrics: null,
    memory_path: "hardware_zero_copy",
    pipeline_metrics: {
      admission_skips: 0,
      cadence_buffer_depth: 0,
      cadence_buffer_overflow_drops: 0,
      cadence_frames_received: encodedFrames,
      cadence_rebuffer_events: 0,
      cadence_scheduler_missed_ticks: 0,
      cadence_ticks: encodedFrames,
      capture_arrivals: encodedFrames,
      conversions_completed: encodedFrames,
      conversions_submitted: encodedFrames,
      deadline_lateness_max_us: 0,
      delivery_drops: 0,
      encode_submit_max_us: 0,
      encode_submit_total_us: 0,
      encoder_poll_max_us: 0,
      encoder_poll_total_us: 0,
      frames_forwarded: encodedFrames,
      frames_submitted: encodedFrames,
      outputs_delivered: encodedFrames,
      outputs_ready: encodedFrames,
      ring_full_drops: 0,
      static_suppression_ticks: 0,
      surface_starvation_drops: 0,
      ticks_without_frame: 0,
      vpp_fallbacks: 0,
    },
    requested_bitrate_bps: 4_000_000,
    requested_fps_millihertz: 60_000,
    target_fps: 60,
    width: 1920,
  };
}

describe("native media runtime store", () => {
  beforeEach(() => {
    useNativeMediaRuntimeStore.setState({
      activeSessionId: null,
      activeSpeakers: null,
      screenShare: null,
      screenSharePerformance: INITIAL_SCREEN_SHARE_PERFORMANCE_STATE,
    });
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });
  });

  it("retains macOS diagnostics without conflating idle callbacks with FPS and clears them on stop", () => {
    const timing = { samples: 2, total_us: 600, max_us: 400, over_budget: 0 };
    const current: VoipScreenShareRuntime = {
      ...runtime(2),
      backend: "mac_screen_capture_kit",
      memory_path: "native_surface",
      codec: "h264",
      encoder: "videotoolbox-test",
      actual_fps_millihertz: 2_000,
      macos_metrics: {
        elapsed_us: 1_000_000,
        complete_frames: 2,
        idle_frames: 58,
        blank_frames: 0,
        suspended_frames: 0,
        started_frames: 0,
        stopped_frames: 0,
        other_frames: 0,
        missing_image_frames: 0,
        encoder_pending_frames: 0,
        applied_fps_millihertz: 60_000,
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
      },
    };
    const joinState = useVoiceStore.getState().joinState;
    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: "session-macos",
      generation: 1,
      revision: 1,
      runtime: current,
      active_speakers: [],
    });
    expect(selectScreenShareRuntime(useNativeMediaRuntimeStore.getState(), "session-macos")).toBe(current);
    expect(useVoiceStore.getState().joinState).toBe(joinState);
    useNativeMediaRuntimeStore.getState().clearSession("session-macos");
    expect(useNativeMediaRuntimeStore.getState().screenShare).toBeNull();
  });

  it("orders runtime updates without touching structural voice state", () => {
    const joinState = useVoiceStore.getState().joinState;
    const current = runtime(120);

    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: "session-1",
      generation: 1,
      revision: 4,
      runtime: current,
      active_speakers: ["alice"],
    });

    expect(useVoiceStore.getState().joinState).toBe(joinState);
    expect(selectScreenShareRuntime(
      useNativeMediaRuntimeStore.getState(),
      "session-1",
    )).toBe(current);
    expect(selectScreenShareRuntime(
      useNativeMediaRuntimeStore.getState(),
      "another-session",
    )).toBeNull();
    expect(selectNativeParticipantSpeaking(
      useNativeMediaRuntimeStore.getState(),
      "session-1",
      "alice",
    )).toBe(true);
  });

  it("rejects stale revisions and accepts a newer generation", () => {
    const newest = runtime(240);
    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: "session-1",
      generation: 2,
      revision: 8,
      runtime: newest,
      active_speakers: [],
    });
    useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1",
      generation: 2,
      revision: 7,
      runtime: runtime(180),
    });

    expect(useNativeMediaRuntimeStore.getState().screenShare?.runtime).toBe(newest);

    const restarted = runtime(1);
    useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1",
      generation: 3,
      revision: 1,
      runtime: restarted,
    });
    expect(useNativeMediaRuntimeStore.getState().screenShare?.runtime).toBe(restarted);
  });

  it("rejects delayed updates from a different session", () => {
    const current = runtime(120);
    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: "session-2",
      generation: 1,
      revision: 4,
      runtime: current,
      active_speakers: [],
    });

    useNativeMediaRuntimeStore.getState().applyScreenShareRuntime({
      session_id: "session-1",
      generation: 9,
      revision: 99,
      runtime: runtime(999),
    });

    expect(useNativeMediaRuntimeStore.getState().activeSessionId).toBe("session-2");
    expect(useNativeMediaRuntimeStore.getState().screenShare?.runtime).toBe(current);
  });

  it("orders active-speaker updates independently from screen-share telemetry", () => {
    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: "session-1",
      generation: 1,
      revision: 10,
      runtime: null,
      active_speakers: [],
    });

    useNativeMediaRuntimeStore.getState().applyActiveSpeakers({
      session_id: "session-1",
      generation: 1,
      revision: 12,
      active_speakers: ["alice"],
    });
    useNativeMediaRuntimeStore.getState().applyActiveSpeakers({
      session_id: "session-1",
      generation: 1,
      revision: 11,
      active_speakers: [],
    });

    expect(selectNativeParticipantSpeaking(
      useNativeMediaRuntimeStore.getState(),
      "session-1",
      "alice",
    )).toBe(true);
    expect(useNativeMediaRuntimeStore.getState().screenShare?.revision).toBe(10);
  });

  it("tracks sustained screen-share bottlenecks with referential stability and dismissal", () => {
    const store = useNativeMediaRuntimeStore.getState();
    let arrivals = 0;
    let submitted = 0;
    let drops = 0;
    let revision = 1;

    const makeSample = (actualFps: number, arrivalDelta: number, dropDelta: number): VoipScreenShareRuntime => {
      arrivals += arrivalDelta;
      submitted += actualFps;
      drops += dropDelta;
      const base = runtime(submitted);
      return {
        ...base,
        actual_fps_millihertz: actualFps * 1_000,
        pipeline_metrics: {
          ...base.pipeline_metrics,
          capture_arrivals: arrivals,
          frames_submitted: submitted,
          outputs_delivered: submitted,
          ring_full_drops: drops,
        },
      };
    };

    store.activateSession({
      session_id: "session-1",
      generation: 1,
      revision,
      runtime: makeSample(60, 60, 0),
      active_speakers: [],
    });

    // Warmup + normal ticks keep selectors strictly null.
    for (let index = 0; index < 3; index += 1) {
      revision += 1;
      store.applyScreenShareRuntime({
        session_id: "session-1",
        generation: 1,
        revision,
        runtime: makeSample(60, 60, 0),
      });
      expect(selectScreenSharePerformanceWarning(useNativeMediaRuntimeStore.getState(), "session-1")).toBeNull();
      expect(selectScreenSharePerformanceBottleneck(useNativeMediaRuntimeStore.getState(), "session-1")).toBeNull();
    }

    // 4 consecutive bottlenecked ticks surface the warning.
    for (let index = 0; index < 4; index += 1) {
      revision += 1;
      store.applyScreenShareRuntime({
        session_id: "session-1",
        generation: 1,
        revision,
        runtime: makeSample(47, 100, 3),
      });
    }

    const firstWarning = selectScreenSharePerformanceWarning(
      useNativeMediaRuntimeStore.getState(),
      "session-1",
    );
    expect(firstWarning).toEqual({
      sessionId: "session-1",
      actualFps: 47,
      targetFps: 60,
      dismissed: false,
    });

    // Another steady bottleneck tick keeps the exact warning object reference.
    revision += 1;
    store.applyScreenShareRuntime({
      session_id: "session-1",
      generation: 1,
      revision,
      runtime: makeSample(47, 100, 3),
    });
    expect(
      selectScreenSharePerformanceWarning(useNativeMediaRuntimeStore.getState(), "session-1"),
    ).toBe(firstWarning);

    // Dismissing hides the active warning selector while keeping the passive bottleneck summary.
    useNativeMediaRuntimeStore.getState().dismissScreenSharePerformanceWarning();
    expect(
      selectScreenSharePerformanceWarning(useNativeMediaRuntimeStore.getState(), "session-1"),
    ).toBeNull();
    expect(
      selectScreenSharePerformanceBottleneck(useNativeMediaRuntimeStore.getState(), "session-1"),
    ).toEqual({
      sessionId: "session-1",
      actualFps: 47,
      targetFps: 60,
      dismissed: true,
    });

    // Clearing the session resets performance tracking completely.
    useNativeMediaRuntimeStore.getState().clearSession("session-1");
    expect(
      selectScreenSharePerformanceBottleneck(useNativeMediaRuntimeStore.getState(), "session-1"),
    ).toBeNull();
  });
});
