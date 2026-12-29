import { getElectronApi } from "@/core/platform/electron-api";
import { ensureEncodedVideoShadowDecoder } from "./encoded-video-shadow-decoder";
import {
  recordReleased,
  recordRendererArrival,
} from "./native-video-receiver-profile";

export type VideoFramePreparationPath =
  | "cpu-frame"
  | "cpu-readback"
  | "gpu-conversion"
  | "cpu-upload"
  | "direct"
  | "native-pixel-transfer"
  | "webcodecs";

export interface NativePresentedVideoFrame {
  deadlineFallback: boolean;
  decodeOutputMonotonicUs: number;
  decodeOutputEpochUs: number;
  decodeOutputWebrtcClockUs: number;
  electronDeliveryMeasurementUnavailable: boolean;
  electronDeliveryUs: number;
  electronImportUs: number;
  electronQueueWaitUs: number;
  frame: VideoFrame;
  frameId: string;
  formatNamespace?: "corevideo" | "drm" | "cpu" | "dxgi";
  nativeBridgeElapsedUs: number;
  preparationDurationUs: number;
  preparationPath: VideoFramePreparationPath;
  presentationEpoch: string;
  /** When the SharedTexture frame reached this renderer process. */
  rendererArrivalMs: number;
  /** Renderer-local deadline anchored to `rendererArrivalMs`. */
  renderDeadlineMs: number;
  /** Former epoch deadline retained for diagnostics only. */
  renderDeadlineEpochUs: number;
  /** Remaining WebRTC render lead after native and Electron bridge time. */
  remainingRenderLeadUs: number;
  renderLeadUs: number;
  releaseImportedTexture?: () => void;
  rotationDegrees: number;
  sourcePixelFormat: number;
  surfacePixelFormat: number;
  trackId: string;
  webrtcRenderDeadlineUs: number;
  zeroCpuReadback: boolean;
}

type NativeVideoFrameListener = (frame: NativePresentedVideoFrame) => void;

type WritableVideoTrack = MediaStreamTrack & {
  writable: WritableStream<VideoFrame>;
};

interface WritableVideoTrackConstructor {
  new(options: { kind: "video" }): WritableVideoTrack;
}

export interface NativeVideoStreamSubscription {
  mediaStream: MediaStream;
  release: () => void;
}

interface VideoFrameWriter {
  abort(reason?: unknown): Promise<void>;
  releaseLock(): void;
  write(frame: VideoFrame): Promise<void>;
}

/** Serializes generator writes while retaining only the newest waiting frame. */
export class BoundedVideoFrameWriter {
  private closed = false;
  private inFlight = false;
  private pending: NativePresentedVideoFrame | null = null;
  private signature: string | null = null;

  constructor(
    private readonly writer: VideoFrameWriter,
    private readonly onError: (error: unknown) => void,
  ) {}

  submit(presented: NativePresentedVideoFrame): void {
    if (this.closed) {
      releasePresentedVideoFrame(presented);
      return;
    }
    const signature = `${presented.presentationEpoch}:${presented.frame.codedWidth}x${presented.frame.codedHeight}:${presented.frame.format ?? "unknown"}`;
    if (signature !== this.signature) {
      this.signature = signature;
      if (this.pending) releasePresentedVideoFrame(this.pending);
      this.pending = null;
    }
    if (this.inFlight) {
      if (this.pending) releasePresentedVideoFrame(this.pending);
      this.pending = presented;
      return;
    }
    this.write(presented);
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    if (this.pending) releasePresentedVideoFrame(this.pending);
    this.pending = null;
    return this.writer.abort().catch(() => undefined);
  }

  private write(presented: NativePresentedVideoFrame): void {
    this.inFlight = true;
    let writePromise: Promise<void>;
    try {
      // MediaStreamTrackGenerator transfers and destroys the input VideoFrame.
      // Closing it again after the write can race Chromium's compositor while it
      // still owns the transferred shared-texture backing.
      writePromise = this.writer.write(presented.frame);
    } catch (error) {
      releasePresentedVideoFrame(presented);
      this.finishWrite();
      if (!this.closed) this.onError(error);
      return;
    }
    void writePromise
      .catch((error: unknown) => {
        if (!this.closed) this.onError(error);
      })
      .finally(() => {
        presented.releaseImportedTexture?.();
        recordReleased(presented.trackId);
        this.finishWrite();
      });
  }

  private finishWrite(): void {
    this.inFlight = false;
    const next = this.pending;
    this.pending = null;
    if (next) {
      if (this.closed) releasePresentedVideoFrame(next);
      else this.write(next);
    }
  }
}

