// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractH264Avc1Codec,
  LOCAL_PREVIEW_MAX_DECODE_QUEUE_SIZE,
  subscribeEncodedVideoPreviewFrames,
  type EncodedVideoPreviewFrame,
} from "./encoded-video-shadow-decoder";
import {
  hasScheduledRenderDeadline,
  isUnscheduledLocalFrame,
} from "./native-video-frames";

class StubVideoDecoder {
  static instances: StubVideoDecoder[] = [];

  readonly close = vi.fn();
  readonly configure = vi.fn();
  readonly decode = vi.fn();
  decodeQueueSize = 0;

  constructor(readonly init: VideoDecoderInit) {
    StubVideoDecoder.instances.push(this);
  }
}

function dispatchPreviewFrame(
  trackId: string,
  keyFrame = true,
  data: ArrayBuffer = new ArrayBuffer(4),
): void {
  window.dispatchEvent(new MessageEvent("message", {
    data: {
      data,
      ended: false,
      keyFrame,
      kind: "tungstn-encoded-video-frame",
      localPreview: true,
      mimeType: "video/h264",
      rtpTimestamp: 1_500,
      ssrc: 1,
      trackId,
    },
    source: window,
  }));
}

describe("encoded local-preview decoder lifetime", () => {
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(globalThis, "EncodedVideoChunk");
    Reflect.deleteProperty(globalThis, "VideoDecoder");
    StubVideoDecoder.instances = [];
  });

  it("decodes only while the preview has a frame consumer", () => {
    Object.defineProperty(globalThis, "VideoDecoder", {
      configurable: true,
      value: StubVideoDecoder,
    });
    Object.defineProperty(globalThis, "EncodedVideoChunk", {
      configurable: true,
      value: class StubEncodedVideoChunk {
        constructor(_init: EncodedVideoChunkInit) {}
      },
    });
    const trackId = "screen_share_lifetime";

    dispatchPreviewFrame(trackId);
    expect(StubVideoDecoder.instances).toHaveLength(0);

    const unsubscribe = subscribeEncodedVideoPreviewFrames(trackId, () => undefined);
    // Cross-origin messages must be ignored even if source were spoofed.
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        data: new ArrayBuffer(4),
        ended: false,
        keyFrame: true,
        kind: "tungstn-encoded-video-frame",
        localPreview: true,
        mimeType: "video/h264",
        rtpTimestamp: 1_500,
        ssrc: 1,
        trackId,
      },
      origin: "https://www.youtube-nocookie.com",
      source: window,
    }));
    expect(StubVideoDecoder.instances).toHaveLength(0);

    dispatchPreviewFrame(trackId);
    expect(StubVideoDecoder.instances).toHaveLength(1);
    expect(StubVideoDecoder.instances[0]?.decode).toHaveBeenCalledOnce();

    unsubscribe();
    expect(StubVideoDecoder.instances[0]?.close).toHaveBeenCalledOnce();
    dispatchPreviewFrame(trackId);
    expect(StubVideoDecoder.instances).toHaveLength(1);
  });

  it("gates dependent frames after overflow and retries keyframe recovery at a bounded rate", () => {
    vi.useFakeTimers();
    Object.defineProperty(globalThis, "VideoDecoder", { configurable: true, value: StubVideoDecoder });
    Object.defineProperty(globalThis, "EncodedVideoChunk", {
      configurable: true,
      value: class { constructor(_init: EncodedVideoChunkInit) {} },
    });
    const trackId = "screen_share_overflow";
    const requestKeyFrame = vi.fn();
    const unsubscribe = subscribeEncodedVideoPreviewFrames(trackId, () => undefined, requestKeyFrame);
    try {
      dispatchPreviewFrame(trackId);
      const decoder = StubVideoDecoder.instances[0]!;
      expect(decoder.decode).toHaveBeenCalledOnce();
      expect(LOCAL_PREVIEW_MAX_DECODE_QUEUE_SIZE).toBe(8);

      // Queue depths below 8 remain admitted for local preview.
      decoder.decodeQueueSize = LOCAL_PREVIEW_MAX_DECODE_QUEUE_SIZE - 1;
      dispatchPreviewFrame(trackId, false);
      expect(decoder.decode).toHaveBeenCalledTimes(2);
      expect(requestKeyFrame).not.toHaveBeenCalled();

      decoder.decodeQueueSize = LOCAL_PREVIEW_MAX_DECODE_QUEUE_SIZE;
      dispatchPreviewFrame(trackId, false);
      dispatchPreviewFrame(trackId); // A full queue cannot accept the recovery IDR either.
      expect(decoder.decode).toHaveBeenCalledTimes(2);
      expect(requestKeyFrame).toHaveBeenCalledOnce();

      decoder.decodeQueueSize = 0;
      dispatchPreviewFrame(trackId, false);
      dispatchPreviewFrame(trackId, false);
      expect(decoder.decode).toHaveBeenCalledTimes(2);
      expect(requestKeyFrame).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1_000);
      dispatchPreviewFrame(trackId, false);
      expect(requestKeyFrame).toHaveBeenCalledTimes(2);

      dispatchPreviewFrame(trackId);
      dispatchPreviewFrame(trackId, false);
      expect(decoder.decode).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
    }
    vi.advanceTimersByTime(1_000);
    dispatchPreviewFrame(trackId, false);
    expect(requestKeyFrame).toHaveBeenCalledTimes(2);
  });

  it("backs off keyframe retry interval to 5 seconds after first decoded output", () => {
    vi.useFakeTimers();
    Object.defineProperty(globalThis, "VideoDecoder", { configurable: true, value: StubVideoDecoder });
    Object.defineProperty(globalThis, "EncodedVideoChunk", {
      configurable: true,
      value: class { constructor(_init: EncodedVideoChunkInit) {} },
    });
    const trackId = "screen_share_steady_backoff";
    const requestKeyFrame = vi.fn();
    const receivedFrames: unknown[] = [];
    const unsubscribe = subscribeEncodedVideoPreviewFrames(
      trackId,
      (presented) => {
        receivedFrames.push(presented);
        presented.frame.close();
      },
      requestKeyFrame,
    );
    try {
      dispatchPreviewFrame(trackId);
      const decoder = StubVideoDecoder.instances[0]!;
      decoder.init.output({
        close: vi.fn(),
        clone: vi.fn(),
        codedHeight: 2160,
        codedWidth: 3840,
        displayHeight: 2160,
        displayWidth: 3840,
        timestamp: 0,
      } as unknown as VideoFrame);
      expect(receivedFrames).toHaveLength(1);

      decoder.decodeQueueSize = LOCAL_PREVIEW_MAX_DECODE_QUEUE_SIZE;
      dispatchPreviewFrame(trackId, false);
      expect(requestKeyFrame).toHaveBeenCalledTimes(1);

      decoder.decodeQueueSize = 0;
      vi.advanceTimersByTime(1_000);
      dispatchPreviewFrame(trackId, false);
      expect(requestKeyFrame).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(3_999);
      dispatchPreviewFrame(trackId, false);
      expect(requestKeyFrame).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      dispatchPreviewFrame(trackId, false);
      expect(requestKeyFrame).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("extracts exact avc1 profile/constraints/level from Annex-B SPS (4K60 Level 5.2) with safe fallback", () => {
    Object.defineProperty(globalThis, "VideoDecoder", { configurable: true, value: StubVideoDecoder });
    Object.defineProperty(globalThis, "EncodedVideoChunk", {
      configurable: true,
      value: class { constructor(_init: EncodedVideoChunkInit) {} },
    });

    // 4K60 Constrained Baseline Level 5.2 (0x42, 0xE0, 0x34) preceded by an AUD NAL.
    const uhd60Idr = new Uint8Array([
      0, 0, 0, 1, 0x09, 0xF0,
      0, 0, 0, 1, 0x67, 0x42, 0xE0, 0x34, 0x9A, 0x01,
      0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80,
      0, 0, 0, 1, 0x65, 0x88, 0x84,
    ]).buffer;
    expect(extractH264Avc1Codec(uhd60Idr)).toBe("avc1.42E034");

    // 3-byte start code SPS (Level 5.1).
    const threeByteSps = new Uint8Array([0, 0, 1, 0x67, 0x42, 0xE0, 0x33]).buffer;
    expect(extractH264Avc1Codec(threeByteSps)).toBe("avc1.42E033");

    // Invalid / truncated SPS falls back cleanly to null (decoder uses avc1.42E033).
    expect(extractH264Avc1Codec(new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xE0]).buffer)).toBeNull();
    expect(extractH264Avc1Codec(new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xE0, 0x00]).buffer)).toBeNull();
    expect(extractH264Avc1Codec(new ArrayBuffer(4))).toBeNull();

    // Stops immediately at a VCL slice NAL (0x65) or past the 64 KiB cap.
    const spsAfterIdr = new Uint8Array([
      0, 0, 0, 1, 0x65, 0x88, 0x84,
      0, 0, 0, 1, 0x67, 0x42, 0xE0, 0x34,
    ]).buffer;
    expect(extractH264Avc1Codec(spsAfterIdr)).toBeNull();
    const spsPast64KiB = new Uint8Array(70_000);
    spsPast64KiB.set([0, 0, 0, 1, 0x06, 0x05], 0);
    spsPast64KiB.fill(0xff, 6, 66_000);
    spsPast64KiB.set([0, 0, 0, 1, 0x67, 0x42, 0xE0, 0x34], 66_000);
    expect(extractH264Avc1Codec(spsPast64KiB.buffer)).toBeNull();

    const trackId = "screen_share_sps_level_52";
    const unsubscribe = subscribeEncodedVideoPreviewFrames(trackId, () => undefined);
    try {
      dispatchPreviewFrame(trackId, true, uhd60Idr);
      expect(StubVideoDecoder.instances).toHaveLength(1);
      expect(StubVideoDecoder.instances[0]?.configure).toHaveBeenCalledWith({
        codec: "avc1.42E034",
        hardwareAcceleration: "prefer-hardware",
        optimizeForLatency: true,
      });
    } finally {
      unsubscribe();
    }
  });

  it("recovers a failed local decoder on a new keyframe without remounting", () => {
    Object.defineProperty(globalThis, "VideoDecoder", { configurable: true, value: StubVideoDecoder });
    Object.defineProperty(globalThis, "EncodedVideoChunk", {
      configurable: true,
      value: class { constructor(_init: EncodedVideoChunkInit) {} },
    });
    const trackId = "screen_share_recovery";
    const requestKeyFrame = vi.fn();
    const unsubscribe = subscribeEncodedVideoPreviewFrames(trackId, () => undefined, requestKeyFrame);
    try {
      dispatchPreviewFrame(trackId);
      const failed = StubVideoDecoder.instances[0]!;
      failed.init.error(new DOMException("decode failed"));
      expect(failed.close).toHaveBeenCalledOnce();
      expect(requestKeyFrame).toHaveBeenCalledOnce();
      dispatchPreviewFrame(trackId, false);
      expect(StubVideoDecoder.instances).toHaveLength(1);
      dispatchPreviewFrame(trackId);
      const recovered = StubVideoDecoder.instances[1]!;
      expect(recovered.decode).toHaveBeenCalledOnce();
      // Late callbacks from a closed decoder must not close its replacement.
      failed.init.error(new DOMException("stale decode failure"));
      expect(recovered.close).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("emits deadlineFallback: false with finite renderDeadlineMs for local preview frames", () => {
    Object.defineProperty(globalThis, "VideoDecoder", { configurable: true, value: StubVideoDecoder });
    Object.defineProperty(globalThis, "EncodedVideoChunk", {
      configurable: true,
      value: class { constructor(_init: EncodedVideoChunkInit) {} },
    });
    const trackId = "screen_share_playout_deadline";
    const receivedFrames: EncodedVideoPreviewFrame[] = [];
    const unsubscribe = subscribeEncodedVideoPreviewFrames(
      trackId,
      (presented) => {
        receivedFrames.push(presented);
        presented.frame.close();
      },
    );
    try {
      dispatchPreviewFrame(trackId);
      const decoder = StubVideoDecoder.instances[0]!;
      decoder.init.output({
        close: vi.fn(),
        clone: vi.fn(),
        codedHeight: 1080,
        codedWidth: 1920,
        displayHeight: 1080,
        displayWidth: 1920,
        timestamp: 16_667,
      } as unknown as VideoFrame);

      expect(receivedFrames).toHaveLength(1);
      const first = receivedFrames[0]!;
      expect(first.deadlineFallback).toBe(false);
      expect(Number.isFinite(first.renderDeadlineMs)).toBe(true);
      expect(first.renderDeadlineMs).toBeGreaterThanOrEqual(first.rendererArrivalMs);
      expect(first.webrtcRenderDeadlineUs).toBe(0);
      expect(first.decodeOutputWebrtcClockUs).toBe(0);
      expect(hasScheduledRenderDeadline(first)).toBe(true);
      expect(isUnscheduledLocalFrame(first)).toBe(false);

      // Non-finite decode output timestamp falls back to deadlineFallback: true.
      const perfNowSpy = vi.spyOn(performance, "now").mockReturnValueOnce(Number.NaN);
      try {
        decoder.init.output({
          close: vi.fn(),
          clone: vi.fn(),
          codedHeight: 1080,
          codedWidth: 1920,
          displayHeight: 1080,
          displayWidth: 1920,
          timestamp: 33_334,
        } as unknown as VideoFrame);
      } finally {
        perfNowSpy.mockRestore();
      }
      expect(receivedFrames).toHaveLength(2);
      expect(receivedFrames[1]?.deadlineFallback).toBe(true);
      expect(receivedFrames[1]?.webrtcRenderDeadlineUs).toBe(0);
    } finally {
      unsubscribe();
    }
  });
});
