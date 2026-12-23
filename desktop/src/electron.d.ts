import type { ElectronAPI } from "../electron/preload-api";

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

export {};