const FRAME_KIND = "tungstn-native-video-frame";
const MAX_RENDER_LEAD_US = 5_000_000;
const listeners = new Map<string, Set<NativeVideoFrameListener>>();
let listening = false;

ensureEncodedVideoShadowDecoder();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    listening = false;
    listeners.clear();
  });
}

export function subscribeNativeVideoFrames(
  trackId: string,
  listener: NativeVideoFrameListener,
): () => void {
  let trackListeners = listeners.get(trackId);
  if (!trackListeners) {
    trackListeners = new Set();
    listeners.set(trackId, trackListeners);
  }
  trackListeners.add(listener);
  ensureListening();

  return () => {
    trackListeners?.delete(listener);
    if (trackListeners?.size === 0) listeners.delete(trackId);
  };
}

export function supportsNativeVideoStreamPlayback(): boolean {
  return writableVideoTrackConstructor() !== null;
}

export function releasePresentedVideoFrame(presented: NativePresentedVideoFrame): void {
  presented.frame.close();
  presented.releaseImportedTexture?.();
  recordReleased(presented.trackId);
}

export function subscribeNativeVideoStream(
  trackId: string,
  options: {
    onError?: (error: unknown) => void;
    onFrame?: (frame: NativePresentedVideoFrame) => void;
  } = {},
): NativeVideoStreamSubscription {
  const TrackGenerator = writableVideoTrackConstructor();
  if (!TrackGenerator) {
    throw new Error("Chromium MediaStreamTrackGenerator is unavailable");
  }

  const track = new TrackGenerator({ kind: "video" });
  const writer = track.writable.getWriter();
  let released = false;
  const pump = new BoundedVideoFrameWriter(writer, (error) => {
    options.onError?.(error);
    console.debug("[native-video] Failed to schedule decoded frame:", error);
  });
  const unsubscribe = subscribeNativeVideoFrames(trackId, (presented) => {
    options.onFrame?.(presented);
    pump.submit(presented);
  });

  return {
    mediaStream: new MediaStream([track]),
    release() {
      if (released) return;
      released = true;
      unsubscribe();
      void pump.close().finally(() => {
        writer.releaseLock();
        track.stop();
      });
    },
  };
}

function ensureListening(): void {
  if (listening) return;
  const subscribe = getElectronApi()?.onNativeVideoFrame;
  if (!subscribe) return;
  subscribe(handleImportedFrame);
  listening = true;
}

function writableVideoTrackConstructor(): WritableVideoTrackConstructor | null {
  const constructor = (globalThis as typeof globalThis & {
    MediaStreamTrackGenerator?: WritableVideoTrackConstructor;
  }).MediaStreamTrackGenerator;
  return typeof constructor === "function" ? constructor : null;
}

