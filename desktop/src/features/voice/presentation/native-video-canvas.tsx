import { useEffect, useRef, type RefObject } from "react";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import {
  releasePresentedVideoFrame,
  subscribeNativeVideoFrames,
  type NativePresentedVideoFrame,
} from "./native-video-frames";
import { PresentationTimeline } from "./presentation-timeline";
import {
  createNativeWebGpuPresenter,
  type NativeWebGpuPresenter,
  type NativeWebGpuPresenterLoss,
  type NativeWebGpuPresentationResult,
} from "./native-video-webgpu";
import { PresentationDeadlineTelemetry } from "./presentation-deadline-telemetry";
import { LocalPreviewDisplayCadence } from "./local-preview-display-cadence";
import {
  recordDue,
  recordGpuBackpressureDrop,
  recordPresented,
  recordPresentationCallback,
  recordQueueOverflow,
  recordQueued,
  recordRefresh,
  recordSuperseded,
} from "./native-video-receiver-profile";

interface NativeVideoCanvasProps {
  canvasRef?: RefObject<HTMLCanvasElement | null>;
  className?: string;
  compact?: boolean;
  localPreviewFrameRateMillihertz?: number | null;
  onFramePresented?: (presentationTime: number) => void;
  subscribeFrames?: NativeVideoFrameSubscriber;
  createPresenter?: typeof createNativeWebGpuPresenter;
  track: NativeVoiceVideoTrack;
}

export type NativeVideoFrameSubscriber = (
  trackId: string,
  listener: (frame: NativePresentedVideoFrame) => void,
) => () => void;

const COMPACT_MAX_WIDTH = 320;
const COMPACT_MAX_HEIGHT = 216;
const MAX_NATIVE_BUFFERED_FRAMES = 3;
const MAX_LOCAL_PREVIEW_BUFFERED_FRAMES = 6;
const LOCAL_PREVIEW_TARGET_BUFFERED_FRAMES = 3;
const PRESENTER_RESTART_DELAY_MS = 100;
const PRESENTER_HEALTH_INTERVAL_MS = 1_000;
const PRESENTER_HEALTH_TIMEOUT_MS = 1_000;
const FRAME_LEASE_GRACE_MS = 1_000;

export interface PresentationSurfaceBounds {
  height: number;
  width: number;
}

