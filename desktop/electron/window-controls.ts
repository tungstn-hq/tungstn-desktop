import { windowShortcuts } from "./menu-shortcuts";
import {
  ipcMain,
  Menu,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import {
  registerAllowedIpcHandler,
  registerAllowedIpcListener,
} from "./ipc-allowlist";

interface WindowControlIpcOptions {
  isDev: boolean;
  getMainWindow: () => BrowserWindow | null;
  isMainWindowVisible: () => boolean;
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
}

export function registerWindowControlIpc(options: WindowControlIpcOptions): void {
  registerAllowedIpcHandler(
    (channel, listener) => ipcMain.handle(channel, listener),
    "get-window-shortcuts",
    event => options.isTrustedIpcSender(event) ? windowShortcuts(Menu.getApplicationMenu(), options.isDev) : [],
  );
  registerAllowedIpcHandler(
    (allowedChannel, listener) => {
      ipcMain.handle(allowedChannel, listener);
    },
    "get-window-active",
    (event) => {
      if (!options.isTrustedIpcSender(event)) return false;
      const mainWindow = options.getMainWindow();
      return Boolean(
        mainWindow
        && mainWindow.isVisible()
        && !mainWindow.isMinimized()
        && mainWindow.isFocused()
      );
    },
  );

  registerAllowedIpcHandler(
    (allowedChannel, listener) => {
      ipcMain.handle(allowedChannel, listener);
    },
    "get-window-visible",
    (event) => {
      if (!options.isTrustedIpcSender(event)) return false;
      return options.isMainWindowVisible();
    },
  );

  registerAllowedIpcListener(
    (allowedChannel, listener) => {
      ipcMain.on(allowedChannel, listener);
    },
    "window-minimize",
    (event) => {
      if (!options.isTrustedIpcSender(event)) return;
      options.getMainWindow()?.minimize();
    },
  );

  registerAllowedIpcListener(
    (allowedChannel, listener) => {
      ipcMain.on(allowedChannel, listener);
    },
    "window-maximize",
    (event) => {
      if (!options.isTrustedIpcSender(event)) return;
      const mainWindow = options.getMainWindow();
      if (mainWindow?.isMaximized()) mainWindow.unmaximize();
      else mainWindow?.maximize();
    },
  );

  registerAllowedIpcListener(
    (allowedChannel, listener) => {
      ipcMain.on(allowedChannel, listener);
    },
    "window-close",
    (event) => {
      if (!options.isTrustedIpcSender(event)) return;
      options.getMainWindow()?.close();
    },
  );
}
