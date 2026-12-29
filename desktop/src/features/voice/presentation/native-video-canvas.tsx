import { useEffect, useRef, type RefObject } from "react";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import {
  hasScheduledRenderDeadline,
  isUnscheduledLocalFrame,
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
  paused?: boolean;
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
const LOCAL_SCREEN_SHARE_MAX_WIDTH = 1280;
const LOCAL_SCREEN_SHARE_MAX_HEIGHT = 720;
const ADAPTIVE_THINNING_MIN_RATE_MHZ = 50_000;
const ADAPTIVE_OVERLOAD_WINDOW_MS = 2_000;
const ADAPTIVE_BACKPRESSURE_THRESHOLD = 3;
const ADAPTIVE_LATE_THRESHOLD = 10;
const ADAPTIVE_RECOVERY_QUIET_MS = 15_000;
const ADAPTIVE_RECOVERY_MAX_QUIET_MS = 120_000;
const MAX_NATIVE_BUFFERED_FRAMES = 3;
const MAX_NATIVE_LOCAL_PREVIEW_BUFFERED_FRAMES = 2;
const NATIVE_LOCAL_PREVIEW_TARGET_BUFFERED_FRAMES = 1;
const MAX_LOCAL_PREVIEW_BUFFERED_FRAMES = 6;
const LOCAL_PREVIEW_TARGET_BUFFERED_FRAMES = 3;
const LOCAL_PREVIEW_NON_DIRECT_MAX_RATE_MHZ = 30_000;
const PRESENTER_RESTART_DELAY_MS = 100;
const PRESENTER_HEALTH_INTERVAL_MS = 1_000;
const PRESENTER_HEALTH_TIMEOUT_MS = 1_000;
const FRAME_LEASE_GRACE_MS = 1_000;

export interface PresentationSurfaceBounds {
  height: number;
  width: number;
}

export interface LocalPreviewPresentationOverloadInput {
  unscheduledLocal: boolean;
  scheduledDeadline: boolean;
  deadlineLatenessMs: number;
  drawDurationMs: number;
  oneRefreshMs: number;
  cadenceStepMs: number | null;
  effectiveRateMillihertz: number | null;
}

export function isLocalPreviewPresentationOverloaded({
  unscheduledLocal,
  scheduledDeadline,
  deadlineLatenessMs,
  drawDurationMs,
  oneRefreshMs,
  cadenceStepMs,
  effectiveRateMillihertz,
}: LocalPreviewPresentationOverloadInput): boolean {
  const effectiveMediaIntervalMs =
    effectiveRateMillihertz !== null
    && Number.isFinite(effectiveRateMillihertz)
    && effectiveRateMillihertz > 0
      ? 1_000_000 / effectiveRateMillihertz
      : null;
  const slowDraw =
    effectiveMediaIntervalMs !== null
    && Number.isFinite(drawDurationMs)
    && drawDurationMs > effectiveMediaIntervalMs;
  if (unscheduledLocal || !scheduledDeadline) {
    return slowDraw;
  }
  if (
    !Number.isFinite(deadlineLatenessMs)
    || !Number.isFinite(oneRefreshMs)
    || oneRefreshMs <= 0
  ) {
    return slowDraw;
  }
  if (
    cadenceStepMs !== null
    && Number.isFinite(cadenceStepMs)
    && cadenceStepMs > 0
  ) {
    return slowDraw || deadlineLatenessMs > cadenceStepMs + oneRefreshMs;
  }
  return slowDraw || deadlineLatenessMs > oneRefreshMs;
}

/**
 * Adaptive pre-timeline 2:1 presentation thinner strictly for high-FPS local screen-share
 * previews. Leaves remote tracks and fast GPUs (zero overload) completely untouched at full rate.
 */
export class LocalPreviewAdaptiveThinner {
  private thinningActive = false;
  private dropNextFrame = false;
  private readonly backpressureTimestamps: number[] = [];
  private readonly lateTimestamps: number[] = [];
  private lastOverloadAtMs: number | null = null;
  private activatedAtMs: number | null = null;
  private activationCount = 0;
  private recoveryQuietMs = ADAPTIVE_RECOVERY_QUIET_MS;

  constructor(private readonly enabled: boolean) {}

  get isThinning(): boolean {
    return this.thinningActive;
  }

  get currentRecoveryQuietMs(): number {
    return this.recoveryQuietMs;
  }

  recordOverload(
    kind: "backpressured" | "late",
    nowMs: number,
    targetRateMillihertz: number | null,
  ): void {
    if (!this.enabled || !Number.isFinite(nowMs)) return;
    if (!isAdaptiveThinningRate(targetRateMillihertz)) {
      return;
    }
    this.prune(nowMs);
    this.lastOverloadAtMs = nowMs;
    if (kind === "backpressured") {
      this.backpressureTimestamps.push(nowMs);
      if (this.backpressureTimestamps.length > ADAPTIVE_BACKPRESSURE_THRESHOLD) {
        this.backpressureTimestamps.splice(
          0,
          this.backpressureTimestamps.length - ADAPTIVE_BACKPRESSURE_THRESHOLD,
        );
      }
    } else {
      this.lateTimestamps.push(nowMs);
      if (this.lateTimestamps.length > ADAPTIVE_LATE_THRESHOLD) {
        this.lateTimestamps.splice(
          0,
          this.lateTimestamps.length - ADAPTIVE_LATE_THRESHOLD,
        );
      }
    }
    if (
      !this.thinningActive
      && (this.backpressureTimestamps.length >= ADAPTIVE_BACKPRESSURE_THRESHOLD
        || this.lateTimestamps.length >= ADAPTIVE_LATE_THRESHOLD)
    ) {
      this.thinningActive = true;
      this.recoveryQuietMs = this.activationCount === 0
        ? ADAPTIVE_RECOVERY_QUIET_MS
        : Math.min(ADAPTIVE_RECOVERY_MAX_QUIET_MS, this.recoveryQuietMs * 2);
      this.activationCount += 1;
      this.activatedAtMs = nowMs;
      this.dropNextFrame = false;
    }
  }

  checkRecovery(nowMs: number, targetRateMillihertz: number | null): void {
    if (!this.enabled || !Number.isFinite(nowMs)) return;
    this.prune(nowMs);
    if (!isAdaptiveThinningRate(targetRateMillihertz)) {
      if (this.thinningActive) {
        this.thinningActive = false;
        this.dropNextFrame = false;
        this.activatedAtMs = null;
      }
      return;
    }
    if (!this.thinningActive) return;
    const quietSince = this.lastOverloadAtMs ?? this.activatedAtMs ?? nowMs;
    if (
      this.backpressureTimestamps.length === 0
      && this.lateTimestamps.length === 0
      && nowMs - quietSince >= this.recoveryQuietMs
    ) {
      this.thinningActive = false;
      this.dropNextFrame = false;
      this.activatedAtMs = null;
    }
  }

  shouldDropIncomingFrame(
    nowMs: number,
    targetRateMillihertz: number | null,
  ): boolean {
    this.checkRecovery(nowMs, targetRateMillihertz);
    if (
      !this.enabled
      || !this.thinningActive
      || !isAdaptiveThinningRate(targetRateMillihertz)
    ) {
      return false;
    }
    const drop = this.dropNextFrame;
    this.dropNextFrame = !this.dropNextFrame;
    return drop;
  }

  effectiveFrameRateMillihertz(
    targetRateMillihertz: number | null,
  ): number | null {
    if (targetRateMillihertz !== null && !Number.isFinite(targetRateMillihertz)) {
      return null;
    }
    if (
      !this.enabled
      || !this.thinningActive
      || !isAdaptiveThinningRate(targetRateMillihertz)
    ) {
      return targetRateMillihertz;
    }
    return Math.round(targetRateMillihertz / 2);
  }

  resetStream(): void {
    this.thinningActive = false;
    this.dropNextFrame = false;
    this.backpressureTimestamps.length = 0;
    this.lateTimestamps.length = 0;
    this.lastOverloadAtMs = null;
    this.activatedAtMs = null;
    this.activationCount = 0;
    this.recoveryQuietMs = ADAPTIVE_RECOVERY_QUIET_MS;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - ADAPTIVE_OVERLOAD_WINDOW_MS;
    pruneWindowTimestamps(this.backpressureTimestamps, cutoff, nowMs);
    pruneWindowTimestamps(this.lateTimestamps, cutoff, nowMs);
    if (this.lastOverloadAtMs !== null && nowMs < this.lastOverloadAtMs) {
      this.lastOverloadAtMs = nowMs;
    }
    if (this.activatedAtMs !== null && nowMs < this.activatedAtMs) {
      this.activatedAtMs = nowMs;
    }
  }
}

function isAdaptiveThinningRate(rate: number | null): rate is number {
  return rate !== null
    && Number.isFinite(rate)
    && rate >= ADAPTIVE_THINNING_MIN_RATE_MHZ;
}

function pruneWindowTimestamps(
  timestamps: number[],
  cutoffMs: number,
  nowMs: number,
): void {
  let writeIndex = 0;
  for (let i = 0; i < timestamps.length; i += 1) {
    const ts = timestamps[i]!;
    if (ts >= cutoffMs && ts <= nowMs) {
      timestamps[writeIndex] = ts;
      writeIndex += 1;
    }
  }
  timestamps.length = writeIndex;
}

export function NativeVideoCanvas({
  canvasRef,
  className,
  compact = false,
  localPreviewFrameRateMillihertz = null,
  onFramePresented,
  paused = false,
  subscribeFrames = subscribeNativeVideoFrames,
  createPresenter = createNativeWebGpuPresenter,
  track,
}: NativeVideoCanvasProps) {
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetCanvasRef = canvasRef ?? fallbackCanvasRef;
  const localPreviewRateRef = useRef(localPreviewFrameRateMillihertz);
  const pausedRef = useRef(paused);
  const pauseControllerRef = useRef<((nextPaused: boolean) => void) | null>(null);

  useEffect(() => {
    localPreviewRateRef.current = localPreviewFrameRateMillihertz;
  }, [localPreviewFrameRateMillihertz]);

  useEffect(() => {
    pausedRef.current = paused;
    pauseControllerRef.current?.(paused);
  }, [paused]);

  useEffect(() => {
    const telemetry = new PresentationDeadlineTelemetry(track.frameSourceId);
    const isLocalScreenShare = track.local && track.source === "screen_share";
    const localDisplayCadence = track.local
      ? new LocalPreviewDisplayCadence()
      : null;
    const adaptiveThinner = new LocalPreviewAdaptiveThinner(isLocalScreenShare);
    const timelineObserver = {
      onDue: (frame: NativePresentedVideoFrame) => recordDue(frame.trackId),
      onQueued: (frame: NativePresentedVideoFrame, depth: number) => recordQueued(
        frame.trackId,
        depth,
        frame.renderDeadlineMs - performance.now(),
      ),
      onQueueOverflow: (frame: NativePresentedVideoFrame) => {
        telemetry.recordQueueOverflow();
        recordQueueOverflow(frame.trackId);
      },
      onSuperseded: (frame: NativePresentedVideoFrame) => {
        telemetry.recordSuperseded();
        recordSuperseded(frame.trackId);
      },
    };
    let timeline = new PresentationTimeline(
      track.local
        ? MAX_LOCAL_PREVIEW_BUFFERED_FRAMES
        : MAX_NATIVE_BUFFERED_FRAMES,
      timelineObserver,
    );
    let localPreviewUsesNativeLeases = false;
    let localPreviewClampRateTo30Fps = false;
    let localPreviewUnscheduled = false;
    let animationFrameId: number | null = null;
    let cancelled = false;
    let isPaused = pausedRef.current;
    let presenterInitialized = false;
    let subscribed = false;
    let allowCanvas2dFallback = false;
    let presenter: NativeWebGpuPresenter | null = null;
    let presenterGeneration = 0;
    let presenterHealthInterval: number | null = null;
    let presenterHealthCheck: NativeWebGpuPresenter | null = null;
    let presenterHealthTimeout: number | null = null;
    let presenterRestartTimer: number | null = null;
    let frameLeaseTimer: number | null = null;
    let frameLeaseExpiresAtMs: number | null = null;
    let unsubscribe = () => {};
    let presentationEpoch: string | null = null;
    const surfaceBounds: PresentationSurfaceBounds = { height: 0, width: 0 };

    const effectiveLocalPreviewTargetRate = (): number | null => {
      const rate = localPreviewRateRef.current;
      if (rate === null || !Number.isFinite(rate)) return rate;
      return localPreviewClampRateTo30Fps
        ? Math.min(rate, LOCAL_PREVIEW_NON_DIRECT_MAX_RATE_MHZ)
        : rate;
    };

    const clearFrameLeaseTimer = () => {
      if (frameLeaseTimer !== null) {
        window.clearTimeout(frameLeaseTimer);
        frameLeaseTimer = null;
      }
      frameLeaseExpiresAtMs = null;
    };

    const scheduleFrameLeaseCheck = () => {
      const expiresAtMs = timeline.nextLeaseExpiryMs(FRAME_LEASE_GRACE_MS);
      if (expiresAtMs === null) {
        clearFrameLeaseTimer();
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

    const stopHealthMonitor = () => {
      if (presenterHealthInterval !== null) {
        window.clearInterval(presenterHealthInterval);
        presenterHealthInterval = null;
      }
      if (presenterHealthTimeout !== null) {
        window.clearTimeout(presenterHealthTimeout);
        presenterHealthTimeout = null;
      }
      presenterHealthCheck = null;
    };

    const startHealthMonitor = () => {
      if (cancelled || isPaused || presenterHealthInterval !== null) return;
      presenterHealthInterval = window.setInterval(() => {
        if (cancelled || isPaused) return;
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
    };

    const onIncomingFrame = (presented: NativePresentedVideoFrame) => {
      if (isPaused || document.hidden) {
        releasePresentedVideoFrame(presented);
        return;
      }
      if (track.local) {
        const usesNativeLeases = presented.preparationPath !== "webcodecs";
        if (usesNativeLeases !== localPreviewUsesNativeLeases) {
          localPreviewUsesNativeLeases = usesNativeLeases;
          timeline.close();
          timeline = new PresentationTimeline(
            usesNativeLeases
              ? MAX_NATIVE_LOCAL_PREVIEW_BUFFERED_FRAMES
              : MAX_LOCAL_PREVIEW_BUFFERED_FRAMES,
            timelineObserver,
          );
        }
        localPreviewClampRateTo30Fps =
          presented.preparationPath !== "webcodecs"
          && presented.preparationPath !== "direct";
        const nextUnscheduled =
          usesNativeLeases && isUnscheduledLocalFrame(presented);
        if (nextUnscheduled !== localPreviewUnscheduled) {
          localPreviewUnscheduled = nextUnscheduled;
          if (localPreviewUnscheduled) {
            localDisplayCadence?.resetStream();
          }
        }
      }
      if (presentationEpoch !== presented.presentationEpoch) {
        presentationEpoch = presented.presentationEpoch;
        localDisplayCadence?.resetStream();
        adaptiveThinner.resetStream();
      }
      const targetRate = effectiveLocalPreviewTargetRate();
      if (adaptiveThinner.shouldDropIncomingFrame(performance.now(), targetRate)) {
        releasePresentedVideoFrame(presented);
        return;
      }
      // Apply rate changes on the next real frame without replacing the
      // subscriber, decoder, presenter, or borrowed frame ownership.
      if (!localPreviewUnscheduled) {
        localDisplayCadence?.setFrameRateMillihertz(
          adaptiveThinner.effectiveFrameRateMillihertz(targetRate),
        );
        localDisplayCadence?.observeFrame(presented.frame.timestamp);
      }
      timeline.push(presented);
      scheduleFrameLeaseCheck();
    };

    const startFrameSubscription = () => {
      if (cancelled || isPaused || !presenterInitialized || subscribed) return;
      subscribed = true;
      unsubscribe = subscribeFrames(track.frameSourceId, onIncomingFrame);
      if (!document.hidden) {
        animationFrameId ??= requestAnimationFrame(presentDueFrame);
      }
    };

    const stopFrameSubscription = () => {
      if (subscribed) {
        subscribed = false;
        const currentUnsubscribe = unsubscribe;
        unsubscribe = () => {};
        currentUnsubscribe();
      }
      if (animationFrameId !== null) {
        cancelAnimationFrame(animationFrameId);
        animationFrameId = null;
      }
      telemetry.resetRefreshTracking();
      localDisplayCadence?.resetStream();
      localPreviewClampRateTo30Fps = false;
      localPreviewUnscheduled = false;
      timeline.discard();
      clearFrameLeaseTimer();
    };

    const setPaused = (nextPaused: boolean) => {
      if (cancelled || isPaused === nextPaused) return;
      isPaused = nextPaused;
      if (isPaused) {
        stopFrameSubscription();
        stopHealthMonitor();
      } else {
        startHealthMonitor();
        startFrameSubscription();
      }
    };
    pauseControllerRef.current = setPaused;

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
            presenterInitialized = true;
            startFrameSubscription();
          }
        });
    };

    const presentDueFrame = (now: number) => {
      animationFrameId = null;
      if (isPaused || document.hidden) return;
      recordRefresh(track.frameSourceId, now);
      telemetry.recordRefresh(now);
      const useDisplayCadence =
        localDisplayCadence !== null && !localPreviewUnscheduled;
      const cadenceDecision = useDisplayCadence
        ? localDisplayCadence.onRefresh(now)
        : null;
      const localTargetDepth = localPreviewUsesNativeLeases
        ? NATIVE_LOCAL_PREVIEW_TARGET_BUFFERED_FRAMES
        : LOCAL_PREVIEW_TARGET_BUFFERED_FRAMES;
      let presented: NativePresentedVideoFrame | null;
      if (cadenceDecision === true) {
        presented = timeline.takeNext(localTargetDepth);
      } else if (cadenceDecision === false) {
        presented = null;
      } else {
        presented = timeline.takeDue(now);
      }
      if (presented) {
        if (useDisplayCadence) {
          localDisplayCadence.start();
        }
        const drawStartedAtMs = performance.now();
        let localScreenShareMaxBounds: PresentationSurfaceBounds | undefined;
        if (isLocalScreenShare && !compact) {
          const clampedWidth = surfaceBounds.width > 0
            ? Math.min(
                LOCAL_SCREEN_SHARE_MAX_WIDTH,
                Math.max(1, Math.round(surfaceBounds.width)),
              )
            : LOCAL_SCREEN_SHARE_MAX_WIDTH;
          const clampedHeight = surfaceBounds.height > 0
            ? Math.min(
                LOCAL_SCREEN_SHARE_MAX_HEIGHT,
                Math.max(1, Math.round(surfaceBounds.height)),
              )
            : LOCAL_SCREEN_SHARE_MAX_HEIGHT;
          localScreenShareMaxBounds = {
            width: clampedWidth,
            height: clampedHeight,
          };
        }
        const presentationResult = drawPresentedFrame(
          targetCanvasRef.current,
          presented,
          compact,
          track.source === "screen_share" ? "contain" : "cover",
          surfaceBounds,
          localScreenShareMaxBounds,
          presenter,
          allowCanvas2dFallback,
          schedulePresenterRestart,
        );
        const drawFinishedAtMs = performance.now();
        recordPresentationCallback(
          presented.trackId,
          drawFinishedAtMs - drawStartedAtMs,
        );
        const targetRate = effectiveLocalPreviewTargetRate();
        if (presentationResult === "presented") {
          const deadlineLatenessMs = Math.max(0, now - presented.renderDeadlineMs);
          const drawDurationMs = Math.max(0, drawFinishedAtMs - drawStartedAtMs);
          const oneRefreshMs = telemetry.oneRefreshThresholdMs();
          const effectiveRate =
            adaptiveThinner.effectiveFrameRateMillihertz(targetRate);
          const cadenceStepMs = useDisplayCadence && cadenceDecision !== null
            ? localDisplayCadence.maxCadenceStepMs()
            : null;
          const telemetryThresholdMs = cadenceStepMs !== null
            ? cadenceStepMs + oneRefreshMs
            : undefined;
          telemetry.record(now, presented, undefined, telemetryThresholdMs);
          recordPresented(now, presented);
          const overloaded = isLocalPreviewPresentationOverloaded({
            unscheduledLocal: isUnscheduledLocalFrame(presented),
            scheduledDeadline: hasScheduledRenderDeadline(presented),
            deadlineLatenessMs,
            drawDurationMs,
            oneRefreshMs,
            cadenceStepMs,
            effectiveRateMillihertz: effectiveRate,
          });
          if (overloaded) {
            adaptiveThinner.recordOverload(
              "late",
              drawFinishedAtMs,
              targetRate,
            );
          } else {
            adaptiveThinner.checkRecovery(
              drawFinishedAtMs,
              targetRate,
            );
          }
          onFramePresented?.(now);
        } else if (presentationResult === "backpressured") {
          recordGpuBackpressureDrop(presented.trackId);
          adaptiveThinner.recordOverload(
            "backpressured",
            drawFinishedAtMs,
            targetRate,
          );
        }
      }
      if (!isPaused && !document.hidden) {
        animationFrameId = requestAnimationFrame(presentDueFrame);
      }
    };

    const canvas = targetCanvasRef.current;
    let resizeObserver: ResizeObserver | null = null;
    if (canvas) {
      const updateSurfaceBounds = (width: number, height: number) => {
        surfaceBounds.width = Number.isFinite(width) && width > 0 ? width : 0;
        surfaceBounds.height = Number.isFinite(height) && height > 0 ? height : 0;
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
    startHealthMonitor();
    const handleVisibilityChange = () => {
      if (isPaused) return;
      if (document.hidden) {
        if (animationFrameId !== null) cancelAnimationFrame(animationFrameId);
        animationFrameId = null;
        telemetry.resetRefreshTracking();
        timeline.discard();
        clearFrameLeaseTimer();
      } else {
        animationFrameId ??= requestAnimationFrame(presentDueFrame);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      pauseControllerRef.current = null;
      presenterGeneration += 1;
      stopFrameSubscription();
      stopHealthMonitor();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (presenterRestartTimer !== null) {
        window.clearTimeout(presenterRestartTimer);
      }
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
    track.local,
    track.source,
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
  maxBounds: PresentationSurfaceBounds | undefined,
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
      maxBounds,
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
  maxBounds?: PresentationSurfaceBounds,
): [number, number] {
  if (compact) {
    return containedSize(
      naturalWidth,
      naturalHeight,
      COMPACT_MAX_WIDTH,
      COMPACT_MAX_HEIGHT,
    );
  }
  const rawMaxWidth = surfaceBounds.width * devicePixelRatio;
  const rawMaxHeight = surfaceBounds.height * devicePixelRatio;
  let maxWidth = Number.isFinite(rawMaxWidth) ? Math.round(rawMaxWidth) : 0;
  let maxHeight = Number.isFinite(rawMaxHeight) ? Math.round(rawMaxHeight) : 0;
  const hasValidMaxBounds = maxBounds !== undefined
    && Number.isFinite(maxBounds.width)
    && Number.isFinite(maxBounds.height)
    && maxBounds.width > 0
    && maxBounds.height > 0;
  if (maxWidth <= 0 || maxHeight <= 0) {
    if (!hasValidMaxBounds) return [naturalWidth, naturalHeight];
    maxWidth = Math.max(1, Math.round(maxBounds.width));
    maxHeight = Math.max(1, Math.round(maxBounds.height));
  } else if (hasValidMaxBounds) {
    maxWidth = Math.min(maxWidth, Math.max(1, Math.round(maxBounds.width)));
    maxHeight = Math.min(maxHeight, Math.max(1, Math.round(maxBounds.height)));
  }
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
