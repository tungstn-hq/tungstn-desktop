import { useCallback, type ComponentProps } from "react";
import { setRoomVoiceScreenSharePreviewEnabled } from "@/core/bridge/voip";
import {
  NativeVideoCanvas,
  type NativeVideoFrameSubscriber,
} from "../presentation/native-video-canvas";
import { subscribeEncodedVideoPreviewFrames } from "../presentation/encoded-video-shadow-decoder";
import { nativeLocalPreviewFrameRate } from "../presentation/local-preview-rate";
import {
  selectScreenShareRuntime,
  useNativeMediaRuntimeStore,
} from "../state/native-media-runtime-store";

type NativeLocalVideoPreviewProps = Omit<
  ComponentProps<typeof NativeVideoCanvas>,
  "localPreviewFrameRateMillihertz" | "subscribeFrames"
> & { sessionId: string | null };

const previewConsumers = new Map<string, number>();

/** Keep high-frequency runtime counters out of the canvas and structural voice state. */
export function NativeLocalVideoPreview({ sessionId, ...props }: NativeLocalVideoPreviewProps) {
  const frameRate = useNativeMediaRuntimeStore((state) => nativeLocalPreviewFrameRate(
    props.track,
    selectScreenShareRuntime(state, sessionId),
  ));
  const subscribeFrames = useCallback<NativeVideoFrameSubscriber>((trackId, listener) => {
    const requestKeyFrame = () => {
      if (sessionId) {
        void setRoomVoiceScreenSharePreviewEnabled(sessionId, true).catch(() => undefined);
      }
    };
    const unsubscribe = subscribeEncodedVideoPreviewFrames(trackId, listener, requestKeyFrame);
    if (!sessionId) return unsubscribe;

    // Presenter initialization is asynchronous. Register the decoder's consumer
    // before resuming the stream, or its requested keyframe can arrive too early.
    const consumers = previewConsumers.get(sessionId) ?? 0;
    previewConsumers.set(sessionId, consumers + 1);
    if (consumers === 0) {
      requestKeyFrame();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unsubscribe();
      const remaining = (previewConsumers.get(sessionId) ?? 1) - 1;
      if (remaining > 0) {
        previewConsumers.set(sessionId, remaining);
      } else {
        previewConsumers.delete(sessionId);
        void setRoomVoiceScreenSharePreviewEnabled(sessionId, false).catch(() => undefined);
      }
    };
  }, [sessionId]);
  return (
    <NativeVideoCanvas
      {...props}
      localPreviewFrameRateMillihertz={frameRate}
      subscribeFrames={subscribeFrames}
    />
  );
}
