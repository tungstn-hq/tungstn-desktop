import type { ApplicationAudioStreamInfo } from "@/core/platform/display-media";
import { normalizeAudioDevicePreference } from "@/shared/audio-device-service";

export function screenShareInputOptions(
  inputs: readonly { deviceId: string; label: string }[],
  selectedId: string,
) {
  const selected = normalizeAudioDevicePreference(selectedId);
  const options = inputs.map((device) => ({ value: device.deviceId, label: device.label }));
  if (!options.some((option) => option.value === selected)) {
    options.push({ value: selected, label: "Selected input unavailable" });
  }
  return options;
}

export function screenShareApplicationAudioOptions(streams: ApplicationAudioStreamInfo[], selectedId: string) {
  const options = streams.map((stream) => ({
    value: stream.id,
    label: stream.name,
    description: [stream.binary, stream.processId ? `pid ${stream.processId}` : null].filter(Boolean).join(" · "),
  }));
  if (selectedId && !options.some((option) => option.value === selectedId)) {
    options.push({ value: selectedId, label: "Selected stream unavailable", description: "" });
  }
  return options;
}
