//! Sandboxed preload for the isolated Windows screen-share picker window.
//!
//! Zero relative runtime imports are allowed here (sandboxed Electron preload).

import { contextBridge, ipcRenderer } from "electron";

interface PickerConfirmPayload {
  videoKey: string;
  audioKey: string;
}

const pickerAPI = Object.freeze({
  ready(): Promise<unknown> {
    return ipcRenderer.invoke("screen-share-picker-ready");
  },
  onState(callback: (state: unknown) => void): () => void {
    if (typeof callback !== "function") {
      return () => {};
    }
    const listener = (_event: unknown, state: unknown) => {
      callback(state);
    };
    ipcRenderer.on("screen-share-picker-state", listener);
    return () => {
      ipcRenderer.removeListener("screen-share-picker-state", listener);
    };
  },
  refresh(): Promise<void> {
    return ipcRenderer.invoke("screen-share-picker-refresh");
  },
  refreshAudio(): Promise<void> {
    return ipcRenderer.invoke("screen-share-picker-refresh-audio");
  },
  confirm(payload: PickerConfirmPayload): Promise<void> {
    return ipcRenderer.invoke("screen-share-picker-confirm", {
      videoKey: typeof payload?.videoKey === "string" ? payload.videoKey : "",
      audioKey: typeof payload?.audioKey === "string" ? payload.audioKey : "none",
    });
  },
  cancel(): Promise<void> {
    return ipcRenderer.invoke("screen-share-picker-cancel");
  },
  stopSharing(): Promise<void> {
    return ipcRenderer.invoke("screen-share-picker-stop");
  },
});

contextBridge.exposeInMainWorld("pickerAPI", pickerAPI);
