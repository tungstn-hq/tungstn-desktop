import { useSyncExternalStore } from "react";
import { getElectronApi } from "@/core/platform/electron-api";

const listeners = new Set<() => void>();
let listenersInstalled = false;
let usingElectronNativeState = false;

function readWindowActive(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible" && document.hasFocus();
}

let windowActive = readWindowActive();

function notifyListeners() {
  for (const listener of listeners) listener();
}

function setWindowActive(nextActive: boolean) {
  if (windowActive === nextActive) return;
  windowActive = nextActive;
  notifyListeners();
}

function updateWindowActive() {
  setWindowActive(readWindowActive());
}

function handleWindowBlur() {
  setWindowActive(false);
}

function handleWindowFocus() {
  if (typeof document === "undefined") return;
  setWindowActive(document.visibilityState === "visible");
}

function ensureListenersInstalled() {
  if (
    listenersInstalled
    || typeof window === "undefined"
    || typeof document === "undefined"
  ) {
    return;
  }

  listenersInstalled = true;
  const electronApi = getElectronApi();
  if (electronApi?.getWindowActive && electronApi.onWindowActiveChanged) {
    usingElectronNativeState = true;
    electronApi.onWindowActiveChanged(setWindowActive);
    void electronApi.getWindowActive().then(setWindowActive).catch(() => {
      updateWindowActive();
    });
    return;
  }

  document.addEventListener("visibilitychange", updateWindowActive);
  window.addEventListener("focus", handleWindowFocus);
  window.addEventListener("blur", handleWindowBlur);
}

function subscribe(listener: () => void): () => void {
  ensureListenersInstalled();
  listeners.add(listener);
  if (!usingElectronNativeState) {
    updateWindowActive();
  }
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return windowActive;
}

export function useWindowActive(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => true);
}
