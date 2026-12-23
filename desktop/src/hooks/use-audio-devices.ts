import { useCallback, useEffect, useState } from "react";
import * as voipBridge from "@/core/bridge/voip";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  type AudioDeviceInventory,
  type AudioDeviceOption,
  isSystemDefaultAudioDeviceId,
  normalizeAudioDevicePreference,
  reconcileAudioInputDevices,
  reconcileAudioOutputDevices,
  setPreferredAudioInputDeviceId,
  setPreferredAudioOutputDeviceId,
  updateCachedNativeAudioOutputs,
} from "@/shared/audio-device-service";

interface AudioDeviceInventoryState extends AudioDeviceInventory {
  isLoading: boolean;
  isRequestingPermission: boolean;
  error: string | null;
}

const FALLBACK_INVENTORY: AudioDeviceInventory = {
  inputs: [
    {
      deviceId: SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
      kind: "audioinput",
      isSystemDefault: true,
      label: "System default microphone",
    },
  ],
  outputs: [
    {
      deviceId: SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
      kind: "audiooutput",
      isSystemDefault: true,
      label: "System default output",
    },
  ],
  hasDeviceLabels: false,
};

function buildNativeDeviceOptions(
  defaultOption: AudioDeviceOption,
  devices: readonly { id: string; name: string }[],
  kind: AudioDeviceOption["kind"],
): AudioDeviceOption[] {
  const options: AudioDeviceOption[] = [defaultOption];
  const seen = new Set<string>([SYSTEM_DEFAULT_AUDIO_DEVICE_ID]);

  for (const device of devices) {
    const normalizedId = normalizeAudioDevicePreference(device.id);
    if (isSystemDefaultAudioDeviceId(normalizedId) || seen.has(normalizedId)) {
      continue;
    }
    seen.add(normalizedId);
    options.push({
      deviceId: normalizedId,
      kind,
      isSystemDefault: false,
      label: device.name,
    });
  }

  return options;
}

async function listNativeAudioDevices(): Promise<AudioDeviceInventory> {
  const devices = await voipBridge.getNativeVoiceAudioDevices();
  const nativeOutputs = devices
    .filter((device) => device.kind === "output")
    .map((device) => ({ id: device.id, name: device.name }));
  updateCachedNativeAudioOutputs(nativeOutputs);
  return {
    inputs: buildNativeDeviceOptions(
      FALLBACK_INVENTORY.inputs[0]!,
      devices.filter((device) => device.kind === "input"),
      "audioinput",
    ),
    outputs: buildNativeDeviceOptions(
      FALLBACK_INVENTORY.outputs[0]!,
      nativeOutputs,
      "audiooutput",
    ),
    hasDeviceLabels: true,
  };
}

export function useApplyAudioDevicePreferences() {
  const audioInputDevice = usePreference<string>(
    preferenceKeys.audioInputDeviceId,
    SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  );
  const audioOutputDevice = usePreference<string>(
    preferenceKeys.audioOutputDeviceId,
    SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  );

  useEffect(() => {
    setPreferredAudioInputDeviceId(audioInputDevice.value);
  }, [audioInputDevice.value]);

  useEffect(() => {
    setPreferredAudioOutputDeviceId(audioOutputDevice.value);
  }, [audioOutputDevice.value]);

}

export function useAudioDeviceInventory(): AudioDeviceInventoryState & {
  refresh: () => Promise<void>;
  requestPermission: () => Promise<void>;
} {
  const [state, setState] = useState<AudioDeviceInventoryState>({
    ...FALLBACK_INVENTORY,
    isLoading: true,
    isRequestingPermission: false,
    error: null,
  });

  const refresh = useCallback(async () => {
    setState((current) => ({ ...current, isLoading: true, error: null }));
    try {
      const inventory = await listNativeAudioDevices();
      reconcileAudioInputDevices(inventory);
      reconcileAudioOutputDevices(inventory);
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
