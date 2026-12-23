import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type IpcMainEvent } from "electron";
import { registerAllowedIpcHandler, registerAllowedIpcListener } from "./ipc-allowlist";
import { nativeI18n } from "./native-i18n";
import type { DesktopUpdates } from "./desktop-updates";
import { isDesktopUpdateMode, type UpdateActivity } from "./desktop-update-types";

export function registerDesktopUpdateIpc(updates: DesktopUpdates, trusted: (event: IpcMainInvokeEvent | IpcMainEvent) => boolean,
  window: () => BrowserWindow | null, transfers: () => boolean, restart: () => Promise<void>) {
  let restarting: Promise<void> | undefined;
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    registerAllowedIpcHandler(ipcMain.handle.bind(ipcMain), channel, (event, ...args) => {
      if (!trusted(event)) throw new Error("Blocked update request");
      return fn(...args);
    });
  handle("update-status", async () => { await updates.initialize(); return updates.status; });
  handle("update-set-mode", mode => {
    if (!isDesktopUpdateMode(mode)) throw new Error("Invalid update mode");
    return updates.setMode(mode);
  });
  handle("update-check", () => updates.check(true));
  handle("update-releases", () => updates.openReleases());
  handle("update-restart", raw => {
    const activity = raw as UpdateActivity | undefined;
    if (typeof activity?.call !== "boolean" || typeof activity.share !== "boolean" || typeof activity.transfer !== "boolean") throw new Error("Invalid restart request");
    if (updates.status.phase !== "ready") return;
    return restarting ??= (async () => {
      const win = window();
      if (!win || win.isDestroyed()) return;
      const t = nativeI18n.t.bind(nativeI18n);
      const interruptions = [
        activity.call && t("updater.call", { defaultValue: "Your call will end." }),
        activity.share && t("updater.share", { defaultValue: "Screen sharing will stop." }),
        (activity.transfer || transfers()) && t("updater.transfer", { defaultValue: "Active file transfers will be interrupted." }),
      ].filter(Boolean);
      if (interruptions.length) {
        const answer = await dialog.showMessageBox(win, {
          type: "question", message: t("updater.confirm", { defaultValue: "Restart to update Tungstn?" }),
          detail: interruptions.join(" "), defaultId: 0, cancelId: 0,
          buttons: [t("updater.stay", { defaultValue: "Keep working" }), t("updater.restart", { defaultValue: "Restart to update" })],
        });
        if (answer.response !== 1) return;
      }
      await restart();
    })().finally(() => { restarting = undefined; });
  });
  registerAllowedIpcListener(ipcMain.on.bind(ipcMain), "update-online", event => { if (trusted(event)) updates.wake(); });
}
