import type {
  AudioCaptureOptions,
  LocalTrack,
  Room,
  ScreenShareCaptureOptions,
  VideoCaptureOptions,
  VideoResolution,
} from "livekit-client";
import { createLocalTracks } from "livekit-client";
import { requestMicrophoneAccess } from "@/core/platform/permissions";
import * as voipBridge from "@/core/bridge/voip";
import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  chooseAudioInputFallbackDeviceId,
  chooseAudioOutputFallbackDeviceId,
  getActiveAudioOutputDeviceId,
  getAudioInputDeviceConstraint,
  getAudioOutputSinkId,
  getLiveKitAudioInputDeviceSelection,
  getLiveKitVideoInputDeviceSelection,
  getPreferredAudioInputDeviceId,
  getVideoInputDeviceConstraint,
  isSystemDefaultAudioDeviceId,
  setTemporaryAudioInputFallback,
  setTemporaryAudioOutputFallback,
  subscribePreferredAudioInputDeviceChange,
  subscribePreferredAudioOutputDeviceChange,
  subscribePreferredVideoInputDeviceChange,
} from "@/shared/audio-device-service";
import {
  UNCONSTRAINED_SCREEN_SHARE_RESOLUTION,
  type VoiceMediaPreferences,
  type VoiceResolutionPreference,
} from "./publish-options";
import { applyRemoteAudioOutputDeviceToElements } from "./remote-audio-playback";
import { getVoiceErrorMessage } from "../model/voice-errors";
import { logVoiceDebug } from "../model/voice-debug";
import type { ScreenShareOptions } from "../model/voice-types";
import { resolveVoiceFramerate } from "./video-framerate";

export const DEFAULT_VOICE_RESOLUTION: VoiceResolutionPreference = "720p";
export const DEFAULT_VOICE_NOISE_SUPPRESSION = true;
const SMOOTH_MAC_SCREEN_CAPTURE_FRAMERATE = 120;

export function normalizeResolutionPreference(
  value: unknown,
): VoiceResolutionPreference {
  if (
    value === "480p" ||
    value === "720p" ||
    value === "1080p" ||
    value === "1440p" ||
    value === "source"
  ) {
    return value;
  }
  return DEFAULT_VOICE_RESOLUTION;
}

export function resolutionToCaptureResolution(
  resolution: VoiceResolutionPreference,
  framerate: number,
): VideoResolution | undefined {
  if (resolution === "source") return undefined;
  const height = Number(resolution.replace("p", ""));
  return {
    width: Math.round((height * 16) / 9),
    height,
    frameRate: framerate,
  };
}

export function screenShareCaptureFramerate(
  preferences: Pick<VoiceMediaPreferences, "framerate">,
  sourceFramerate?: number | null,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): number {
  const publishFramerate = resolveVoiceFramerate(
    preferences.framerate,
    sourceFramerate,
  );
  const shouldOversampleMacCapture = /Mac/i.test(platform) && publishFramerate === 60;
  return shouldOversampleMacCapture
    ? SMOOTH_MAC_SCREEN_CAPTURE_FRAMERATE
    : publishFramerate;
}

export function createPreferredAudioCaptureOptions(
  preferences?: Pick<VoiceMediaPreferences, "noiseSuppression">,
  options: { useSystemDefaultInput?: boolean } = {},
): AudioCaptureOptions {
  const deviceId = options.useSystemDefaultInput
    ? undefined
    : getAudioInputDeviceConstraint();
  return {
    noiseSuppression:
      preferences?.noiseSuppression ?? DEFAULT_VOICE_NOISE_SUPPRESSION,
    ...(deviceId ? { deviceId } : {}),
  };
}

function isAudioInputDeviceConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name !== "OverconstrainedError") return false;
  const constraint = (error as { constraint?: unknown }).constraint;
  return (
    constraint === undefined ||
    constraint === "" ||
    constraint === "deviceId"
  );
}

function isAudioInputDeviceUnavailableError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "NotFoundError" || error.name === "DevicesNotFoundError")
  );
}

export function isAudioOutputDeviceUnavailableError(error: unknown): boolean {
  return isAudioInputDeviceUnavailableError(error);
}

