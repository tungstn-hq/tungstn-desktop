import { describe, expect, it } from "vitest";
import { formatFps } from "./video-stats-fps";
import { buildPreviousRtpSample } from "./video-stats-samples";
import type { ExtendedRtpStats, VideoFramePacingSnapshot } from "./video-stats-types";

const pacing: VideoFramePacingSnapshot = {
  fps: 60,
  avgIntervalMs: 1_000 / 60,
  intervalP05Ms: null,
  intervalP95Ms: null,
  jitterMs: null,
  processingMs: null,
};

function sample(values: Partial<ExtendedRtpStats> = {}): ExtendedRtpStats {
  return {
    id: "rtp-1",
    type: "outbound-rtp",
    ssrc: 1,
    timestamp: 1_000,
    framesEncoded: 1_000,
    framesPerSecond: 59,
    ...values,
  };
}

describe("video FPS measurements", () => {
  it.each([
    [60, 1_000, "60.0"],
    [60, 1_001, "59.9"],
    [120, 2_002, "59.9"],
    [30, 1_000, "30.0"],
    [0, 1_000, "0.0"],
  ])("measures %i frames over %i ms despite a reported 59 fps", (frames, elapsed, expected) => {
    const previous = buildPreviousRtpSample(sample());
    const next = sample({ framesEncoded: 1_000 + frames, timestamp: 1_000 + elapsed });

    expect(formatFps(next, pacing, previous)).toBe(`${expected} / 60.0 render`);
  });

  it("keeps decoded FPS separate from received frames and presentation cadence", () => {
    const previous = sample({
      type: "inbound-rtp",
      framesEncoded: undefined,
      framesDecoded: 1_000,
      framesReceived: 1_000,
    });
    const next = { ...previous, timestamp: 2_000, framesDecoded: 1_030, framesReceived: 1_060 };

    expect(formatFps(next, pacing, buildPreviousRtpSample(previous))).toBe("30.0 / 60.0 render");
  });

  it("uses the sent counter when the encoded counter is unavailable", () => {
    const previous = sample({ framesEncoded: undefined, framesSent: 1_000 });
    const next = { ...previous, timestamp: 2_000, framesSent: 1_060 };

    expect(formatFps(next, pacing, buildPreviousRtpSample(previous))).toBe("60.0 / 60.0 render");
  });

  const discontinuities: [string, Partial<ExtendedRtpStats>][] = [
    ["RTP replacement", { id: "rtp-2" }],
    ["SSRC replacement", { ssrc: 2 }],
    ["receiver replacement", { receiverId: "receiver-2" }],
    ["direction change", { type: "inbound-rtp" }],
    ["counter reset", { framesEncoded: 1 }],
    ["counter replacement", { framesEncoded: undefined, framesSent: 4_000 }],
    ["duplicate timestamp", { timestamp: 1_000 }],
    ["backward clock", { timestamp: 999 }],
    ["invalid timestamp", { timestamp: Number.NaN }],
    ["invalid counter", { framesEncoded: Number.NaN }],
  ];

  it.each(discontinuities)("labels the reported fallback after %s", (_name, changes) => {
    const previous = buildPreviousRtpSample(sample());
    const next = sample({ timestamp: 2_000, framesEncoded: 2_000, ...changes });

    expect(formatFps(next, pacing, previous)).toBe("59 reported / 60.0 render");
  });

  it("labels first-sample estimates without implying fractional precision", () => {
    expect(formatFps(sample(), pacing)).toBe("59 reported / 60.0 render");
    expect(formatFps(sample({ framesPerSecond: 59.5 }), pacing)).toBe("59.5 reported / 60.0 render");
    expect(formatFps(sample({ framesPerSecond: 0 }), pacing)).toBe("0 reported / 60.0 render");
  });

  it("keeps missing and invalid values unavailable", () => {
    expect(formatFps(sample({ framesPerSecond: undefined }), pacing)).toBe("60.0 render");
    expect(formatFps(sample({ framesPerSecond: Number.NaN }), pacing)).toBe("60.0 render");
    expect(formatFps(null, { ...pacing, fps: null })).toBe("--");
  });
});