async function handleImportedFrame(
  imported: { getVideoFrame(): VideoFrame },
  message: {
    deadlineFallback: boolean;
    decodeOutputMonotonicUs: number;
    decodeOutputEpochUs: number;
    decodeOutputWebrtcClockUs: number;
    electronDeliveryMeasurementUnavailable: boolean;
    electronDeliveryUs: number;
    electronImportUs: number;
    electronQueueWaitUs: number;
    frameId: string;
  formatNamespace?: "corevideo" | "drm" | "cpu" | "dxgi";
    kind: typeof FRAME_KIND;
    nativeBridgeElapsedUs: number;
    preparationDurationUs: number;
    preparationPath: Exclude<VideoFramePreparationPath, "webcodecs">;
    presentationEpoch: string;
    protocolVersion: 8;
    remainingRenderLeadUs: number;
    renderLeadUs: number;
    renderDeadlineEpochUs: number;
    rotationDegrees: number;
    sourcePixelFormat: number;
    surfacePixelFormat: number;
    trackId: string;
    webrtcRenderDeadlineUs: number;
    zeroCpuReadback: boolean;
  },
): Promise<void> {
  const frame = imported.getVideoFrame();
  const trackListeners = [...(listeners.get(message.trackId) ?? [])];
  if (trackListeners.length === 0) {
    frame.close();
    return;
  }
  const rendererArrivalMs = performance.now();
  const rendererDeadline = rendererDeadlineFromRemainingLead(
    rendererArrivalMs,
    message.remainingRenderLeadUs,
  );
  recordRendererArrival({
    deadlineFallback: message.deadlineFallback || rendererDeadline.fallback,
    decodeOutputMonotonicUs: message.decodeOutputMonotonicUs,
    decodeOutputEpochUs: message.decodeOutputEpochUs,
    decodeOutputWebrtcClockUs: message.decodeOutputWebrtcClockUs,
    electronDeliveryMeasurementUnavailable:
      message.electronDeliveryMeasurementUnavailable,
    electronDeliveryUs: message.electronDeliveryUs,
    electronImportUs: message.electronImportUs,
    electronQueueWaitUs: message.electronQueueWaitUs,
    frame,
    frameId: message.frameId,
    formatNamespace: message.formatNamespace,
    nativeBridgeElapsedUs: message.nativeBridgeElapsedUs,
    preparationDurationUs: message.preparationDurationUs,
    preparationPath: message.preparationPath,
    presentationEpoch: message.presentationEpoch,
    rendererArrivalMs,
    renderDeadlineMs: rendererDeadline.deadlineMs,
    renderDeadlineEpochUs: message.renderDeadlineEpochUs,
    remainingRenderLeadUs: rendererDeadline.remainingLeadUs,
    renderLeadUs: message.renderLeadUs,
    rotationDegrees: message.rotationDegrees,
    sourcePixelFormat: message.sourcePixelFormat,
    surfacePixelFormat: message.surfacePixelFormat,
    trackId: message.trackId,
    webrtcRenderDeadlineUs: message.webrtcRenderDeadlineUs,
    zeroCpuReadback: message.zeroCpuReadback,
  });

  await new Promise<void>((resolve) => {
    let remainingConsumers = trackListeners.length;
    for (const [index, listener] of trackListeners.entries()) {
      let consumerReleased = false;
      const releaseImportedTexture = () => {
        if (consumerReleased) return;
        consumerReleased = true;
        remainingConsumers -= 1;
        if (remainingConsumers === 0) resolve();
      };
      const consumerFrame = index === trackListeners.length - 1
        ? frame
        : frame.clone();
      try {
        listener({
          deadlineFallback: message.deadlineFallback || rendererDeadline.fallback,
          decodeOutputMonotonicUs: message.decodeOutputMonotonicUs,
          decodeOutputEpochUs: message.decodeOutputEpochUs,
          decodeOutputWebrtcClockUs: message.decodeOutputWebrtcClockUs,
          electronDeliveryMeasurementUnavailable:
            message.electronDeliveryMeasurementUnavailable,
          electronDeliveryUs: message.electronDeliveryUs,
          electronImportUs: message.electronImportUs,
          electronQueueWaitUs: message.electronQueueWaitUs,
          frame: consumerFrame,
          frameId: message.frameId,
    formatNamespace: message.formatNamespace,
          nativeBridgeElapsedUs: message.nativeBridgeElapsedUs,
          preparationDurationUs: message.preparationDurationUs,
          preparationPath: message.preparationPath,
          presentationEpoch: message.presentationEpoch,
          rendererArrivalMs,
          renderDeadlineMs: rendererDeadline.deadlineMs,
          remainingRenderLeadUs: rendererDeadline.remainingLeadUs,
          renderLeadUs: message.renderLeadUs,
          renderDeadlineEpochUs: message.renderDeadlineEpochUs,
          releaseImportedTexture,
          rotationDegrees: message.rotationDegrees,
          sourcePixelFormat: message.sourcePixelFormat,
          surfacePixelFormat: message.surfacePixelFormat,
          trackId: message.trackId,
          webrtcRenderDeadlineUs: message.webrtcRenderDeadlineUs,
          zeroCpuReadback: message.zeroCpuReadback,
        });
      } catch {
        consumerFrame.close();
        releaseImportedTexture();
      }
    }
  });
}

export function rendererDeadlineFromRemainingLead(
  rendererArrivalMs: number,
  remainingRenderLeadUs: number,
): { deadlineMs: number; fallback: boolean; remainingLeadUs: number } {
  if (
    !Number.isFinite(rendererArrivalMs)
    || !Number.isSafeInteger(remainingRenderLeadUs)
    || remainingRenderLeadUs < 0
    || remainingRenderLeadUs > MAX_RENDER_LEAD_US
  ) {
    return {
      deadlineMs: rendererArrivalMs,
      fallback: true,
      remainingLeadUs: 0,
    };
  }
  return {
    deadlineMs: rendererArrivalMs + remainingRenderLeadUs / 1_000,
    fallback: false,
    remainingLeadUs: remainingRenderLeadUs,
  };
}

export function hasScheduledRenderDeadline(
  frame: Pick<NativePresentedVideoFrame, "deadlineFallback">,
): boolean {
  return !frame.deadlineFallback;
}

export function isUnscheduledLocalFrame(
  frame: Pick<
    NativePresentedVideoFrame,
    "deadlineFallback" | "webrtcRenderDeadlineUs" | "decodeOutputWebrtcClockUs"
  >,
): boolean {
  return frame.deadlineFallback
    && frame.webrtcRenderDeadlineUs === 0
    && frame.decodeOutputWebrtcClockUs === 0;
}
