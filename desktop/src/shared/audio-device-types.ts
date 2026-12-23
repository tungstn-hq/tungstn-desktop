export const SYSTEM_DEFAULT_AUDIO_DEVICE_ID = "default";
export const SYSTEM_DEFAULT_VIDEO_DEVICE_ID = "default";

export type AudioDevicePreference = string;
export type VideoDevicePreference = string;

export interface AudioDeviceOption {
  deviceId: string;
  label: string;
  kind: "audioinput" | "audiooutput";
  isSystemDefault: boolean;
}

export interface AudioDeviceInventory {
  inputs: AudioDeviceOption[];
  outputs: AudioDeviceOption[];
  hasDeviceLabels: boolean;
}

export interface VideoDeviceOption {
  deviceId: string;
  label: string;
  kind: "videoinput";
  isSystemDefault: boolean;
}

export interface VideoDeviceInventory {
  inputs: VideoDeviceOption[];
  hasDeviceLabels: boolean;
}
