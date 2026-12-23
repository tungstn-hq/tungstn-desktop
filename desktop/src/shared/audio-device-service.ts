import * as voipBridge from "@/core/bridge/voip";
import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  type AudioDeviceInventory,
  type AudioDeviceOption,
  type VideoDeviceInventory,
  type VideoDeviceOption,
} from "./audio-device-types";
import {
  getActiveAudioOutputDeviceId,
  getPreferredAudioInputDeviceId,
  getPreferredAudioOutputDeviceId,
  isSystemDefaultAudioDeviceId,
  normalizeAudioDevicePreference,
  normalizeVideoDevicePreference,
  subscribePreferredAudioOutputDeviceChange,
} from "./audio-device-preferences";

export interface NativeAudioOutputDevice {
  id: string;
  name: string;
}

export type ChromiumMediaDeviceLike = Pick<
  MediaDeviceInfo,
  "deviceId" | "kind" | "label"
>;

export type EnumerateMediaDevices = () => Promise<
  readonly ChromiumMediaDeviceLike[]
>;

export {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  type AudioDeviceInventory,
  type AudioDeviceOption,
  type AudioDevicePreference,
  type VideoDeviceInventory,
  type VideoDeviceOption,
  type VideoDevicePreference,
} from "./audio-device-types";
export {
  getActiveAudioInputDeviceId,
  getActiveAudioOutputDeviceId,
  getAudioInputDeviceConstraint,
  getAudioOutputSinkId,
  getLiveKitAudioInputDeviceSelection,
  getLiveKitVideoInputDeviceSelection,
  getPreferredAudioInputDeviceId,
  getPreferredAudioOutputDeviceId,
  getPreferredVideoInputDeviceId,
  getVideoInputDeviceConstraint,
  isSystemDefaultAudioDeviceId,
  isSystemDefaultVideoDeviceId,
  normalizeAudioDevicePreference,
  normalizeVideoDevicePreference,
  reconcileAudioInputDevices,
  reconcileAudioOutputDevices,
  setPreferredAudioInputDeviceId,
  setPreferredAudioOutputDeviceId,
  setPreferredVideoInputDeviceId,
  setTemporaryAudioInputFallback,
  setTemporaryAudioOutputFallback,
  subscribePreferredAudioInputDeviceChange,
  subscribePreferredAudioOutputDeviceChange,
  subscribePreferredVideoInputDeviceChange,
} from "./audio-device-preferences";

type SinkableMediaElement = HTMLMediaElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type SinkableAudioContext = AudioContext & {
  setSinkId?: (sinkId: string | { type: "none" }) => Promise<void>;
};

const AUDIO_DEVICE_LABEL_PREFIX_RE =
  /^(?:default\s*-\s*|communications\s*-\s*|default\s*:\s*)/i;

let cachedNativeAudioOutputs: NativeAudioOutputDevice[] = [];
let nativeOutputsCacheVersion = 0;
let inFlightNativeOutputsFetch: Promise<readonly NativeAudioOutputDevice[]> | null =
  null;

interface DeviceChangeRegistryEntry {
  listeners: Set<() => void>;
  handler: () => void;
}

const deviceChangeRegistries = new WeakMap<
  MediaDevices,
  DeviceChangeRegistryEntry
>();

const sinkApplySeq = new WeakMap<AudioContext | HTMLMediaElement, number>();

function normalizeAudioDeviceLabel(label: string): string {
  let normalized = label.trim().replace(/\s+/g, " ");
  while (AUDIO_DEVICE_LABEL_PREFIX_RE.test(normalized)) {
    normalized = normalized.replace(AUDIO_DEVICE_LABEL_PREFIX_RE, "").trim();
  }
  return normalized.toLowerCase();
}

export function updateCachedNativeAudioOutputs(
  outputs: readonly NativeAudioOutputDevice[],
): void {
  nativeOutputsCacheVersion += 1;
  cachedNativeAudioOutputs = outputs.map((entry) => ({
    id: entry.id,
    name: entry.name,
  }));
}

export function getCachedNativeAudioOutputs(): readonly NativeAudioOutputDevice[] {
  return cachedNativeAudioOutputs;
}

function invalidateCachedNativeAudioOutputs(): void {
  nativeOutputsCacheVersion += 1;
  cachedNativeAudioOutputs = [];
  inFlightNativeOutputsFetch = null;
}

