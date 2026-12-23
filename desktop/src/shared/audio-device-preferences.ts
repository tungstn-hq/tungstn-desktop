import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  type AudioDeviceInventory,
} from "./audio-device-types";

type AudioDevicePreferenceListener = (deviceId: string) => void;
type VideoDevicePreferenceListener = (deviceId: string) => void;

let preferredAudioInputDeviceId = SYSTEM_DEFAULT_AUDIO_DEVICE_ID;
let activeAudioInputDeviceId = SYSTEM_DEFAULT_AUDIO_DEVICE_ID;
let preferredAudioOutputDeviceId = SYSTEM_DEFAULT_AUDIO_DEVICE_ID;
let activeAudioOutputDeviceId = SYSTEM_DEFAULT_AUDIO_DEVICE_ID;
let preferredVideoInputDeviceId = SYSTEM_DEFAULT_VIDEO_DEVICE_ID;
let temporaryAudioInputFallback: {
  missingDeviceId: string;
  fallbackDeviceId: string;
} | null = null;
let temporaryAudioOutputFallback: {
  missingDeviceId: string;
  fallbackDeviceId: string;
} | null = null;

const inputDeviceListeners = new Set<AudioDevicePreferenceListener>();
const outputDeviceListeners = new Set<AudioDevicePreferenceListener>();
const videoInputDeviceListeners = new Set<VideoDevicePreferenceListener>();

export function normalizeAudioDevicePreference(value: unknown): string {
  if (typeof value !== "string") return SYSTEM_DEFAULT_AUDIO_DEVICE_ID;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.toLowerCase() === SYSTEM_DEFAULT_AUDIO_DEVICE_ID ||
    trimmed === "index:0"
  ) {
    return SYSTEM_DEFAULT_AUDIO_DEVICE_ID;
  }
  return trimmed;
}

export function isSystemDefaultAudioDeviceId(deviceId: string): boolean {
  return (
    normalizeAudioDevicePreference(deviceId) === SYSTEM_DEFAULT_AUDIO_DEVICE_ID
  );
}

export function normalizeVideoDevicePreference(value: unknown): string {
  if (typeof value !== "string") return SYSTEM_DEFAULT_VIDEO_DEVICE_ID;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : SYSTEM_DEFAULT_VIDEO_DEVICE_ID;
}

export function isSystemDefaultVideoDeviceId(deviceId: string): boolean {
  return (
    normalizeVideoDevicePreference(deviceId) === SYSTEM_DEFAULT_VIDEO_DEVICE_ID
  );
}

export function getPreferredAudioInputDeviceId(): string {
  return preferredAudioInputDeviceId;
}

export function getActiveAudioInputDeviceId(): string {
  return activeAudioInputDeviceId;
}

function setActiveAudioInputDeviceId(deviceId: string): void {
  const normalized = normalizeAudioDevicePreference(deviceId);
  if (activeAudioInputDeviceId === normalized) return;
  activeAudioInputDeviceId = normalized;
  inputDeviceListeners.forEach((listener) => listener(normalized));
}

export function setPreferredAudioInputDeviceId(deviceId: unknown): void {
  const normalized = normalizeAudioDevicePreference(deviceId);
  const preferredChanged = preferredAudioInputDeviceId !== normalized;
  preferredAudioInputDeviceId = normalized;
  if (
    !temporaryAudioInputFallback ||
    temporaryAudioInputFallback.missingDeviceId !== normalized
  ) {
    temporaryAudioInputFallback = null;
    setActiveAudioInputDeviceId(normalized);
  } else if (preferredChanged) {
    inputDeviceListeners.forEach((listener) =>
      listener(activeAudioInputDeviceId),
    );
  }
}

export function subscribePreferredAudioInputDeviceChange(
  listener: AudioDevicePreferenceListener,
): () => void {
  inputDeviceListeners.add(listener);
  return () => inputDeviceListeners.delete(listener);
}

export function getPreferredAudioOutputDeviceId(): string {
  return preferredAudioOutputDeviceId;
}

export function getActiveAudioOutputDeviceId(): string {
  return activeAudioOutputDeviceId;
}

function setActiveAudioOutputDeviceId(deviceId: string): void {
  const normalized = normalizeAudioDevicePreference(deviceId);
  if (activeAudioOutputDeviceId === normalized) return;
  activeAudioOutputDeviceId = normalized;
  outputDeviceListeners.forEach((listener) => listener(normalized));
}

export function setPreferredAudioOutputDeviceId(deviceId: unknown): void {
  const normalized = normalizeAudioDevicePreference(deviceId);
  const preferredChanged = preferredAudioOutputDeviceId !== normalized;
  preferredAudioOutputDeviceId = normalized;
  if (
    !temporaryAudioOutputFallback ||
    temporaryAudioOutputFallback.missingDeviceId !== normalized
  ) {
    temporaryAudioOutputFallback = null;
    setActiveAudioOutputDeviceId(normalized);
  } else if (preferredChanged) {
    outputDeviceListeners.forEach((listener) =>
      listener(activeAudioOutputDeviceId),
    );
  }
}

export function subscribePreferredAudioOutputDeviceChange(
  listener: AudioDevicePreferenceListener,
): () => void {
  outputDeviceListeners.add(listener);
  return () => outputDeviceListeners.delete(listener);
}

export function getPreferredVideoInputDeviceId(): string {
  return preferredVideoInputDeviceId;
}

