import { describe, expect, it } from "vitest";
import {
  formatBitrate,
  formatBuffer,
  formatCaptureResolution,
  formatCodec,
  formatFps,
  formatImplementationDetails,
  formatPacing,
  formatTransportResolution,
  formatViewportResolution,
  framePacingSnapshot,
} from "./video-stats-format";
import { recordFramePacingInterval } from "./video-frame-pacing";
import type {
  ExtendedRtpStats,
  PreviousRtpSample,
  VideoFramePacingState,
} from "./video-stats-types";

describe("video stats formatting", () => {
  it("distinguishes measured decoder acceleration from an unavailable measurement", () => {
    expect(formatImplementationDetails(false, "VideoToolbox", true)).toBe(
      "dec: VideoToolbox (hardware)",
    );
    expect(formatImplementationDetails(false, "VideoToolbox", false)).toBe(
      "dec: VideoToolbox (software)",
    );
    expect(formatImplementationDetails(false, "VideoToolbox", undefined)).toBe(
      "dec: VideoToolbox (acceleration unknown)",
    );
    expect(formatImplementationDetails(false, undefined, undefined)).toBe("dec: --");
    expect(formatImplementationDetails(true, "external", undefined)).toBe("enc: external");
  });

  it("formats codec labels from codec stats", () => {
    expect(formatCodec({ id: "codec", timestamp: 0, type: "codec", mimeType: "video/VP9", payloadType: 98 })).toBe(
      "VP9 (98)",
    );
    expect(formatCodec(undefined, { id: "rtp", timestamp: 0, type: "inbound-rtp", mimeType: "video/H264" })).toBe(
      "H264",
    );
  });

  it("formats bitrate deltas from RTP byte counters", () => {
    const previous: PreviousRtpSample = {
      id: "rtp",
      type: "inbound-rtp",
      ssrc: null,
      bytes: 1_000,
      frames: null,
      frameCounter: null,
      keyframes: null,
      qpSum: null,
      receiverId: null,
      jitterBufferDelay: null,
      jitterBufferTargetDelay: null,
      jitterBufferMinimumDelay: null,
      jitterBufferEmittedCount: null,
      totalInterFrameDelay: null,
      timestamp: 1_000,
    };
    const next: ExtendedRtpStats = {
      id: "rtp",
      timestamp: 2_000,
      type: "inbound-rtp",
      bytesReceived: 501_000,
    };

    expect(formatBitrate(next, previous)).toBe("4.00 Mbps");
  });

  it("formats jitter-buffer interval deltas and the configured floor", () => {
    const previous = previousJitterSample({
      jitterBufferDelay: 10,
      jitterBufferTargetDelay: 15,
      jitterBufferMinimumDelay: 8,
      jitterBufferEmittedCount: 100,
    });
    const stats: ExtendedRtpStats = {
      id: "rtp",
      timestamp: 2_000,
      type: "inbound-rtp",
      receiverId: "receiver-1",
      jitterBufferDelay: 11.2,
      jitterBufferTargetDelay: 16.5,
      jitterBufferMinimumDelay: 8.9,
      jitterBufferEmittedCount: 110,
      configuredJitterBufferMinimumDelay: 0.15,
      jitterBufferMinimumDelayState: "requested",
    };

    expect(formatBuffer(stats, previous)).toBe(
      "actual 120.0ms / target 150.0ms / net min 90.0ms / floor 150.0ms requested confirmed",
    );
  });

  it("does not mix jitter counters across reset or receiver replacement", () => {
    const previous = previousJitterSample({
      jitterBufferDelay: 10,
      jitterBufferTargetDelay: 15,
      jitterBufferMinimumDelay: 8,
      jitterBufferEmittedCount: 100,
    });
    const reset: ExtendedRtpStats = {
      id: "rtp",
      timestamp: 2_000,
      type: "inbound-rtp",
      receiverId: "receiver-1",
      jitterBufferDelay: 1,
      jitterBufferTargetDelay: 1.5,
      jitterBufferMinimumDelay: 0.8,
      jitterBufferEmittedCount: 10,
    };
    const replacement = { ...reset, receiverId: "receiver-2" };

    expect(formatBuffer(reset, previous)).toContain("actual -- / target -- / net min --");
    expect(formatBuffer(replacement, previous)).toContain("actual -- / target -- / net min --");
  });

  it("keeps missing and zero-emission jitter counters unavailable", () => {
    const empty: ExtendedRtpStats = {
      id: "rtp",
      timestamp: 2_000,
      type: "inbound-rtp",
      receiverId: "receiver-1",
      jitterBufferEmittedCount: 0,
    };
    expect(formatBuffer(empty, previousJitterSample({}))).toBe(
      "actual -- / target -- / net min --",
    );
  });

  it("combines stream FPS with rendered frame pacing", () => {
    const pacing = framePacingSnapshot({
      intervalCursor: 0,
      lastPresentationTime: null,
      lastPresentedFrames: null,
      intervals: [16, 17, 17],
      processingDurationCursor: 0,
      processingDurations: [2, 4],
    });

    expect(formatFps({ id: "rtp", timestamp: 0, type: "inbound-rtp", framesPerSecond: 30 }, pacing)).toBe(
      "30 reported / 60.0 render",
    );
    expect(formatPacing(null, pacing)).toContain("16.7ms avg");
    expect(formatPacing(null, pacing)).toContain("16.0–17.0ms p5–p95");
    expect(formatPacing(null, pacing)).toContain("3.0ms proc");
  });

  it("does not hide mixed-refresh presentation cadence behind its average", () => {
    const pacing = framePacingSnapshot({
      intervalCursor: 0,
      lastPresentationTime: null,
      lastPresentedFrames: null,
      intervals: [13.9, 20.9, 13.9, 20.9, 13.9],
      processingDurationCursor: 0,
      processingDurations: [],
    });

    expect(pacing.avgIntervalMs).toBeCloseTo(16.7, 1);
    expect(formatPacing(null, pacing)).toContain("13.9–20.9ms p5–p95");
  });

  it("records frame pacing in a fixed circular window", () => {
    const state: VideoFramePacingState = {
      intervalCursor: 0,
      intervals: [],
      lastPresentationTime: null,
      lastPresentedFrames: null,
      processingDurationCursor: 0,
      processingDurations: [],
    };

    for (let interval = 1; interval <= 130; interval += 1) {
      recordFramePacingInterval(state, interval);
    }

    expect(state.intervals).toHaveLength(120);
    expect(framePacingSnapshot(state).avgIntervalMs).toBe(70.5);
  });

  it("keeps transported and rendered resolutions distinct", () => {
    const stats: ExtendedRtpStats = {
      id: "rtp",
      timestamp: 0,
      type: "outbound-rtp",
      frameWidth: 1920,
      frameHeight: 1080,
    };
    const videoEl = {
      getBoundingClientRect: () => ({
        width: 593.4,
        height: 789.6,
      }),
    } as HTMLVideoElement;

    expect(formatTransportResolution(stats)).toBe("1920x1080");
    expect(
      formatCaptureResolution({ width: 3840, height: 2160 }),
    ).toBe("3840x2160");
    expect(formatViewportResolution(videoEl)).toBe("593x790");
    expect(formatTransportResolution(null)).toBe("--");
  });
});

function previousJitterSample(
  values: Partial<PreviousRtpSample>,
): PreviousRtpSample {
  return {
    id: "rtp",
    type: "inbound-rtp",
    ssrc: null,
    bytes: null,
    frames: null,
    frameCounter: null,
    keyframes: null,
    qpSum: null,
    receiverId: "receiver-1",
    jitterBufferDelay: null,
    jitterBufferTargetDelay: null,
    jitterBufferMinimumDelay: null,
    jitterBufferEmittedCount: null,
    totalInterFrameDelay: null,
    timestamp: 1_000,
    ...values,
  };
}
