export type DisplayMediaCaptureMode = "custom" | "native";

export const DEFAULT_DISPLAY_MEDIA_CAPTURE_MODE: DisplayMediaCaptureMode =
  "custom";

interface DisplayMediaAudioPolicy {
  audioRequested: boolean;
  selectionIncludesAudio: boolean;
}

export function shouldGrantDisplayMediaAudio({
  audioRequested,
  selectionIncludesAudio,
}: DisplayMediaAudioPolicy): boolean {
  if (!audioRequested) return false;
  return selectionIncludesAudio;
}

export function shouldUseSystemDisplayMediaPicker(
  captureMode: DisplayMediaCaptureMode,
  supportsSourceAwarePicker: boolean,
): boolean {
  return !supportsSourceAwarePicker || captureMode === "native";
}

export function supportsSourceAwareDisplayMediaPicker(platform: string): boolean {
  return platform === "darwin" || platform === "win32" || platform === "linux";
}

export function getDisplayMediaPickerConfig(
  captureMode: DisplayMediaCaptureMode,
  platform: string,
): {
  supportsNativeSystemPicker: boolean;
  useCustomSourcePicker: boolean;
} {
  const supportsSourceAwarePicker =
    supportsSourceAwareDisplayMediaPicker(platform);
  return {
    supportsNativeSystemPicker: platform === "darwin" || platform === "win32",
    useCustomSourcePicker:
      supportsSourceAwarePicker && captureMode !== "native",
  };
}
