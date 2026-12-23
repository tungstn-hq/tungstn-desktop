import type { NativeVideoReceiverProfileSnapshot } from "../presentation/native-video-receiver-profile";
import { useNativeMediaRuntimeStore } from "../state/native-media-runtime-store";
import {
  counterDelta, intervalDistribution, intervalSamples, LOCAL_PREVIEW_TRACK_ID,
  LocalPreviewObservation, requireMacosCapture, summarizeMacosCapture, validateCaptureContinuity,
} from "./macos-capture-diagnostics";

let profiling = false;

interface ProfileOptions {
  durationMs?: number;
  signal?: AbortSignal;
}

/**
 * Explicit dev-console entry point. No production caller, source selection, receiver
 * subscription, diagnostic reset, or permanent global instrumentation is installed.
 */
export async function profileMacosLocalPreview({ durationMs = 30_000, signal }: ProfileOptions = {}) {
  if (!import.meta.env.DEV) throw new Error("Local preview profiling is development-only");
  if (!Number.isFinite(durationMs) || durationMs < 1_000 || durationMs > 60_000) {
    throw new Error("Profile duration must be between 1000 and 60000 ms");
  }
  signal?.throwIfAborted();
  if (profiling) throw new Error("A local preview profile is already active");
  const first = requireMacosCapture(useNativeMediaRuntimeStore.getState().screenShare).update;
  const profileApi = (globalThis as typeof globalThis & {
    __tungstnNativeVideoProfile?: {
      snapshot(trackId: string): NativeVideoReceiverProfileSnapshot | null;
    };
  }).__tungstnNativeVideoProfile;
  const previewBefore = profileApi?.snapshot(LOCAL_PREVIEW_TRACK_ID) ?? null;
  const observation = new LocalPreviewObservation();
  const refreshIntervals = intervalSamples();
  const startedMs = performance.now();
  const visibilitySamples = [localPreviewVisible()];
  let latest = first;
  let previousRefreshMs: number | null = null;
  let refreshId: number | undefined;
  let intervalId: ReturnType<typeof setInterval> | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let documentWasHidden = document.hidden;
  let failure: (reason: unknown) => void = () => undefined;
  const abort = () => failure(signal?.reason ?? new DOMException("Profile aborted", "AbortError"));
  const visibilityChanged = () => { documentWasHidden ||= document.hidden; };
  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== window) return;
    if (event.origin !== "" && event.origin !== window.location.origin) return;
    try { observation.observe(event.data, performance.now()); } catch (error) { failure(error); }
  };
  const refresh = (nowMs: number) => {
    if (previousRefreshMs !== null && nowMs > previousRefreshMs) {
      refreshIntervals.push(nowMs - previousRefreshMs);
    }
    previousRefreshMs = nowMs;
    refreshId = requestAnimationFrame(refresh);
  };
  profiling = true;
  try {
    await new Promise<void>((resolve, reject) => {
      failure = reject;
      window.addEventListener("message", receive);
      document.addEventListener("visibilitychange", visibilityChanged);
      signal?.addEventListener("abort", abort, { once: true });
      unsubscribe = useNativeMediaRuntimeStore.subscribe((state) => {
        try {
          const next = requireMacosCapture(state.screenShare).update;
          validateCaptureContinuity(latest, next);
          latest = next;
        } catch (error) { reject(error); }
      });
      refreshId = requestAnimationFrame(refresh);
      intervalId = setInterval(() => {
        // A delayed timer does not authorize unbounded samples or claim continuous visibility.
        try {
          if (visibilitySamples.length < 61) visibilitySamples.push(localPreviewVisible());
        } catch (error) { reject(error); }
      }, 1_000);
      timeoutId = setTimeout(resolve, durationMs);
    });
    const elapsedSeconds = (performance.now() - startedMs) / 1_000;
    visibilitySamples.push(localPreviewVisible());
    const previewAfter = profileApi?.snapshot(LOCAL_PREVIEW_TRACK_ID) ?? null;
    const native = summarizeMacosCapture(first, latest);
    if (Math.abs(native.elapsedSeconds - elapsedSeconds) > 2.5) {
      throw new Error("Native metrics were stale or discontinuous during the profile; repeat after warm-up");
    }
    const local = observation.snapshot();
    return {
      elapsedSeconds, native,
      local: { ...local, arrivalFps: local.frames / elapsedSeconds },
      // Existing distributions are rolling history, NOT fresh measurement-window percentiles.
      preview: previewBefore && previewAfter ? {
        presentedFps: counterDelta(previewBefore.counters.presented, previewAfter.counters.presented) / elapsedSeconds,
        superseded: counterDelta(previewBefore.counters.superseded, previewAfter.counters.superseded),
        gpuDrops: counterDelta(previewBefore.counters.gpuBackpressureDrops, previewAfter.counters.gpuBackpressureDrops),
        queueOverflow: counterDelta(previewBefore.counters.queueOverflowDrops, previewAfter.counters.queueOverflowDrops),
        recentPresentationIntervalMs: previewAfter.distributions.presentationIntervalMs,
        recentDrawMs: previewAfter.distributions.presentationCallbackMs,
        recentQueueDepth: previewAfter.distributions.queueDepth,
      } : null,
      recentRefreshIntervalMs: intervalDistribution(refreshIntervals),
      visibility: {
        documentWasHidden, samples: visibilitySamples.length,
        visibleSamples: visibilitySamples.filter(Boolean).length,
        visibleAtEverySample: visibilitySamples.every(Boolean),
      },
    };
  } finally {
    window.removeEventListener("message", receive);
    document.removeEventListener("visibilitychange", visibilityChanged);
    signal?.removeEventListener("abort", abort);
    unsubscribe?.();
    if (refreshId !== undefined) cancelAnimationFrame(refreshId);
    if (intervalId !== undefined) clearInterval(intervalId);
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    profiling = false;
  }
}

function localPreviewVisible(): boolean {
  if (document.hidden) return false;
  return Array.from(document.querySelectorAll<HTMLCanvasElement>(
    'canvas[data-native-video-frame-source="screen_share"]',
  )).some((canvas) => canvas.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    && canvas.getBoundingClientRect().width > 0 && canvas.getBoundingClientRect().height > 0);
}