export function setPreferredVideoInputDeviceId(deviceId: unknown): void {
  const normalized = normalizeVideoDevicePreference(deviceId);
  if (preferredVideoInputDeviceId === normalized) return;
  preferredVideoInputDeviceId = normalized;
  videoInputDeviceListeners.forEach((listener) => listener(normalized));
}

export function subscribePreferredVideoInputDeviceChange(
  listener: VideoDevicePreferenceListener,
): () => void {
  videoInputDeviceListeners.add(listener);
  return () => videoInputDeviceListeners.delete(listener);
}

export function getAudioInputDeviceConstraint(
  deviceId = activeAudioInputDeviceId,
): ConstrainDOMString | undefined {
  const normalized = normalizeAudioDevicePreference(deviceId);
  if (isSystemDefaultAudioDeviceId(normalized)) return undefined;
  return { exact: normalized };
}

export function getLiveKitAudioInputDeviceSelection(
  deviceId = activeAudioInputDeviceId,
): { deviceId: string; exact: boolean } {
  const normalized = normalizeAudioDevicePreference(deviceId);
  if (isSystemDefaultAudioDeviceId(normalized)) {
    return { deviceId: SYSTEM_DEFAULT_AUDIO_DEVICE_ID, exact: false };
  }
  return { deviceId: normalized, exact: true };
}

export function setTemporaryAudioInputFallback(
  missingDeviceId: unknown,
  fallbackDeviceId: unknown,
): void {
  const normalizedMissing = normalizeAudioDevicePreference(missingDeviceId);
  const normalizedFallback = normalizeAudioDevicePreference(fallbackDeviceId);
  temporaryAudioInputFallback = {
    missingDeviceId: normalizedMissing,
    fallbackDeviceId: normalizedFallback,
  };
  setActiveAudioInputDeviceId(normalizedFallback);
}

export function reconcileAudioInputDevices(
  inventory: Pick<AudioDeviceInventory, "inputs">,
): void {
  const preferred = normalizeAudioDevicePreference(preferredAudioInputDeviceId);
  const hasPreferred =
    isSystemDefaultAudioDeviceId(preferred) ||
    inventory.inputs.some(
      (device) => normalizeAudioDevicePreference(device.deviceId) === preferred,
    );
  if (!temporaryAudioInputFallback && !hasPreferred) {
    setTemporaryAudioInputFallback(
      preferred,
      inventory.inputs.find(
        (device) =>
          !device.isSystemDefault &&
          normalizeAudioDevicePreference(device.deviceId) !== preferred,
      )?.deviceId ?? SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
    );
    return;
  }
  if (!temporaryAudioInputFallback) return;
  if (isSystemDefaultAudioDeviceId(preferred)) {
    temporaryAudioInputFallback = null;
    setActiveAudioInputDeviceId(preferred);
    return;
  }
  if (!hasPreferred) return;
  temporaryAudioInputFallback = null;
  setActiveAudioInputDeviceId(preferred);
}

export function getVideoInputDeviceConstraint(
  deviceId = preferredVideoInputDeviceId,
): ConstrainDOMString | undefined {
  const normalized = normalizeVideoDevicePreference(deviceId);
  if (isSystemDefaultVideoDeviceId(normalized)) return undefined;
  return { exact: normalized };
}

export function getLiveKitVideoInputDeviceSelection(
  deviceId = preferredVideoInputDeviceId,
): { deviceId: string; exact: boolean } {
  const normalized = normalizeVideoDevicePreference(deviceId);
  if (isSystemDefaultVideoDeviceId(normalized)) {
    return { deviceId: SYSTEM_DEFAULT_VIDEO_DEVICE_ID, exact: false };
  }
  return { deviceId: normalized, exact: true };
}

export function getAudioOutputSinkId(
  deviceId = activeAudioOutputDeviceId,
): string {
  const normalized = normalizeAudioDevicePreference(deviceId);
  return isSystemDefaultAudioDeviceId(normalized) ? "" : normalized;
}

export function setTemporaryAudioOutputFallback(
  missingDeviceId: unknown,
  fallbackDeviceId: unknown,
): void {
  const normalizedMissing = normalizeAudioDevicePreference(missingDeviceId);
  const normalizedFallback = normalizeAudioDevicePreference(fallbackDeviceId);
  temporaryAudioOutputFallback = {
    missingDeviceId: normalizedMissing,
    fallbackDeviceId: normalizedFallback,
  };
  setActiveAudioOutputDeviceId(normalizedFallback);
}

export function reconcileAudioOutputDevices(
  inventory: Pick<AudioDeviceInventory, "outputs">,
): void {
  const preferred = normalizeAudioDevicePreference(preferredAudioOutputDeviceId);
  const hasPreferred =
    isSystemDefaultAudioDeviceId(preferred) ||
    inventory.outputs.some(
      (device) => normalizeAudioDevicePreference(device.deviceId) === preferred,
    );
  if (!temporaryAudioOutputFallback && !hasPreferred) {
    setTemporaryAudioOutputFallback(
      preferred,
      inventory.outputs.find(
        (device) =>
          !device.isSystemDefault &&
          normalizeAudioDevicePreference(device.deviceId) !== preferred,
      )?.deviceId ?? SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
    );
    return;
  }
  if (!temporaryAudioOutputFallback) return;
  if (isSystemDefaultAudioDeviceId(preferred)) {
    temporaryAudioOutputFallback = null;
    setActiveAudioOutputDeviceId(preferred);
    return;
  }
  if (!hasPreferred) return;
  temporaryAudioOutputFallback = null;
  setActiveAudioOutputDeviceId(preferred);
}