export function NativeVideoCanvas({
  canvasRef,
  className,
  compact = false,
  localPreviewFrameRateMillihertz = null,
  onFramePresented,
  subscribeFrames = subscribeNativeVideoFrames,
  createPresenter = createNativeWebGpuPresenter,
  track,
}: NativeVideoCanvasProps) {
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetCanvasRef = canvasRef ?? fallbackCanvasRef;
  const localPreviewRateRef = useRef(localPreviewFrameRateMillihertz);

  useEffect(() => {
    localPreviewRateRef.current = localPreviewFrameRateMillihertz;
  }, [localPreviewFrameRateMillihertz]);

  useEffect(() => {
    const telemetry = new PresentationDeadlineTelemetry(track.frameSourceId);
    const localDisplayCadence = track.local
      ? new LocalPreviewDisplayCadence()
      : null;
    const timeline = new PresentationTimeline(
      track.local
        ? MAX_LOCAL_PREVIEW_BUFFERED_FRAMES
        : MAX_NATIVE_BUFFERED_FRAMES,
      {
        onDue: (frame) => recordDue(frame.trackId),
        onQueued: (frame, depth) => recordQueued(
          frame.trackId,
          depth,
          frame.renderDeadlineMs - performance.now(),
        ),
        onQueueOverflow: (frame) => {
          telemetry.recordQueueOverflow();
          recordQueueOverflow(frame.trackId);
        },
        onSuperseded: (frame) => {
          telemetry.recordSuperseded();
          recordSuperseded(frame.trackId);
        },
      },
    );
    let animationFrameId: number | null = null;
    let cancelled = false;
    let allowCanvas2dFallback = false;
    let presenter: NativeWebGpuPresenter | null = null;
    let presenterGeneration = 0;
    let presenterHealthCheck: NativeWebGpuPresenter | null = null;
    let presenterHealthTimeout: number | null = null;
    let presenterRestartTimer: number | null = null;
    let frameLeaseTimer: number | null = null;
    let frameLeaseExpiresAtMs: number | null = null;
    let unsubscribe = () => {};
    let presentationEpoch: string | null = null;
    const surfaceBounds: PresentationSurfaceBounds = { height: 0, width: 0 };

    const scheduleFrameLeaseCheck = () => {
      const expiresAtMs = timeline.nextLeaseExpiryMs(FRAME_LEASE_GRACE_MS);
      if (expiresAtMs === null) {
        if (frameLeaseTimer !== null) window.clearTimeout(frameLeaseTimer);
        frameLeaseTimer = null;
        frameLeaseExpiresAtMs = null;
        return;
      }
      if (
        frameLeaseTimer !== null
        && frameLeaseExpiresAtMs !== null
        && frameLeaseExpiresAtMs <= expiresAtMs
      ) {
        return;
      }
      if (frameLeaseTimer !== null) window.clearTimeout(frameLeaseTimer);
      frameLeaseExpiresAtMs = expiresAtMs;
      frameLeaseTimer = window.setTimeout(() => {
        frameLeaseTimer = null;
        frameLeaseExpiresAtMs = null;
        timeline.discardExpired(performance.now(), FRAME_LEASE_GRACE_MS);
        scheduleFrameLeaseCheck();
      }, Math.max(0, expiresAtMs - performance.now()));
    };

    const schedulePresenterRestart = (
      failedPresenter: NativeWebGpuPresenter,
      failure: NativeWebGpuPresenterLoss | unknown,
    ) => {
      if (cancelled || presenter !== failedPresenter) return;
      presenter = null;
      if (presenterHealthCheck === failedPresenter) {
        presenterHealthCheck = null;
      }
      if (presenterHealthTimeout !== null) {
        window.clearTimeout(presenterHealthTimeout);
        presenterHealthTimeout = null;
      }
      failedPresenter.dispose();
      if (presenterRestartTimer !== null) return;
      console.debug("[native-video] Recreating WebGPU presenter:", failure);
      presenterRestartTimer = window.setTimeout(() => {
        presenterRestartTimer = null;
        initializePresenter(false);
      }, PRESENTER_RESTART_DELAY_MS);
    };

    const initializePresenter = (startSubscription: boolean) => {
      const generation = ++presenterGeneration;
      void createPresenter(canvas!)
        .then((initializedPresenter) => {
          if (cancelled || generation !== presenterGeneration) {
            initializedPresenter?.dispose();
            return;
          }
          presenter = initializedPresenter;
          allowCanvas2dFallback = initializedPresenter === null;
          if (!initializedPresenter) return;
          void initializedPresenter.lost.then((loss) => {
            schedulePresenterRestart(initializedPresenter, loss);
          });
        })
        .catch((error: unknown) => {
          if (cancelled || generation !== presenterGeneration) return;
          console.debug("[native-video] WebGPU presentation is unavailable:", error);
          presenterRestartTimer ??= window.setTimeout(() => {
            presenterRestartTimer = null;
            initializePresenter(false);
          }, PRESENTER_RESTART_DELAY_MS);
        })
        .finally(() => {
          if (!cancelled && startSubscription) {
            unsubscribe = subscribeFrames(track.frameSourceId, (presented) => {
              if (document.hidden) {
                releasePresentedVideoFrame(presented);
                return;
              }
              if (presentationEpoch !== presented.presentationEpoch) {
                presentationEpoch = presented.presentationEpoch;
                localDisplayCadence?.resetStream();
              }
              // Apply rate changes on the next real frame without replacing the
              // subscriber, decoder, presenter, or borrowed frame ownership.
              localDisplayCadence?.setFrameRateMillihertz(localPreviewRateRef.current);
              localDisplayCadence?.observeFrame(presented.frame.timestamp);
              timeline.push(presented);
              scheduleFrameLeaseCheck();
            });
            if (!document.hidden) {
              animationFrameId ??= requestAnimationFrame(presentDueFrame);
            }
          }
        });
    };

    const presentDueFrame = (now: number) => {
      animationFrameId = null;
      if (document.hidden) return;
      recordRefresh(track.frameSourceId, now);
      telemetry.recordRefresh(now);
      const cadenceDecision = localDisplayCadence?.onRefresh(now) ?? null;
      const presented = cadenceDecision === true
        ? timeline.takeNext(LOCAL_PREVIEW_TARGET_BUFFERED_FRAMES)
        : cadenceDecision === false
        ? null
        : timeline.takeDue(now);
      if (presented) {
        localDisplayCadence?.start();
        const drawStartedAtMs = performance.now();
        const presentationResult = drawPresentedFrame(
          targetCanvasRef.current,
          presented,
          compact,
          track.source === "screen_share" ? "contain" : "cover",
          surfaceBounds,
          presenter,
          allowCanvas2dFallback,
          schedulePresenterRestart,
        );
        recordPresentationCallback(
          presented.trackId,
          performance.now() - drawStartedAtMs,
        );
        if (presentationResult === "presented") {
          telemetry.record(now, presented);
          recordPresented(now, presented);
          onFramePresented?.(now);
        } else if (presentationResult === "backpressured") {
          recordGpuBackpressureDrop(presented.trackId);
        }
      }
      if (!document.hidden) {
        animationFrameId = requestAnimationFrame(presentDueFrame);
      }
    };

    const canvas = targetCanvasRef.current;
    let resizeObserver: ResizeObserver | null = null;
    if (canvas) {
      const updateSurfaceBounds = (width: number, height: number) => {
        surfaceBounds.width = Math.max(0, width);
        surfaceBounds.height = Math.max(0, height);
      };
      const initialBounds = canvas.getBoundingClientRect();
      updateSurfaceBounds(initialBounds.width, initialBounds.height);
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(([entry]) => {
          if (entry) {
            updateSurfaceBounds(entry.contentRect.width, entry.contentRect.height);
          }
        });
        resizeObserver.observe(canvas);
      }
      initializePresenter(true);
    }
    const presenterHealthInterval = window.setInterval(() => {
      const activePresenter = presenter;
      if (!activePresenter || presenterHealthCheck) return;
      presenterHealthCheck = activePresenter;
      const healthTimeout = window.setTimeout(() => {
        if (presenterHealthTimeout !== healthTimeout) return;
        presenterHealthTimeout = null;
        presenterHealthCheck = null;
        schedulePresenterRestart(
          activePresenter,
          new Error("WebGPU queue health check timed out"),
        );
      }, PRESENTER_HEALTH_TIMEOUT_MS);
      presenterHealthTimeout = healthTimeout;
      void activePresenter.checkHealth()
        .catch((error: unknown) => {
          schedulePresenterRestart(activePresenter, error);
        })
        .finally(() => {
          if (presenterHealthTimeout === healthTimeout) {
            window.clearTimeout(healthTimeout);
            presenterHealthTimeout = null;
          }
          if (presenterHealthCheck === activePresenter) {
            presenterHealthCheck = null;
          }
        });
    }, PRESENTER_HEALTH_INTERVAL_MS);
    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (animationFrameId !== null) cancelAnimationFrame(animationFrameId);
        animationFrameId = null;
        telemetry.resetRefreshTracking();
        timeline.discard();
      } else {
        animationFrameId ??= requestAnimationFrame(presentDueFrame);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      presenterGeneration += 1;
      unsubscribe();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (animationFrameId !== null) cancelAnimationFrame(animationFrameId);
      if (presenterRestartTimer !== null) {
        window.clearTimeout(presenterRestartTimer);
      }
      if (presenterHealthTimeout !== null) {
        window.clearTimeout(presenterHealthTimeout);
      }
      if (frameLeaseTimer !== null) window.clearTimeout(frameLeaseTimer);
      window.clearInterval(presenterHealthInterval);
      resizeObserver?.disconnect();
      presenter?.dispose();
      timeline.close();
    };
  }, [
    compact,
    onFramePresented,
    createPresenter,
    subscribeFrames,
    targetCanvasRef,
    track.frameSourceId,
  ]);

  return (
    <canvas
      ref={targetCanvasRef}
      className={className}
      data-native-video-frame-source={track.frameSourceId}
      data-native-video-track={track.trackSid}
      data-native-video-local-frame-rate-millihertz={track.local ? localPreviewFrameRateMillihertz : null}
    />
  );
}

