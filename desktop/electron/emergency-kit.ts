import { writeFile } from "node:fs/promises";
import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import type { EmergencyKitExportRequest, EmergencyKitExportResult } from "./preload-api";

function isRequest(value: unknown): value is EmergencyKitExportRequest {
  if (!value || typeof value !== "object") return false;
  const request = value as EmergencyKitExportRequest;
  return typeof request.operationId === "string" && request.operationId.length > 0 && request.operationId.length <= 128
    && typeof request.title === "string" && request.title.length > 0 && request.title.length <= 256
    && typeof request.content === "string" && request.content.length > 0 && request.content.length <= 32_768;
}

/** Native export retains secrets only until the user-selected operation ends. */
export function registerEmergencyKitIpc(options: {
  getMainWindow: () => BrowserWindow | null;
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
}): void {
  let active: { id: string; senderId: number; cancel: () => void } | null = null;
  app.on("before-quit", () => active?.cancel());
  registerAllowedIpcHandler(ipcMain.handle.bind(ipcMain), "emergency-kit-cancel", (event, id: unknown) => {
    if (options.isTrustedIpcSender(event) && active && active.id === id && active.senderId === event.sender.id) active.cancel();
  });
  registerAllowedIpcHandler(ipcMain.handle.bind(ipcMain), "emergency-kit-export", async (event, raw: unknown): Promise<EmergencyKitExportResult> => {
    if (!options.isTrustedIpcSender(event) || !isRequest(raw) || active) return { status: "failed" };
    const parent = options.getMainWindow();
    if (!parent || parent.isDestroyed()) return { status: "failed" };
    let content = raw.content;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      content = "";
    };
    const operation = { id: raw.operationId, senderId: event.sender.id, cancel };
    active = operation;
    const current = () => !cancelled && !parent.isDestroyed() && options.isTrustedIpcSender(event);
    const navigated = (_event: unknown, _url: string, _inPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame) cancel();
    };
    event.sender.on("did-start-navigation", navigated);
    event.sender.once("destroyed", cancel);
    try {
      const selected = await dialog.showSaveDialog(parent, {
        title: raw.title, defaultPath: "tungstn-emergency-kit.txt",
        filters: [{ name: "UTF-8", extensions: ["txt"] }],
      });
      if (selected.canceled || !selected.filePath || !current()) return { status: "cancelled" };
      // No renderer-supplied destination, app download history, or temporary file.
      // Once started, a write cannot be promised to roll back on cancellation.
      await writeFile(selected.filePath, content, { encoding: "utf8", mode: 0o600 });
      return { status: "completed" };
    } catch {
      // Native errors can contain the destination or document; never expose/log them.
      return { status: cancelled ? "cancelled" : "failed" };
    } finally {
      content = "";
      event.sender.removeListener("did-start-navigation", navigated);
      event.sender.removeListener("destroyed", cancel);
      if (active === operation) active = null;
    }
  });
}
