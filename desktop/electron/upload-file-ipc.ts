import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { getType } from "mime";
import { UploadFileGrants } from "./upload-file-grants";

export const uploadFileGrants = new UploadFileGrants(() => path.join(app.getPath("userData"), "image-preparation", "desktop-uploads"));

export function registerUploadFileIpc(isTrusted: (event: IpcMainInvokeEvent) => boolean) {
  const dialogs = new Set<number>();
  const watchedOwners = new Set<number>();
  const watchOwner = (event: IpcMainInvokeEvent) => {
    const owner = event.sender.id;
    if (watchedOwners.has(owner) || typeof event.sender.once !== "function") return;
    watchedOwners.add(owner);
    event.sender.once("destroyed", () => {
      watchedOwners.delete(owner);
      void uploadFileGrants.discardAllForOwner(owner);
    });
  };
  registerAllowedIpcHandler((channel, listener) => ipcMain.handle(channel, listener), "upload-file-transfer", async (event, op, args) => {
    if (!isTrusted(event)) throw new Error("Blocked IPC call from untrusted sender");
    const owner = event.sender.id;
    watchOwner(event);
    if (!args || typeof args !== "object") throw new Error("Invalid file transfer");
    if (op === "discard") return uploadFileGrants.discard(owner, args.grantId);
    if (op === "append") return uploadFileGrants.append(owner, args.grantId, args.bytes);
    if (op === "read") return uploadFileGrants.read(owner, args.grantId, args.offset);
    const { purpose } = args;
    if (
      purpose !== "avatar"
      && purpose !== "attachment"
      && purpose !== "emoticon"
      && purpose !== "role-icon"
    ) {
      throw new Error("Invalid file purpose");
    }
    if (op === "begin") return uploadFileGrants.begin(owner, purpose, args.size);
    if (op !== "pick") throw new Error("Unknown file transfer operation");
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (!parent || dialogs.has(owner)) return [];
    dialogs.add(owner);
    const grants = [];
    try {
      const allowMultiple = (purpose === "attachment" || purpose === "emoticon") && args.multiple === true;
      const imageOnly = purpose === "avatar" || purpose === "emoticon" || purpose === "role-icon";
      const selected = await dialog.showOpenDialog(parent, {
        properties: allowMultiple ? ["openFile", "multiSelections"] : ["openFile"],
        ...(imageOnly ? { filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "gif", "webp"] }] } : {}),
      });
      if (selected.canceled || event.sender.isDestroyed() || !isTrusted(event)) return [];
      if (selected.filePaths.length > 32) throw new Error("Choose at most 32 files");
      for (const selectedPath of selected.filePaths) {
        if (event.sender.isDestroyed() || !isTrusted(event)) {
          await Promise.allSettled(grants.map(grant => uploadFileGrants.discard(owner, grant.grantId)));
          return [];
        }
        const grant = await uploadFileGrants.selected(owner, purpose, selectedPath);
        grants.push({ ...grant, mimeType: getType(grant.filename) ?? "application/octet-stream" });
      }
      if (event.sender.isDestroyed() || !isTrusted(event)) {
        await Promise.allSettled(grants.map(grant => uploadFileGrants.discard(owner, grant.grantId)));
        return [];
      }
      return grants;
    } catch (error) {
      await Promise.allSettled(grants.map(grant => uploadFileGrants.discard(owner, grant.grantId)));
      throw error;
    } finally { dialogs.delete(owner); }
  });
}
