import { getElectronApi } from "./electron-api";

export interface SelectedNotificationAudioFile {
  path: string;
  name: string;
}

export async function selectNotificationAudioFile(): Promise<SelectedNotificationAudioFile | null> {
  return getElectronApi()?.selectAudioFile?.() ?? null;
}

export async function readNotificationAudioFileAsDataUrl(
  path: string,
): Promise<string | null> {
  return getElectronApi()?.readAudioFileAsDataUrl?.(path) ?? null;
}
