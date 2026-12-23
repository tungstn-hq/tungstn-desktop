import {
  app,
  ipcMain,
  shell,
  systemPreferences,
  type IpcMainInvokeEvent,
} from "electron";
import { listBundledLicenses, readBundledLicense } from "./bundled-licenses";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { isAllowedExternalUrl } from "./security";

interface PlatformIpcOptions {
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
}

export function registerPlatformIpc(options: PlatformIpcOptions): void {
  const assertTrustedIpcSender = (event: IpcMainInvokeEvent): void => {
    if (!options.isTrustedIpcSender(event)) {
      throw new Error("Blocked IPC call from untrusted sender");
    }
  };

  const getBundledLicenseOptions = () => ({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    electronDir: __dirname,
    execPath: process.execPath,
  });

  registerAllowedIpcHandler(
    (allowedChannel, allowedListener) => {
      ipcMain.handle(allowedChannel, allowedListener);
    },
    "list-bundled-licenses",
    async (event) => {
      assertTrustedIpcSender(event);
      return listBundledLicenses(getBundledLicenseOptions());
    },
  );

  registerAllowedIpcHandler(
    (allowedChannel, allowedListener) => {
      ipcMain.handle(allowedChannel, allowedListener);
    },
    "read-bundled-license",
    async (event, rawId: unknown) => {
      assertTrustedIpcSender(event);
      return readBundledLicense(rawId, getBundledLicenseOptions());
    },
  );

  registerAllowedIpcHandler(
    (allowedChannel, allowedListener) => {
      ipcMain.handle(allowedChannel, allowedListener);
    },
    "open-external",
    async (event, rawUrl: unknown) => {
      assertTrustedIpcSender(event);
      if (typeof rawUrl !== "string" || !isAllowedExternalUrl(rawUrl)) {
        throw new Error("Blocked external URL");
      }
      await shell.openExternal(rawUrl);
    },
  );

  registerAllowedIpcHandler(
    (allowedChannel, allowedListener) => {
      ipcMain.handle(allowedChannel, allowedListener);
    },
    "open-input-monitoring-settings",
    async (event) => {
      assertTrustedIpcSender(event);
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
      );
    },
  );

  registerAllowedIpcHandler(
    (allowedChannel, allowedListener) => {
      ipcMain.handle(allowedChannel, allowedListener);
    },
    "request-microphone-access",
    async (event) => {
      assertTrustedIpcSender(event);
      return requestMediaAccess("microphone");
    },
  );

  registerAllowedIpcHandler(
    (allowedChannel, allowedListener) => {
      ipcMain.handle(allowedChannel, allowedListener);
    },
    "request-camera-access",
    async (event) => {
      assertTrustedIpcSender(event);
      return requestMediaAccess("camera");
    },
  );
}

async function requestMediaAccess(mediaType: "camera" | "microphone"): Promise<{
  before: string;
  after: string;
  granted: boolean;
}> {
  if (process.platform !== "darwin") {
    return { before: "unknown", after: "unknown", granted: true };
  }

  const before = systemPreferences.getMediaAccessStatus(mediaType);
  const granted =
    before === "granted" ||
    (before === "not-determined" &&
      (await systemPreferences.askForMediaAccess(mediaType)));
  const after = systemPreferences.getMediaAccessStatus(mediaType);
  return { before, after, granted: granted && after === "granted" };
}
