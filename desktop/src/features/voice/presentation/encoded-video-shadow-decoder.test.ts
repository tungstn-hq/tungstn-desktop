// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { subscribeEncodedVideoPreviewFrames } from "./encoded-video-shadow-decoder";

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

function dispatchPreviewFrame(trackId: string, keyFrame = true): void {
  window.dispatchEvent(new MessageEvent("message", {
    data: {
      data: new ArrayBuffer(4),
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

      decoder.decodeQueueSize = 4;
      dispatchPreviewFrame(trackId, false);
      dispatchPreviewFrame(trackId); // A full queue cannot accept the recovery IDR either.
      expect(decoder.decode).toHaveBeenCalledOnce();
      expect(requestKeyFrame).toHaveBeenCalledOnce();

      decoder.decodeQueueSize = 0;
      dispatchPreviewFrame(trackId, false);
      dispatchPreviewFrame(trackId, false);
      expect(decoder.decode).toHaveBeenCalledOnce();
      expect(requestKeyFrame).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1_000);
      dispatchPreviewFrame(trackId, false);
      expect(requestKeyFrame).toHaveBeenCalledTimes(2);

      dispatchPreviewFrame(trackId);
      dispatchPreviewFrame(trackId, false);
      expect(decoder.decode).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
    }
    vi.advanceTimersByTime(1_000);
    dispatchPreviewFrame(trackId, false);
    expect(requestKeyFrame).toHaveBeenCalledTimes(2);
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
});
