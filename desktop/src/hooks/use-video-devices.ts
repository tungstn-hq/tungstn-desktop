import { useCallback, useEffect, useState } from "react";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import {
  SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  type VideoDeviceInventory,
  listVideoInputDevices,
  requestVideoInputDevicePermission,
  setPreferredVideoInputDeviceId,
} from "@/shared/audio-device-service";

interface VideoDeviceInventoryState extends VideoDeviceInventory {
  isLoading: boolean;
  isRequestingPermission: boolean;
  error: string | null;
}

const FALLBACK_INVENTORY: VideoDeviceInventory = {
  inputs: [
    {
      deviceId: SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
      kind: "videoinput",
      isSystemDefault: true,
      label: "System default camera",
    },
  ],
  hasDeviceLabels: false,
};

export function useApplyVideoDevicePreferences() {
  const videoInputDevice = usePreference<string>(
    preferenceKeys.videoInputDeviceId,
    SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  );

  useEffect(() => {
    setPreferredVideoInputDeviceId(videoInputDevice.value);
  }, [videoInputDevice.value]);
}

export function useVideoDeviceInventory(): VideoDeviceInventoryState & {
  refresh: () => Promise<void>;
  requestPermission: () => Promise<void>;
} {
  const [state, setState] = useState<VideoDeviceInventoryState>({
    ...FALLBACK_INVENTORY,
    isLoading: true,
    isRequestingPermission: false,
    error: null,
  });

  const refresh = useCallback(async () => {
    setState((current) => ({ ...current, isLoading: true, error: null }));
    try {
      const inventory = await listVideoInputDevices();
      setState((current) => ({
        ...current,
        ...inventory,
        isLoading: false,
        error: null,
      }));
    } catch (error) {
      setState((current) => ({
        ...current,
        isLoading: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, []);

  const requestPermission = useCallback(async () => {
    setState((current) => ({
      ...current,
      isRequestingPermission: true,
      error: null,
    }));
    try {
      await requestVideoInputDevicePermission();
      await refresh();
    } catch (error) {
      setState((current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setState((current) => ({
        ...current,
        isRequestingPermission: false,
      }));
    }
  }, [refresh]);

  useEffect(() => {
    void refresh();

    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return undefined;
    const handleDeviceChange = () => {
      void refresh();
    };
    mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => mediaDevices.removeEventListener("devicechange", handleDeviceChange);
  }, [refresh]);

  return {
    ...state,
    refresh,
    requestPermission,
  };
}
