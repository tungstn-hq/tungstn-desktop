import { ipcMain } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import { registerAllowedIpcListener } from "./ipc-allowlist";

interface RendererStartupIpcOptions {
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  onClearAllStorage?: () => Promise<void>;
  onRendererFatal: (webContentsId: number, failure: unknown) => void;
  onRendererReady: (webContentsId: number) => void;
}

export function registerRendererStartupIpc(
  options: RendererStartupIpcOptions,
): () => Promise<void> {
  let storageCleanup = Promise.resolve();
  const assertTrustedIpcSender = (
    event: IpcMainEvent | IpcMainInvokeEvent,
  ): void => {
    if (!options.isTrustedIpcSender(event)) {
      throw new Error("Blocked IPC call from untrusted sender");
    }
  };
  const listen = (
    channel: string,
    listener: Parameters<typeof ipcMain.on>[1],
  ): void => {
    registerAllowedIpcListener((allowedChannel, allowedListener) => {
      ipcMain.on(allowedChannel, allowedListener);
    }, channel, listener);
  };

  listen("renderer-storage-flush", (event, clearAll: unknown) => {
    assertTrustedIpcSender(event);
    const storage = event.sender.session;
    storage.flushStorageData();
    if (clearAll === true) {
      const origin = event.senderFrame?.origin;
      if (origin && origin !== "null") {
        // The renderer has synchronously discarded its state. Remove its backing
        // storage before allowing another account to sign into this profile.
        storageCleanup = storageCleanup
          .then(() => storage.clearStorageData({ origin, storages: ["localstorage"] }))
          .catch(() => console.warn("[storage] Could not clear the renderer storage backing store"));
      }
      if (options.onClearAllStorage) {
        const clearThirdParty = options.onClearAllStorage;
        storageCleanup = storageCleanup
          .then(() => clearThirdParty())
          .catch(() => console.warn("[privacy] Could not clear third-party session storage"));
      }
    }
  });

  listen("renderer-ready", (event) => {
    assertTrustedIpcSender(event);
    options.onRendererReady(event.sender.id);
  });

  listen("renderer-fatal", (event, failure: unknown) => {
    assertTrustedIpcSender(event);
    options.onRendererFatal(event.sender.id, failure);
  });
  return () => storageCleanup;
}