function drawPresentedFrame(
  canvas: HTMLCanvasElement | null,
  presented: NativePresentedVideoFrame,
  compact: boolean,
  objectFit: "contain" | "cover",
  surfaceBounds: PresentationSurfaceBounds,
  presenter: NativeWebGpuPresenter | null,
  allowCanvas2dFallback: boolean,
  onPresenterFailure: (
    presenter: NativeWebGpuPresenter,
    error: unknown,
  ) => void,
): NativeWebGpuPresentationResult | "unavailable" {
  const { frame, rotationDegrees } = presented;
  try {
    if (!canvas) return "unavailable";
    const sourceWidth = frame.displayWidth;
    const sourceHeight = frame.displayHeight;
    const rotated = rotationDegrees === 90 || rotationDegrees === 270;
    const naturalWidth = rotated ? sourceHeight : sourceWidth;
    const naturalHeight = rotated ? sourceWidth : sourceHeight;
    const [targetWidth, targetHeight] = presentationSurfaceSize(
      naturalWidth,
      naturalHeight,
      compact,
      objectFit,
      surfaceBounds,
      window.devicePixelRatio,
    );
    const drawWidth = rotated ? targetHeight : targetWidth;
    const drawHeight = rotated ? targetWidth : targetHeight;
    if (canvas.width !== targetWidth) canvas.width = targetWidth;
    if (canvas.height !== targetHeight) canvas.height = targetHeight;

    if (presenter) {
      try {
        return presenter.present(presented);
      } catch (error) {
        onPresenterFailure(presenter, error);
        return "unavailable";
      }
    }
    if (!allowCanvas2dFallback) return "unavailable";

    const context = canvas.getContext("2d", {
      alpha: false,
      desynchronized: true,
    });
    if (!context) return "unavailable";
    context.save();
    applyFrameRotation(context, rotationDegrees, targetWidth, targetHeight);
    context.drawImage(frame, 0, 0, drawWidth, drawHeight);
    context.restore();
    return "presented";
  } finally {
    releasePresentedVideoFrame(presented);
  }
}

