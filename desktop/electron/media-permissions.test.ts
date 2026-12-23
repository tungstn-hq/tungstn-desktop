import type { BrowserWindow, Session } from "electron";
import { describe, expect, it, vi } from "vitest";
import { registerAppMediaPermissions } from "./media-permissions";
import { APP_DOCUMENT_URL } from "./security";

describe("application media permission handlers", () => {
  it.each([false, true])("allows application camera, microphone and capture requests (dev=%s)", (isDev) => {
    const url = isDev ? "http://localhost:5173/#/chat" : `${APP_DOCUMENT_URL}#/chat`;
    const frame = { url, detached: false, isDestroyed: () => false };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
    const request = vi.fn();
    const check = vi.fn();
    registerAppMediaPermissions({ setPermissionRequestHandler: request, setPermissionCheckHandler: check } as unknown as Session, () => win, { isDev });
    const requestHandler = request.mock.calls[0][0] as NonNullable<Parameters<Session["setPermissionRequestHandler"]>[0]>;
    const checkHandler = check.mock.calls[0][0] as NonNullable<Parameters<Session["setPermissionCheckHandler"]>[0]>;
    const callback = vi.fn();
    const details = { requestingUrl: url, isMainFrame: true };
    for (const mediaType of ["audio", "video"] as const) {
      expect(checkHandler(win.webContents, "media", isDev ? "http://localhost:5173" : "tungstn-app://renderer", { ...details, mediaType })).toBe(true);
      requestHandler(win.webContents, "media", callback, details);
      expect(callback).toHaveBeenLastCalledWith(true);
    }
    requestHandler(win.webContents, "display-capture", callback, details);
    expect(callback).toHaveBeenLastCalledWith(true);
    expect(checkHandler(win.webContents, "display-capture", isDev ? "http://localhost:5173" : "tungstn-app://renderer", details)).toBe(true);
    for (const invalid of [{ ...details, isMainFrame: false }, { ...details, requestingUrl: "file://" }, { ...details, requestingUrl: "file:///tmp/other.html" }]) {
      requestHandler(win.webContents, "media", callback, invalid);
      expect(callback).toHaveBeenLastCalledWith(false);
      expect(checkHandler(win.webContents, "media", "file://", invalid)).toBe(false);
      expect(checkHandler(win.webContents, "display-capture", "file://", invalid)).toBe(false);
    }
    requestHandler(win.webContents, "geolocation", callback, details);
    expect(callback).toHaveBeenLastCalledWith(false);
    expect(checkHandler(null, "media", "file://", details)).toBe(false);
    frame.detached = true;
    requestHandler(win.webContents, "display-capture", callback, details);
    expect(callback).toHaveBeenLastCalledWith(false);
    expect(checkHandler(win.webContents, "display-capture", isDev ? "http://localhost:5173" : "tungstn-app://renderer", details)).toBe(false);
  });
});
