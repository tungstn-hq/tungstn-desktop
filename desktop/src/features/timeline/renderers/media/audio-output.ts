import { useCallback, useEffect, useRef } from "react";
import {
  applyAudioOutputDeviceToMediaElement,
  getPreferredAudioOutputDeviceId,
  subscribePreferredAudioOutputDeviceChange,
} from "@/shared/audio-device-service";

export function usePreferredAudioOutput<T extends HTMLMediaElement>() {
  const elementRef = useRef<T | null>(null);

  const ref = useCallback((element: T | null) => {
    elementRef.current = element;
    if (!element) return;
    void applyAudioOutputDeviceToMediaElement(element).catch(() => false);
  }, []);

  useEffect(() => {
    const apply = (deviceId = getPreferredAudioOutputDeviceId()) => {
      const element = elementRef.current;
      if (!element) return;
      void applyAudioOutputDeviceToMediaElement(element, deviceId).catch(
        () => false,
      );
    };

    return subscribePreferredAudioOutputDeviceChange(apply);
  }, []);

  return ref;
}
