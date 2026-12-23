import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { registerAllowedIpcHandler } from "./ipc-allowlist";

export interface EmbedSessionClearOptions {
  clearPreviewCache?: boolean;
}

interface EmbedSessionIpcOptions {
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  onClearPreviewCache: () => void;
  clearThirdPartyStorage: () => Promise<void>;
}

function parseEmbedSessionClearOptions(raw: unknown): { clearPreviewCache: boolean } {
  if (raw === undefined) {
    return { clearPreviewCache: true };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid embed session clear options");
  }
  const clearPreviewCache = (raw as { clearPreviewCache?: unknown }).clearPreviewCache;
  if (clearPreviewCache !== undefined && typeof clearPreviewCache !== "boolean") {
    throw new Error("Invalid embed session clear options");
  }
  return { clearPreviewCache: clearPreviewCache ?? true };
}

export function registerEmbedSessionIpc(
  options: EmbedSessionIpcOptions,
): () => Promise<void> {
  let pendingCleanup = Promise.resolve();

  registerAllowedIpcHandler(
    (allowedChannel, listener) => {
      ipcMain.handle(allowedChannel, listener);
    },
    "embed-session-clear",
    async (event, rawOptions: unknown) => {
      if (!options.isTrustedIpcSender(event)) {
        throw new Error("Blocked IPC call from untrusted sender");
      }
      const parsed = parseEmbedSessionClearOptions(rawOptions);
      if (parsed.clearPreviewCache) {
        options.onClearPreviewCache();
      }
      const current = pendingCleanup
        .catch(() => {})
        .then(() => options.clearThirdPartyStorage());
      pendingCleanup = current.catch(() => {
        console.warn("[privacy] Could not clear third-party embed session storage");
      });
      await pendingCleanup;
    },
  );

  return () => pendingCleanup;
}
