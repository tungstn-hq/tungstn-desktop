import { useSyncExternalStore } from "react";
import { getElectronApi } from "@/core/platform/electron-api";
import { canCloseSettingsOverlay, useShellStore } from "@/features/shell";

export interface WindowVisibilityState {
  windowVisible: boolean;
  documentVisible: boolean;
  visible: boolean;
}

const SERVER_SNAPSHOT: WindowVisibilityState = {
  windowVisible: true,
  documentVisible: true,
  visible: true,
};

const listeners = new Set<() => void>();
let listenersInstalled = false;
let subscriptionGeneration = 0;
let unsubscribeElectronVisible: (() => void) | null = null;

function readDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden";
}

let snapshot: WindowVisibilityState = {
  windowVisible: true,
  documentVisible: readDocumentVisible(),
  visible: readDocumentVisible(),
};

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function updateSnapshot(
  nextWindowVisible: boolean,
  nextDocumentVisible: boolean,
  notify = true,
): void {
  const nextVisible = nextWindowVisible && nextDocumentVisible;
  if (
    snapshot.windowVisible === nextWindowVisible
    && snapshot.documentVisible === nextDocumentVisible
    && snapshot.visible === nextVisible
  ) {
    return;
  }
  snapshot = {
    windowVisible: nextWindowVisible,
    documentVisible: nextDocumentVisible,
    visible: nextVisible,
  };
  if (notify) notifyListeners();
}

function handleDocumentVisibilityChange(): void {
  updateSnapshot(snapshot.windowVisible, readDocumentVisible());
}

function installListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;
  const generation = ++subscriptionGeneration;
  let receivedElectronPush = false;

  updateSnapshot(true, readDocumentVisible(), false);

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleDocumentVisibilityChange);
  }

  const electronApi = getElectronApi();
  if (electronApi?.getWindowVisible && electronApi.onWindowVisibleChanged) {
    unsubscribeElectronVisible = electronApi.onWindowVisibleChanged((visible) => {
      if (generation !== subscriptionGeneration) return;
      receivedElectronPush = true;
      updateSnapshot(visible, snapshot.documentVisible);
    });
    void electronApi.getWindowVisible()
      .then((visible) => {
        if (generation !== subscriptionGeneration || receivedElectronPush) return;
        updateSnapshot(Boolean(visible), snapshot.documentVisible);
      })
      .catch(() => undefined);
  }
}

function uninstallListeners(): void {
  if (!listenersInstalled) return;
  listenersInstalled = false;
  subscriptionGeneration += 1;
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleDocumentVisibilityChange);
  }
  unsubscribeElectronVisible?.();
  unsubscribeElectronVisible = null;
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    installListeners();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      uninstallListeners();
    }
  };
}

function getSnapshot(): WindowVisibilityState {
  if (!listenersInstalled) {
    const nextDocumentVisible = readDocumentVisible();
    if (
      snapshot.documentVisible !== nextDocumentVisible
      || !snapshot.windowVisible
    ) {
      snapshot = {
        windowVisible: true,
        documentVisible: nextDocumentVisible,
        visible: nextDocumentVisible,
      };
    }
  }
  return snapshot;
}

export function useWindowVisibility(): WindowVisibilityState {
  return useSyncExternalStore(subscribe, getSnapshot, () => SERVER_SNAPSHOT);
}

/** True while a full-screen Settings overlay hides the underlying workspace. */
export function useWorkspaceHiddenBehindSettings(): boolean {
  return useShellStore(canCloseSettingsOverlay);
}
