import type { VoipScreenShareCapabilities, VoipScreenShareConfig } from "@/core/types";
import type { VoiceSession } from "../model/voice-types";
import { resolutionToCaptureResolution } from "./devices";
import type { VoiceMediaPreferences } from "./publish-options";
import { resolveVoiceFramerate } from "./video-framerate";

const NATIVE_SOURCE_MAX_DIMENSION = 16_384;

function nativeScreenShareCodec(
  preferences: Pick<VoiceMediaPreferences, "codecPreference">,
): VoipScreenShareConfig["codec"] {
  // Auto is resolved by the native session; explicit unsupported choices must fail visibly.
  return preferences.codecPreference === "auto" ? null : preferences.codecPreference;
}

/** The room's media owner decides routing, not the renderer's OS or browser codec list. */
export function canUseNativeScreenShare(
  session: Pick<VoiceSession, "nativeMedia"> | null,
): boolean {
  return canUseNativeScreenShareForSession(Boolean(session?.nativeMedia));
}

export function canUseNativeScreenShareForSession(
  nativeSession: boolean,
): boolean {
  return nativeSession;
}

export function nativeScreenSharePickerMode(
  capabilities: VoipScreenShareCapabilities,
): "selected" | "system" | "unavailable" {
  if (!capabilities.capture_available || capabilities.source_types.length === 0 ||
    capabilities.publishable_hardware_codecs.length + capabilities.publishable_software_codecs.length === 0) {
    return "unavailable";
  }
  switch (capabilities.backend) {
    case "mac_screen_capture_kit": return "system";
    case "windows_graphics_capture": return "selected";
    case "linux_portal_pipe_wire": return "system";
    default: return "unavailable";
  }
}

export function createNativeScreenShareConfig(
  preferences: VoiceMediaPreferences,
  audioSourceId?: string,
  sourceReference?: string,
): VoipScreenShareConfig {
  const maxFps = resolveVoiceFramerate(preferences.framerate);
  const resolution = resolutionToCaptureResolution(
    preferences.resolution,
    maxFps,
  );
  return {
    max_width: resolution?.width ?? NATIVE_SOURCE_MAX_DIMENSION,
    max_height: resolution?.height ?? NATIVE_SOURCE_MAX_DIMENSION,
    max_fps: Math.round(maxFps),
    target_bitrate_bps: preferences.bitrate,
    codec: nativeScreenShareCodec(preferences),
    audio_source_id: audioSourceId || null,
    source: sourceReference ? { kind: "selected", reference: sourceReference } : null,
  };
}
