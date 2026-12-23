import { getElectronApi } from "./electron-api";

export interface ApplicationAudioCaptureInfo {
  sourceName: string;
  sourceDescription: string;
  useDefaultDevice: boolean;
}

export async function prepareApplicationAudioCapture(options: {
  streamId: string;
}): Promise<ApplicationAudioCaptureInfo> {
  const api = getElectronApi();
  if (!api?.prepareApplicationAudioCapture) {
    throw new Error("Application audio capture is unavailable outside Electron");
  }
  return api.prepareApplicationAudioCapture(options);
}

export async function restoreApplicationAudioDefaultSource(): Promise<void> {
  await getElectronApi()?.restoreApplicationAudioDefaultSource?.();
}

export async function releaseApplicationAudioCapture(): Promise<void> {
  await getElectronApi()?.releaseApplicationAudioCapture?.();
}
