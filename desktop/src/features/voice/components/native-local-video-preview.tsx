import { useCallback, useRef, type ComponentProps } from "react";
import { setRoomVoiceScreenSharePreviewEnabled } from "@/core/bridge/voip";
import { useLocalPreviewVisibility } from "../hooks/use-local-preview-visibility";
import {
  NativeVideoCanvas,
  type NativeVideoFrameSubscriber,
} from "../presentation/native-video-canvas";
import {
  subscribeEncodedVideoPreviewFrames,
  type EncodedVideoPreviewFrame,
} from "../presentation/encoded-video-shadow-decoder";
import {
  releasePresentedVideoFrame,
  subscribeNativeVideoFrames,
  type NativePresentedVideoFrame,
} from "../presentation/native-video-frames";
import { nativeLocalPreviewFrameRate } from "../presentation/local-preview-rate";
import {
  selectScreenShareRuntime,
  useNativeMediaRuntimeStore,
} from "../state/native-media-runtime-store";

type NativeLocalVideoPreviewProps = Omit<
  ComponentProps<typeof NativeVideoCanvas>,
  "localPreviewFrameRateMillihertz" | "subscribeFrames"
> & { sessionId: string | null };

const NATIVE_PREVIEW_RECENCY_MS = 500;
const activePreviewConsumers = new Map<string, Set<symbol>>();

function registerPreviewConsumer(sessionId: string, consumerId: symbol): boolean {
  let consumers = activePreviewConsumers.get(sessionId);
  if (!consumers) {
    consumers = new Set<symbol>();
    activePreviewConsumers.set(sessionId, consumers);
  }
  const wasEmpty = consumers.size === 0;
  consumers.add(consumerId);
  return wasEmpty && consumers.size === 1;
}

function unregisterPreviewConsumer(sessionId: string, consumerId: symbol): boolean {
  const consumers = activePreviewConsumers.get(sessionId);
  if (!consumers || !consumers.delete(consumerId)) return false;
  if (consumers.size > 0) return false;
  activePreviewConsumers.delete(sessionId);
  return true;
}

/** Keep high-frequency runtime counters out of the canvas and structural voice state. */
export function NativeLocalVideoPreview({
  canvasRef,
  paused = false,
  sessionId,
  ...props
}: NativeLocalVideoPreviewProps) {
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const resolvedCanvasRef = canvasRef ?? fallbackCanvasRef;
  const consumerIdRef = useRef<symbol | null>(null);
  if (consumerIdRef.current === null) {
    consumerIdRef.current = Symbol("local-preview");
  }
  const consumerId = consumerIdRef.current;

  const visibility = useLocalPreviewVisibility({
    enabled: true,
    manuallyPaused: paused,
    pauseWhenUnfocused: false,
    targetRef: resolvedCanvasRef,
  });
  const effectivePaused = paused || visibility.paused;

  const frameRate = useNativeMediaRuntimeStore((state) => nativeLocalPreviewFrameRate(
    props.track,
    selectScreenShareRuntime(state, sessionId),
  ));

  const subscribeFrames = useCallback<NativeVideoFrameSubscriber>((trackId, listener) => {
    let nativeModeActive = false;
    let lastNativeFrameAtMs = 0;
    let lastEncodedEpoch: string | null = null;
    let suppressedEncodedEpoch: string | null = null;
    const isNativeRecentlyActive = () => {
      if (!nativeModeActive) return false;
      const elapsedMs = performance.now() - lastNativeFrameAtMs;
      return elapsedMs >= 0 && elapsedMs < NATIVE_PREVIEW_RECENCY_MS;
    };
    const requestKeyFrame = () => {
      if (isNativeRecentlyActive()) return;
      if (sessionId) {
        void setRoomVoiceScreenSharePreviewEnabled(sessionId, true).catch(() => undefined);
      }
    };
    const wrappedNativeListener = (frame: NativePresentedVideoFrame) => {
      if (!nativeModeActive) {
        suppressedEncodedEpoch = lastEncodedEpoch;
      }
      nativeModeActive = true;
      lastNativeFrameAtMs = performance.now();
      listener(frame);
    };
    const wrappedEncodedListener = (frame: EncodedVideoPreviewFrame) => {
      if (nativeModeActive) {
        const isStaleOverlap =
          (suppressedEncodedEpoch !== null
            && frame.presentationEpoch === suppressedEncodedEpoch)
          || isNativeRecentlyActive();
        if (isStaleOverlap) {
          releasePresentedVideoFrame(frame);
          return;
        }
        nativeModeActive = false;
        suppressedEncodedEpoch = null;
      }
      lastEncodedEpoch = frame.presentationEpoch;
      listener(frame);
    };
    const unsubscribeNative = subscribeNativeVideoFrames(
      trackId,
      wrappedNativeListener,
    );
    const unsubscribeEncoded = subscribeEncodedVideoPreviewFrames(
      trackId,
      wrappedEncodedListener,
      requestKeyFrame,
    );
    if (!sessionId) {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        unsubscribeNative();
        unsubscribeEncoded();
      };
    }

    // Presenter initialization is asynchronous. Register the decoder's consumer
    // before resuming the stream, or its requested keyframe can arrive too early.
    if (registerPreviewConsumer(sessionId, consumerId)) {
      requestKeyFrame();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unsubscribeNative();
      unsubscribeEncoded();
      if (unregisterPreviewConsumer(sessionId, consumerId)) {
        void setRoomVoiceScreenSharePreviewEnabled(sessionId, false).catch(() => undefined);
      }
    };
  }, [consumerId, sessionId]);

  return (
    <NativeVideoCanvas
      {...props}
      canvasRef={resolvedCanvasRef}
      localPreviewFrameRateMillihertz={frameRate}
      paused={effectivePaused}
      subscribeFrames={subscribeFrames}
    />
  );
}
