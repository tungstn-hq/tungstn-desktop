import { getElectronApi } from "./electron-api";

export async function requestMicrophoneAccess(): Promise<void> {
  const access = await getElectronApi()?.requestMicrophoneAccess?.();
  if (!access || access.granted) return;

  throw new Error(
    access.after === "denied" || access.after === "restricted"
      ? "Microphone access is denied in macOS System Settings"
      : "Microphone access was not granted",
  );
}

export async function requestCameraAccess(): Promise<void> {
  const access = await getElectronApi()?.requestCameraAccess?.();
  if (!access || access.granted) return;

  throw new Error(
    access.after === "denied" || access.after === "restricted"
      ? "Camera access is denied in macOS System Settings"
      : "Camera access was not granted",
  );
}
