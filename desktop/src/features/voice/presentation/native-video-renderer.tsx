import { useCallback, type RefObject } from "react";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import { NativeVideoCanvas } from "./native-video-canvas";
import { NativeVideoReceiveStatus, useNativeVideoReceiveStatus } from "./native-video-receive-status";

interface NativeVideoRendererProps {
  className?: string;
  elementRef?: RefObject<HTMLCanvasElement | HTMLVideoElement | null>;
  onFramePresented?: (
    presentationTime: number,
    metadata?: VideoFrameCallbackMetadata,
  ) => void;
  track: NativeVoiceVideoTrack;
}

/**
 * Electron shared-texture frames are rendered through WebGPU. Feeding those
 * imported frames into MediaStreamTrackGenerator crashes Chromium's
 * VideoFrameCompositor on macOS, while WebGPU is Electron's supported managed
 * shared-texture consumer path.
 */
export function NativeVideoRenderer({
  className,
  elementRef,
  onFramePresented,
  track,
}: NativeVideoRendererProps) {
  const status = useNativeVideoReceiveStatus(track);
  const { onPresented } = status;
  const present = useCallback((now: number) => {
    onPresented(now);
    onFramePresented?.(now);
  }, [onPresented, onFramePresented]);
  return (
    <>
      <NativeVideoCanvas
        canvasRef={elementRef as RefObject<HTMLCanvasElement | null> | undefined}
        className={className}
        onFramePresented={present}
        track={track}
      />
      <NativeVideoReceiveStatus failure={status.failure} />
    </>
  );
}
