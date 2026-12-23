import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { NavigationClickQueue } from "./navigation-click-queue";

let queue: NavigationClickQueue | null = null;
export function queueNotificationNavigation(clientId: string, roomId: string, eventId: string): void {
  queue?.enqueue({ clientId, roomId, eventId });
}
export function resetNavigationRenderer(): void { queue?.setReady(false); }

export function registerNavigationClickIpc(getWindow: () => BrowserWindow | null, isTrusted: (event: IpcMainInvokeEvent) => boolean): void {
  queue = new NavigationClickQueue((target) => getWindow()?.webContents.send("notification-clicked", target));
  registerAllowedIpcHandler(ipcMain.handle.bind(ipcMain), "navigation-ready", (event, ready) => {
    if (!isTrusted(event)) throw new Error("Blocked navigation request");
    queue?.setReady(ready === true);
  });
  registerAllowedIpcHandler(ipcMain.handle.bind(ipcMain), "navigation-ack", (event, requestId) => {
    if (!isTrusted(event) || typeof requestId !== "string") throw new Error("Blocked navigation request");
    queue?.acknowledge(requestId);
  });
}