export async function applyPreferredAudioOutputDevice(
  room: Room | null | undefined,
  deviceId = getActiveAudioOutputDeviceId(),
  options: { allowFallback?: boolean } = {},
): Promise<void> {
  const errors = await applyRemoteAudioOutputDeviceToElements(deviceId);

  if (room) {
    await room
      .switchActiveDevice("audiooutput", getAudioOutputSinkId(deviceId))
      .catch((error) => {
        errors.push(error);
      });
  }

  const missingDeviceError = errors.find(isAudioOutputDeviceUnavailableError);
  if (!missingDeviceError) return;
  if (options.allowFallback === false) return;

  const fallbackDeviceId = await chooseAudioOutputFallbackDeviceId(deviceId).catch(
    () => SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  );
  setTemporaryAudioOutputFallback(deviceId, fallbackDeviceId);
  logVoiceDebug("[voice] audio-output:fallback-temporary", {
    missingDeviceId: deviceId,
    fallbackDeviceId,
    error: getVoiceErrorMessage(missingDeviceError),
  });
  await applyPreferredAudioOutputDevice(room, fallbackDeviceId, {
    allowFallback: false,
  });
}

export async function applyPreferredAudioInputDevice(
  room: Room | null | undefined,
  deviceId: string,
): Promise<void> {
  if (!room) return;
  const selection = getLiveKitAudioInputDeviceSelection(deviceId);
  await room
    .switchActiveDevice("audioinput", selection.deviceId, selection.exact)
    .catch(() => undefined);
}

export async function applyPreferredVideoInputDevice(
  room: Room | null | undefined,
  deviceId: string,
): Promise<void> {
  if (!room) return;
  const selection = getLiveKitVideoInputDeviceSelection(deviceId);
  await room
    .switchActiveDevice("videoinput", selection.deviceId, selection.exact)
    .catch(() => undefined);
}

export function subscribeLiveKitDevicePreferenceChanges(
  getRoom: () => Room | null | undefined,
): () => void {
  const unsubscribeAudioOutput = subscribePreferredAudioOutputDeviceChange(
    (deviceId) => {
      void applyPreferredAudioOutputDevice(getRoom(), deviceId);
    },
  );
  const unsubscribeAudioInput = subscribePreferredAudioInputDeviceChange(
    (deviceId) => {
      void applyPreferredAudioInputDevice(getRoom(), deviceId);
    },
  );
  const unsubscribeVideoInput = subscribePreferredVideoInputDeviceChange(
    (deviceId) => {
      void applyPreferredVideoInputDevice(getRoom(), deviceId);
    },
  );

  return () => {
    unsubscribeAudioOutput();
    unsubscribeAudioInput();
    unsubscribeVideoInput();
  };
}

/** Route the shared settings preference interface into the Rust-owned audio engine. */
export function subscribeNativeVoiceAudioDevicePreferenceChanges(
  getSessionId: () => string | null,
): () => void {
  const nativeDeviceId = (deviceId: string) =>
    isSystemDefaultAudioDeviceId(deviceId) ? null : deviceId;
  const unsubscribeAudioOutput = subscribePreferredAudioOutputDeviceChange(
    (deviceId) => {
      const sessionId = getSessionId();
      if (!sessionId) return;
      void voipBridge
        .switchRoomVoiceOutputDevice(sessionId, nativeDeviceId(deviceId))
        .catch(() => undefined);
    },
  );
  const unsubscribeAudioInput = subscribePreferredAudioInputDeviceChange(
    (deviceId) => {
      const sessionId = getSessionId();
      if (!sessionId) return;
      void voipBridge
        .switchRoomVoiceInputDevice(sessionId, nativeDeviceId(deviceId))
        .catch(() => undefined);
    },
  );

  return () => {
    unsubscribeAudioOutput();
    unsubscribeAudioInput();
  };
}

async function activateTemporaryAudioInputFallback(
  error: unknown,
): Promise<void> {
  const missingDeviceId = getPreferredAudioInputDeviceId();
  const fallbackDeviceId =
    await chooseAudioInputFallbackDeviceId(missingDeviceId).catch(
      () => SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
    );
  setTemporaryAudioInputFallback(missingDeviceId, fallbackDeviceId);
  logVoiceDebug("[voice] audio-input:fallback-temporary", {
    missingDeviceId,
    fallbackDeviceId,
    error: getVoiceErrorMessage(error),
  });
}

