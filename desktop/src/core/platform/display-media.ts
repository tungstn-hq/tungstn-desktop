import { getElectronApi } from "./electron-api";
import type { VoipScreenAudioCandidate } from "@/core/types";

export type DisplayMediaCaptureMode = "custom" | "native";

export interface DisplayMediaSourceInfo {
  id: string;
  name: string;
  kind: "screen" | "window";
  displayId: string | null;
  displayFrequency: number | null;
  thumbnailDataUrl: string | null;
  appIconDataUrl: string | null;
  appBundleId: string | null;
  nativeSourceReference?: string | null;
}

export interface NativeScreenShareSelectionScope {
  sessionId: string;
  attemptId: string;
}

export interface ApplicationAudioStreamInfo {
  id: string;
  name: string;
  applicationName: string | null;
  processId: number | null;
  binary: string | null;
  sinkInputIndex: number;
}

export interface DisplayMediaCaptureConfig {
  captureMode: DisplayMediaCaptureMode;
  supportsNativeSystemPicker: boolean;
  useCustomSourcePicker: boolean;
  usesTrustedNativePickerWindow?: boolean;
}

const defaultDisplayMediaCaptureConfig: DisplayMediaCaptureConfig = {
  captureMode: "native",
  supportsNativeSystemPicker: false,
  useCustomSourcePicker: false,
  usesTrustedNativePickerWindow: false,
};

export async function listDisplayMediaSources(scope?: NativeScreenShareSelectionScope | string): Promise<DisplayMediaSourceInfo[]> {
  return getElectronApi()?.listDisplayMediaSources?.(scope) ?? [];
}

export async function releaseNativeScreenShareSources(scope?: NativeScreenShareSelectionScope | string): Promise<void> {
  await getElectronApi()?.releaseNativeScreenShareSources?.(scope);
}

export async function listApplicationAudioStreams(): Promise<ApplicationAudioStreamInfo[]> {
  return getElectronApi()?.listApplicationAudioStreams?.() ?? [];
}

export async function listNativeScreenAudioCandidates(scope: NativeScreenShareSelectionScope): Promise<VoipScreenAudioCandidate[]> {
  return getElectronApi()?.listNativeScreenAudioCandidates?.(scope) ?? [];
}

export async function getDisplayMediaCaptureConfig(): Promise<DisplayMediaCaptureConfig> {
  return getElectronApi()?.getDisplayMediaCaptureConfig?.() ?? defaultDisplayMediaCaptureConfig;
}

export function onWindowsScreenSharePickerVisible(
  callback: (visible: boolean) => void,
): () => void {
  return getElectronApi()?.onWindowsScreenSharePickerVisible?.(callback) ?? (() => {});
}

export async function setDisplayMediaCaptureMode(
  mode: DisplayMediaCaptureMode,
): Promise<void> {
  await getElectronApi()?.setDisplayMediaCaptureMode?.(mode);
}

export async function setDisplayMediaSourceSelection(selection: {
  sourceId: string;
  includeAudio: boolean;
    pickerAttemptId?: string;
    applicationAudioStreamId?: string;
  appBundleId?: string | null;
}): Promise<void> {
  const api = getElectronApi();
  if (!api?.setDisplayMediaSourceSelection) {
    throw new Error("Display media source selection is unavailable outside Electron");
  }
  await api.setDisplayMediaSourceSelection(selection);
}