async function ensureNativeAudioOutputs(
  providedOutputs?: readonly NativeAudioOutputDevice[],
): Promise<readonly NativeAudioOutputDevice[]> {
  if (providedOutputs !== undefined) {
    return providedOutputs;
  }
  if (cachedNativeAudioOutputs.length > 0) {
    return cachedNativeAudioOutputs;
  }
  if (!inFlightNativeOutputsFetch) {
    const fetchVersion = nativeOutputsCacheVersion;
    const fetchPromise = voipBridge
      .getNativeVoiceAudioDevices()
      .then((devices) => {
        const outputs = devices
          .filter((device) => device.kind === "output")
          .map((device) => ({ id: device.id, name: device.name }));
        if (nativeOutputsCacheVersion === fetchVersion) {
          cachedNativeAudioOutputs = outputs;
        }
        return outputs;
      })
      .catch((error) => {
        console.debug(
          "[audio-device-service] Failed to fetch native audio outputs for sink resolution",
          error,
        );
        return [] as readonly NativeAudioOutputDevice[];
      })
      .finally(() => {
        if (inFlightNativeOutputsFetch === fetchPromise) {
          inFlightNativeOutputsFetch = null;
        }
      });
    inFlightNativeOutputsFetch = fetchPromise;
  }
  return inFlightNativeOutputsFetch;
}

export async function resolveChromiumAudioOutputSinkId(
  nativeDeviceId: string,
  nativeOutputs?: readonly NativeAudioOutputDevice[],
  enumerateDevices?: EnumerateMediaDevices,
): Promise<string> {
  const normalizedDeviceId = normalizeAudioDevicePreference(nativeDeviceId);
  if (isSystemDefaultAudioDeviceId(normalizedDeviceId)) {
    return "";
  }

  let enumerate: EnumerateMediaDevices | null = null;
  if (enumerateDevices) {
    enumerate = enumerateDevices;
  } else if (
    typeof navigator !== "undefined"
    && typeof navigator.mediaDevices?.enumerateDevices === "function"
  ) {
    enumerate = navigator.mediaDevices.enumerateDevices.bind(
      navigator.mediaDevices,
    );
  }

  if (!enumerate) {
    console.debug(
      "[audio-device-service] mediaDevices.enumerateDevices unavailable; falling back to system default output",
    );
    return "";
  }

  let devices: readonly ChromiumMediaDeviceLike[];
  try {
    devices = await enumerate();
  } catch (error) {
    console.debug(
      "[audio-device-service] Failed to enumerate Chromium audio outputs; falling back to system default output",
      error,
    );
    return "";
  }

  const chromiumOutputs = devices.filter(
    (device) => device.kind === "audiooutput",
  );

  const exactIdMatch = chromiumOutputs.find(
    (device) =>
      device.deviceId.length > 0 && device.deviceId === normalizedDeviceId,
  );
  if (exactIdMatch) {
    return exactIdMatch.deviceId;
  }

  const resolvedNativeOutputs = await ensureNativeAudioOutputs(nativeOutputs);
  const nonDefaultNativeOutputs: NativeAudioOutputDevice[] = [];
  const seenNativeIds = new Set<string>();
  for (const entry of resolvedNativeOutputs) {
    const id = normalizeAudioDevicePreference(entry.id);
    if (isSystemDefaultAudioDeviceId(id) || seenNativeIds.has(id)) {
      continue;
    }
    seenNativeIds.add(id);
    nonDefaultNativeOutputs.push({ id, name: entry.name });
  }

  const nativeEntry = nonDefaultNativeOutputs.find(
    (entry) => entry.id === normalizedDeviceId,
  );
  if (!nativeEntry) {
    console.debug(
      "[audio-device-service] Native audio output not found in inventory; falling back to system default output",
      { nativeDeviceId: normalizedDeviceId },
    );
    return "";
  }

  const labeledChromiumCandidates = chromiumOutputs.filter((device) => {
    const loweredId = device.deviceId.trim().toLowerCase();
    return (
      loweredId.length > 0
      && loweredId !== "default"
      && loweredId !== "communications"
      && device.label.trim().length > 0
    );
  });

  if (labeledChromiumCandidates.length === 0) {
    console.debug(
      "[audio-device-service] No labeled Chromium audio outputs available; falling back to system default output",
      { nativeDeviceId: normalizedDeviceId, nativeName: nativeEntry.name },
    );
    return "";
  }

  const targetTrimmed = nativeEntry.name.trim().toLowerCase();
  const targetNormalized = normalizeAudioDeviceLabel(nativeEntry.name);
  const exactLabelMatches =
    targetTrimmed.length > 0
      ? labeledChromiumCandidates.filter(
          (device) => device.label.trim().toLowerCase() === targetTrimmed,
        )
      : [];
  const normalizedLabelMatches =
    targetNormalized.length > 0
      ? labeledChromiumCandidates.filter(
          (device) => normalizeAudioDeviceLabel(device.label) === targetNormalized,
        )
      : [];
  const sameNormalizedNativeOutputs =
    targetNormalized.length > 0
      ? nonDefaultNativeOutputs.filter(
          (entry) => normalizeAudioDeviceLabel(entry.name) === targetNormalized,
        )
      : [];

  if (exactLabelMatches.length === 1 && sameNormalizedNativeOutputs.length === 1) {
    const chosen = exactLabelMatches[0];
    if (chosen) {
      return chosen.deviceId;
    }
  }

  if (normalizedLabelMatches.length > 0) {
    const relativeIndex = sameNormalizedNativeOutputs.findIndex(
      (entry) => entry.id === normalizedDeviceId,
    );
    const chosen =
      normalizedLabelMatches[relativeIndex] ?? normalizedLabelMatches[0];
    if (chosen) {
      return chosen.deviceId;
    }
  }

  if (exactLabelMatches.length > 0) {
    const sameLabelNativeOutputs = nonDefaultNativeOutputs.filter(
      (entry) => entry.name.trim().toLowerCase() === targetTrimmed,
    );
    const relativeIndex = sameLabelNativeOutputs.findIndex(
      (entry) => entry.id === normalizedDeviceId,
    );
    const chosen = exactLabelMatches[relativeIndex] ?? exactLabelMatches[0];
    if (chosen) {
      return chosen.deviceId;
    }
  }

  console.debug(
    "[audio-device-service] Unable to map native audio output to a Chromium sink; falling back to system default output",
    { nativeDeviceId: normalizedDeviceId, nativeName: nativeEntry.name },
  );
  return "";
}

