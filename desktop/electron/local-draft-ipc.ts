import type { DraftFlushMode } from "./quit-preparation";
import { randomUUID } from "node:crypto";
import { app, ipcMain, safeStorage, type IpcMainInvokeEvent, type BrowserWindow } from "electron";
import path from "node:path";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { assessLinuxSecureStorage } from "./linux-password-store-policy";
import { LocalDraftRepository } from "./local-draft-repository";

export function registerLocalDraftIpc(isTrusted: (event: IpcMainInvokeEvent) => boolean, assertMayWrite?: (clientId: unknown) => void) {
  const pending = new Map<string, (ok: boolean) => void>();
  const assertCipher = () => {
    const available = safeStorage.isEncryptionAvailable();
    const secure = process.platform === "linux"
      ? assessLinuxSecureStorage(safeStorage.getSelectedStorageBackend(), available).secure
      : available;
    if (!secure) {
      throw new Error("Secure draft storage is unavailable");
    }
  };
  const repository = new LocalDraftRepository(path.join(app.getPath("userData"), "local-drafts-v1"), {
    encrypt: (value) => { assertCipher(); return safeStorage.encryptString(value); },
    decrypt: (value) => { assertCipher(); return safeStorage.decryptString(value); },
  });
  for (const [channel, handler] of [
    ["draft-read", repository.read.bind(repository)],
    ["draft-archive-thread", repository.archiveThread.bind(repository)],
    ["draft-write", repository.write.bind(repository)],
    ["draft-recover", repository.recover.bind(repository)],
    ["draft-list", repository.list.bind(repository)],
    ["draft-clear-account", repository.clearAccount.bind(repository)],
  ] as const) {
    registerAllowedIpcHandler(ipcMain.handle.bind(ipcMain), channel, (event, ...args) => {
      if (!isTrusted(event)) throw new Error("Blocked draft request");
      assertMayWrite?.(args[0]);
      // Each method validates its serialized arguments before accessing storage.
      return (handler as (...values: unknown[]) => unknown)(...args);
    });
  }
  registerAllowedIpcHandler(ipcMain.handle.bind(ipcMain), "draft-flush-complete", (event, requestId, ok) => {
    if (!isTrusted(event) || typeof requestId !== "string") throw new Error("Blocked draft acknowledgement");
    pending.get(requestId)?.(ok === true);
  });
  const flush = (window: BrowserWindow | null, mode: DraftFlushMode) => {
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return Promise.resolve(true);
    const requestId = randomUUID();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { pending.delete(requestId); resolve(false); }, 5000);
      pending.set(requestId, (ok) => { clearTimeout(timer); pending.delete(requestId); resolve(ok); });
      window.webContents.send("draft-flush-request", requestId, mode);
    });
  };
  return Object.assign(flush, { clearAccount: repository.clearAccount.bind(repository) });
}
