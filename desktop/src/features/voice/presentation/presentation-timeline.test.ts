import { describe, expect, it, vi } from "vitest";
import type { NativePresentedVideoFrame } from "./native-video-frames";
import { PresentationTimeline } from "./presentation-timeline";

function frame(
  renderDeadlineMs: number,
  epoch = "1",
  frameId = String(renderDeadlineMs),
): NativePresentedVideoFrame {
  return {
    deadlineFallback: false,
    decodeOutputMonotonicUs: 10_000,
    decodeOutputEpochUs: 1_700_000_000_000_000,
    decodeOutputWebrtcClockUs: renderDeadlineMs * 1_000 - 10_000,
    electronDeliveryMeasurementUnavailable: false,
    electronDeliveryUs: 1_000,
    electronImportUs: 500,
    electronQueueWaitUs: 250,
    frame: { close: vi.fn(), timestamp: renderDeadlineMs * 1_000 } as unknown as VideoFrame,
    frameId,
    nativeBridgeElapsedUs: 1_000,
    preparationDurationUs: 0,
    preparationPath: "direct",
    presentationEpoch: epoch,
    rendererArrivalMs: renderDeadlineMs - 10,
    renderDeadlineMs,
    renderDeadlineEpochUs: 1_700_000_000_000_000 + renderDeadlineMs * 1_000,
    remainingRenderLeadUs: 10_000,
    renderLeadUs: 12_000,
    rotationDegrees: 0,
    sourcePixelFormat: 0x3432_3076,
    surfacePixelFormat: 0x3432_3076,
    trackId: "TR_screen",
    webrtcRenderDeadlineUs: renderDeadlineMs * 1_000,
    zeroCpuReadback: true,
  };
}

describe("PresentationTimeline", () => {
  it("uses WebRTC's translated deadline without adding a fixed delay", () => {
    const timeline = new PresentationTimeline();
    const first = frame(500);
    timeline.push(first);

    expect(timeline.takeDue(499)).toBeNull();
    expect(timeline.takeDue(500)).toBe(first);
  });

  it("presents each due frame once", () => {
    const timeline = new PresentationTimeline();
    const first = frame(100);
    const second = frame(116.667);
    timeline.push(first);
    timeline.push(second);

    expect(timeline.takeDue(99)).toBeNull();
    expect(timeline.takeDue(100)).toBe(first);
    expect(timeline.takeDue(116)).toBeNull();
    expect(timeline.takeDue(117)).toBe(second);
    expect(timeline.takeDue(200)).toBeNull();
  });

  it("dequeues the oldest frame for a separately paced display clock", () => {
    const onDue = vi.fn();
    const timeline = new PresentationTimeline(3, { onDue });
    const first = frame(100);
    const second = frame(116.667);
    timeline.push(first);
    timeline.push(second);

    expect(timeline.takeNext()).toBe(first);
    expect(timeline.takeNext()).toBe(second);
    expect(timeline.takeNext()).toBeNull();
    expect(onDue).toHaveBeenCalledTimes(2);
  });

  it("bounds display-clock latency by discarding excess queued history", () => {
    const onSuperseded = vi.fn();
    const timeline = new PresentationTimeline(6, { onSuperseded });
    const stale = frame(100, "1", "stale");
    timeline.push(stale);
    timeline.push(frame(116, "1", "1"));
    timeline.push(frame(133, "1", "2"));
    timeline.push(frame(150, "1", "3"));

    expect(timeline.takeNext(3)?.frameId).toBe("1");
    expect(stale.frame.close).toHaveBeenCalledOnce();
    expect(onSuperseded).toHaveBeenCalledWith(stale);
  });

  it("selects the newest due frame and releases obsolete due frames", () => {
    const timeline = new PresentationTimeline();
    const obsolete = frame(100, "1", "1");
    const newest = frame(116, "1", "2");
    timeline.push(obsolete);
    timeline.push(newest);

    expect(timeline.takeDue(120)).toBe(newest);
    expect(obsolete.frame.close).toHaveBeenCalledOnce();
  });

  it("keeps only three surfaces by default", () => {
    const timeline = new PresentationTimeline();
    const dropped = frame(100, "1", "1");
    timeline.push(dropped);
    timeline.push(frame(116, "1", "2"));
    timeline.push(frame(133, "1", "3"));
    timeline.push(frame(150, "1", "4"));

    expect(dropped.frame.close).toHaveBeenCalledOnce();
    expect(timeline.takeDue(200)?.frameId).toBe("4");
  });

  it("sorts out-of-order bridge delivery by render deadline", () => {
    const timeline = new PresentationTimeline();
    const later = frame(116, "1", "2");
    const earlier = frame(100, "1", "1");
    timeline.push(later);
    timeline.push(earlier);

    expect(timeline.takeDue(100)).toBe(earlier);
    expect(timeline.takeDue(116)).toBe(later);
  });

  it("drops queued surfaces when the presentation epoch changes", () => {
    const timeline = new PresentationTimeline();
    const stale = frame(100, "1");
    timeline.push(stale);
    const current = frame(200, "2");
    timeline.push(current);

    expect(stale.frame.close).toHaveBeenCalledOnce();
    expect(timeline.takeDue(200)).toBe(current);
  });

  it("releases a stranded frame after its deadline lease expires", () => {
    const timeline = new PresentationTimeline();
    const stranded = frame(100);
    timeline.push(stranded);

    expect(timeline.nextLeaseExpiryMs(1_000)).toBe(1_100);
    expect(timeline.discardExpired(1_099, 1_000)).toBe(0);
    expect(timeline.discardExpired(1_100, 1_000)).toBe(1);
    expect(stranded.frame.close).toHaveBeenCalledOnce();
    expect(timeline.hasFrames).toBe(false);
  });
});