export function subscribeAudioOutputDeviceChanges(
  listener: (deviceId: string) => void,
): () => void {
  const unsubscribePreference =
    subscribePreferredAudioOutputDeviceChange(listener);
  const mediaDevices =
    typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  if (!mediaDevices?.addEventListener) {
    return unsubscribePreference;
  }

  let registry = deviceChangeRegistries.get(mediaDevices);
  if (!registry) {
    const listeners = new Set<() => void>();
    const handler = () => {
      invalidateCachedNativeAudioOutputs();
      listeners.forEach((notify) => notify());
    };
    registry = { listeners, handler };
    deviceChangeRegistries.set(mediaDevices, registry);
    mediaDevices.addEventListener("devicechange", handler);
  }

  const notifyListener = () => {
    listener(getActiveAudioOutputDeviceId());
  };
  registry.listeners.add(notifyListener);

  return () => {
    unsubscribePreference();
    const currentRegistry = deviceChangeRegistries.get(mediaDevices);
    if (!currentRegistry) return;
    currentRegistry.listeners.delete(notifyListener);
    if (currentRegistry.listeners.size === 0) {
      mediaDevices.removeEventListener("devicechange", currentRegistry.handler);
      deviceChangeRegistries.delete(mediaDevices);
    }
  };
}

export async function chooseAudioInputFallbackDeviceId(
  missingDeviceId = getPreferredAudioInputDeviceId(),
): Promise<string> {
  const normalizedMissing = normalizeAudioDevicePreference(missingDeviceId);
  const inventory = await listAudioDevices();
  return (
    inventory.inputs.find(
      (device) =>
        !device.isSystemDefault &&
        normalizeAudioDevicePreference(device.deviceId) !== normalizedMissing,
    )?.deviceId ?? SYSTEM_DEFAULT_AUDIO_DEVICE_ID
  );
}

export async function chooseAudioOutputFallbackDeviceId(
  missingDeviceId = getPreferredAudioOutputDeviceId(),
): Promise<string> {
  const normalizedMissing = normalizeAudioDevicePreference(missingDeviceId);
  const inventory = await listAudioDevices();
  return (
    inventory.outputs.find(
      (device) =>
        !device.isSystemDefault &&
        normalizeAudioDevicePreference(device.deviceId) !== normalizedMissing,
    )?.deviceId ?? SYSTEM_DEFAULT_AUDIO_DEVICE_ID
  );
}