export function presentationSurfaceSize(
  naturalWidth: number,
  naturalHeight: number,
  compact: boolean,
  objectFit: "contain" | "cover",
  surfaceBounds: PresentationSurfaceBounds,
  devicePixelRatio: number,
): [number, number] {
  if (compact) {
    return containedSize(
      naturalWidth,
      naturalHeight,
      COMPACT_MAX_WIDTH,
      COMPACT_MAX_HEIGHT,
    );
  }
  const maxWidth = Math.round(surfaceBounds.width * devicePixelRatio);
  const maxHeight = Math.round(surfaceBounds.height * devicePixelRatio);
  if (maxWidth <= 0 || maxHeight <= 0) return [naturalWidth, naturalHeight];
  const scale = Math.min(
    1,
    objectFit === "cover"
      ? Math.max(maxWidth / naturalWidth, maxHeight / naturalHeight)
      : Math.min(maxWidth / naturalWidth, maxHeight / naturalHeight),
  );
  return [
    Math.max(1, Math.round(naturalWidth * scale)),
    Math.max(1, Math.round(naturalHeight * scale)),
  ];
}

function containedSize(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): [number, number] {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return [
    Math.max(1, Math.round(width * scale)),
    Math.max(1, Math.round(height * scale)),
  ];
}

function applyFrameRotation(
  context: CanvasRenderingContext2D,
  rotationDegrees: number,
  targetWidth: number,
  targetHeight: number,
): void {
  switch (rotationDegrees) {
    case 90:
      context.translate(targetWidth, 0);
      context.rotate(Math.PI / 2);
      break;
    case 180:
      context.translate(targetWidth, targetHeight);
      context.rotate(Math.PI);
      break;
    case 270:
      context.translate(0, targetHeight);
      context.rotate((3 * Math.PI) / 2);
      break;
  }
}