function noLocalMicrophoneTracks(error: unknown): {
  tracks: LocalTrack[];
  mediaError: string;
} {
  const mediaError = getVoiceErrorMessage(error);
  console.warn("[voice] audio-input:unavailable", { error: mediaError });
  return { tracks: [], mediaError };
}

export async function createLocalMicrophoneTracks(
  mediaPreferences: Pick<VoiceMediaPreferences, "noiseSuppression">,
  observer: {
    onPermissionStarted?: () => void;
    onPermissionCompleted?: () => void;
    onTrackCreationStarted?: () => void;
    onTrackCreationCompleted?: () => void;
  } = {},
): Promise<{ tracks: LocalTrack[]; mediaError: string | null }> {
  observer.onPermissionStarted?.();
  try {
    await requestMicrophoneAccess();
  } catch (error) {
    if (isAudioInputDeviceUnavailableError(error)) {
      return noLocalMicrophoneTracks(error);
    }
    throw error;
  } finally {
    observer.onPermissionCompleted?.();
  }

  observer.onTrackCreationStarted?.();
  try {
    return {
      tracks: await createLocalTracks({
        audio: createPreferredAudioCaptureOptions(mediaPreferences),
        video: false,
      }),
      mediaError: null,
    };
  } catch (error) {
    const hasExactAudioInput = Boolean(getAudioInputDeviceConstraint());
    if (
      hasExactAudioInput &&
      (isAudioInputDeviceConstraintError(error) ||
        isAudioInputDeviceUnavailableError(error))
    ) {
      await activateTemporaryAudioInputFallback(error);
      try {
        return {
          tracks: await createLocalTracks({
            audio: createPreferredAudioCaptureOptions(mediaPreferences),
            video: false,
          }),
          mediaError: null,
        };
      } catch (fallbackError) {
        if (isAudioInputDeviceUnavailableError(fallbackError)) {
          return noLocalMicrophoneTracks(fallbackError);
        }
        throw fallbackError;
      }
    }

    if (isAudioInputDeviceUnavailableError(error)) {
      return noLocalMicrophoneTracks(error);
    }
    throw error;
  } finally {
    observer.onTrackCreationCompleted?.();
  }
}

export function createCameraCaptureOptions(
  preferences: VoiceMediaPreferences,
): VideoCaptureOptions {
  const framerate = resolveVoiceFramerate(preferences.framerate);
  const resolution = resolutionToCaptureResolution(
    preferences.resolution,
    framerate,
  );
  const deviceId = getVideoInputDeviceConstraint();
  return {
    frameRate: framerate,
    ...(deviceId ? { deviceId } : {}),
    ...(resolution ? { resolution } : {}),
  };
}

export function createScreenShareCaptureOptions(
  preferences: VoiceMediaPreferences,
  options?: ScreenShareOptions,
): ScreenShareCaptureOptions {
  const audioMode = options?.audioMode;
  const captureAudio = audioMode === "system";
  // Chromium's 60 fps macOS desktop capture cadence undershoots. Capture at
  // 120 fps while LiveKit keeps the publication capped at the requested 60.
  const captureFramerate = screenShareCaptureFramerate(
    preferences,
    options?.displaySourceFramerate,
  );
  const resolution = resolutionToCaptureResolution(
    preferences.resolution,
    captureFramerate,
  );
  return {
    audio: captureAudio
      ? {
          autoGainControl: false,
          echoCancellation: false,
          noiseSuppression: false,
          voiceIsolation: false,
        }
      : false,
    contentHint: "detail",
    video: {
      frameRate: captureFramerate,
    } as NonNullable<ScreenShareCaptureOptions["video"]>,
    resolution: resolution ?? {
      ...UNCONSTRAINED_SCREEN_SHARE_RESOLUTION,
      frameRate: captureFramerate,
    },
    ...(captureAudio ? { systemAudio: "include" as const } : {}),
  };
}