export async function applyAudioOutputDeviceToMediaElement(
  element: HTMLMediaElement,
  deviceId = getActiveAudioOutputDeviceId(),
): Promise<boolean> {
  const sinkable = element as SinkableMediaElement;
  if (typeof sinkable.setSinkId !== "function") return false;
  const seq = (sinkApplySeq.get(element) ?? 0) + 1;
  sinkApplySeq.set(element, seq);
  const sinkId = await resolveChromiumAudioOutputSinkId(deviceId);
  if (sinkApplySeq.get(element) !== seq) return false;
  await sinkable.setSinkId(sinkId);
  return true;
}

export async function applyAudioOutputDeviceToAudioContext(
  context: AudioContext,
  deviceId = getActiveAudioOutputDeviceId(),
): Promise<boolean> {
  const sinkable = context as SinkableAudioContext;
  if (typeof sinkable.setSinkId !== "function") return false;
  const seq = (sinkApplySeq.get(context) ?? 0) + 1;
  sinkApplySeq.set(context, seq);
  const sinkId = await resolveChromiumAudioOutputSinkId(deviceId);
  if (sinkApplySeq.get(context) !== seq) return false;
  await sinkable.setSinkId(sinkId);
  return true;
}

export async function listAudioDevices(): Promise<AudioDeviceInventory> {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return {
      inputs: [defaultInputOption()],
      outputs: [defaultOutputOption()],
      hasDeviceLabels: false,
    };
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  const hasDeviceLabels = devices.some((device) => device.label.trim().length > 0);

  return {
    inputs: buildOptions(devices, "audioinput"),
    outputs: buildOptions(devices, "audiooutput"),
    hasDeviceLabels,
  };
}

export async function listVideoInputDevices(): Promise<VideoDeviceInventory> {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return {
      inputs: [defaultVideoInputOption()],
      hasDeviceLabels: false,
    };
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  const hasDeviceLabels = devices.some(
    (device) => device.kind === "videoinput" && device.label.trim().length > 0,
  );

  return {
    inputs: buildVideoOptions(devices),
    hasDeviceLabels,
  };
}

export async function requestAudioInputDevicePermission(): Promise<void> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Media devices are unavailable");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: true,
    video: false,
  });
  stream.getTracks().forEach((track) => track.stop());
}

export async function requestVideoInputDevicePermission(): Promise<void> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Media devices are unavailable");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: true,
  });
  stream.getTracks().forEach((track) => track.stop());
}

function buildOptions(
  devices: MediaDeviceInfo[],
  kind: "audioinput" | "audiooutput",
): AudioDeviceOption[] {
  const options =
    kind === "audioinput" ? [defaultInputOption()] : [defaultOutputOption()];
  let fallbackIndex = 1;
  const seen = new Set<string>([SYSTEM_DEFAULT_AUDIO_DEVICE_ID]);

  for (const device of devices) {
    if (device.kind !== kind) continue;
    const deviceId = normalizeAudioDevicePreference(device.deviceId);
    if (seen.has(deviceId)) continue;
    seen.add(deviceId);
    const fallbackLabel =
      kind === "audioinput"
        ? `Microphone ${fallbackIndex}`
        : `Speaker ${fallbackIndex}`;
    options.push({
      deviceId,
      kind,
      isSystemDefault: false,
      label: device.label.trim() || fallbackLabel,
    });
    fallbackIndex += 1;
  }

  return options;
}

function buildVideoOptions(devices: MediaDeviceInfo[]): VideoDeviceOption[] {
  const options = [defaultVideoInputOption()];
  let fallbackIndex = 1;
  const seen = new Set<string>([SYSTEM_DEFAULT_VIDEO_DEVICE_ID]);

  for (const device of devices) {
    if (device.kind !== "videoinput") continue;
    const deviceId = normalizeVideoDevicePreference(device.deviceId);
    if (seen.has(deviceId)) continue;
    seen.add(deviceId);
    options.push({
      deviceId,
      kind: "videoinput",
      isSystemDefault: false,
      label: device.label.trim() || `Camera ${fallbackIndex}`,
    });
    fallbackIndex += 1;
  }

  return options;
}

function defaultInputOption(): AudioDeviceOption {
  return {
    deviceId: SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
    kind: "audioinput",
    isSystemDefault: true,
    label: "System default microphone",
  };
}

function defaultOutputOption(): AudioDeviceOption {
  return {
    deviceId: SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
    kind: "audiooutput",
    isSystemDefault: true,
    label: "System default output",
  };
}

function defaultVideoInputOption(): VideoDeviceOption {
  return {
    deviceId: SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
    kind: "videoinput",
    isSystemDefault: true,
    label: "System default camera",
  };
}
