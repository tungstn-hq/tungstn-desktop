import { commandIds } from "@/core/commands/ids";
import type {
  AudioDeviceOption,
  VideoDeviceOption,
} from "@/shared/audio-device-service";
import type { VoipScreenShareCapabilities, VoipVideoCodec } from "@/core/types";
import { isVoiceVideoCodecPublishableOnPlatform } from "@/features/voice";

export const CODEC_OPTIONS = [
  { value: "auto", label: "Auto (recommended)" },
  { value: "av1", label: "AV1" },
  { value: "h264", label: "H264" },
  { value: "h265", label: "H265" },
  { value: "vp8", label: "VP8" },
  { value: "vp9", label: "VP9" },
] as const;

export const RESOLUTION_OPTIONS = [
  { value: "480p", label: "480p" },
  { value: "720p", label: "720p" },
  { value: "1080p", label: "1080p" },
  { value: "1440p", label: "1440p" },
  { value: "source", label: "Source" },
] as const;

const RESOLUTION_VALUES = RESOLUTION_OPTIONS.map((option) => option.value);

export type ResolutionValue = (typeof RESOLUTION_OPTIONS)[number]["value"];

export const BITRATE_STEP = 500_000;
export const BITRATE_MIN = 500_000;
export const BITRATE_MAX = 50_000_000;
export const DEFAULT_BITRATE = 2_500_000;

export type NativeScreenShareCapabilityState =
  | { status: "loading" }
  | { status: "ready"; capabilities: VoipScreenShareCapabilities }
  | { status: "error"; message: string };

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export function hasConfiguredPushToTalkBinding(raw: string): boolean {
  if (raw.trim().length === 0) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return false;
    return parsed.some((item) => {
      if (typeof item !== "object" || item === null) return false;
      const setting = item as {
        commandId?: unknown;
        preferredTrigger?: unknown;
        enabled?: unknown;
      };
      return (
        setting.commandId === commandIds.voicePushToTalk &&
        setting.enabled !== false &&
        typeof setting.preferredTrigger === "string" &&
        setting.preferredTrigger.trim().length > 0
      );
    });
  } catch {
    return false;
  }
}

export function buildDeviceSelectOptions(
  devices: readonly (AudioDeviceOption | VideoDeviceOption)[],
  selectedDeviceId: string,
  missingLabel: string,
): SelectOption[] {
  const options = devices.map((device) => ({
    value: device.deviceId,
    label: device.label,
  }));
  if (!options.some((option) => option.value === selectedDeviceId)) {
    options.push({
      value: selectedDeviceId,
      label: missingLabel,
    });
  }
  return options;
}

export function buildCodecSelectOptions(
  detection: NativeScreenShareCapabilityState,
  platform?: string,
): SelectOption[] {
  const options = CODEC_OPTIONS.filter(
    (option) =>
      option.value === "auto" ||
      isVoiceVideoCodecPublishableOnPlatform(option.value, platform),
  );
  const supported = new Set<VoipVideoCodec>(
    detection.status === "ready" && detection.capabilities.capture_available
      ? [
          ...detection.capabilities.publishable_hardware_codecs,
          ...detection.capabilities.publishable_software_codecs,
        ]
      : [],
  );

  return options.map((option) => {
    if (option.value === "auto") return option;
    if (supported.has(option.value)) return option;
    return {
      ...option,
      disabled: true,
    };
  });
}

export function formatBitrate(bps: number): string {
  const mbps = bps / 1_000_000;
  return `${mbps % 1 === 0 ? mbps.toFixed(0) : mbps.toFixed(1)} Mbit/s`;
}

export function normalizeResolution(value: string): ResolutionValue {
  if ((RESOLUTION_VALUES as ReadonlyArray<string>).includes(value)) {
    return value as ResolutionValue;
  }
  if (value === "hd") return "720p";
  return "720p";
}
