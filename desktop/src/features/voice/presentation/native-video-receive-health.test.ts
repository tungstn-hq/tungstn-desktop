import { describe, expect, it } from "vitest";
import type { VoipVideoStreamStats } from "@/core/types";
import { NativeVideoReceiveHealth } from "./native-video-receive-health";

// Only the native receive fields read by the watchdog are relevant to these traces.
function sample(frames: number, override: Partial<VoipVideoStreamStats> = {}): VoipVideoStreamStats {
  return {
    receiver_id: "receiver-1", ssrc: 1, frames_received: frames, frames_decoded: frames,
    ...override,
  } as VoipVideoStreamStats;
}

describe("native receive activity watchdog", () => {
  it("shows a failure after five seconds of complete frames without presentation and clears on recovery", () => {
    const health = new NativeVideoReceiveHealth();
    for (let second = 0; second < 5; second++) {
      expect(health.sample(sample(second + 1), second * 1_000)).toBeNull();
    }
    expect(health.sample(sample(6), 5_000)).toBe("presentation");
    health.presented(5_010);
    expect(health.sample(sample(7), 6_000)).toBeNull();
  });

  it("does not arm on packet traffic, idle/static sources, or an old decoded-frame count", () => {
    const health = new NativeVideoReceiveHealth();
    health.presented(0);
    for (let second = 0; second < 30; second++) {
      expect(health.sample(sample(1, { packets: second * 100 }), second * 1_000)).toBeNull();
    }
    // A rare static-source update must not join an obsolete stall window.
    expect(health.sample(sample(2), 30_000)).toBeNull();
    health.presented(30_010);
    expect(health.sample(sample(2), 36_000)).toBeNull();
  });

  it("detects a lost first static frame without requiring the source to animate", () => {
    const health = new NativeVideoReceiveHealth();
    expect(health.sample(sample(1), 0)).toBeNull();
    expect(health.sample(sample(1), 5_000)).toBe("presentation");
    health.presented(5_010);
    expect(health.sample(sample(1), 50_000)).toBeNull();
  });

  it("keeps a continuously presented stream healthy and starts a fresh window on receiver replacement", () => {
    const health = new NativeVideoReceiveHealth();
    for (let second = 0; second < 20; second++) {
      health.presented(second * 1_000);
      expect(health.sample(sample(second + 1), second * 1_000 + 50)).toBeNull();
    }
    expect(health.sample(sample(100, { receiver_id: "receiver-2" }), 30_000)).toBeNull();
  });

  it("detects a missing first frame when replacement counters start below the previous receiver", () => {
    const health = new NativeVideoReceiveHealth();
    health.sample(sample(100), 0);
    health.presented(10);
    const replacement = sample(1, { receiver_id: "receiver-2" });
    expect(health.sample(replacement, 2_000)).toBeNull();
    expect(health.sample(replacement, 7_000)).toBe("presentation");
  });

  it.each([
    ["import", { presentation: { import_failures: 1, failure: "import_failed" } }],
    ["decode", { decoder: { failed: true } }],
    ["waiting_for_keyframe", { decoder: { waiting_for_keyframe: true } }],
    ["preparation", { presentation: { failure: "preparation_failed" } }],
  ] as const)("uses observed %s evidence", (expected, native) => {
    const health = new NativeVideoReceiveHealth();
    let failure = null;
    for (let second = 0; second <= 5; second++) {
      failure = health.sample(sample(second + 1, {
        native_receive: native as VoipVideoStreamStats["native_receive"],
      }), second * 1_000);
    }
    expect(failure).toBe(expected);
  });
});
