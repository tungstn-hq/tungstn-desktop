import type { VoipScreenShareRuntime } from "@/core/types";
import type { NativeVoiceVideoTrack } from "../model/voice-types";

/** Native macOS and Windows capture supply an explicit output-rate contract. */
export function nativeLocalPreviewFrameRate(
  track: Pick<NativeVoiceVideoTrack, "local" | "source" | "frameSourceId">,
  runtime: Pick<VoipScreenShareRuntime, "backend" | "effective_fps_millihertz"> | null,
): number | null {
  if (!track.local || track.source !== "screen_share" || track.frameSourceId !== "screen_share"
    || (runtime?.backend !== "mac_screen_capture_kit"
      && runtime?.backend !== "windows_graphics_capture")) return null;
  const rate = runtime.effective_fps_millihertz;
  return Number.isInteger(rate) && rate >= 1_000 && rate <= 240_000 ? rate : null;
}
