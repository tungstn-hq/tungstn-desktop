import { useEffect, useState } from "react";
import {
  getFallbackSystemThemeSnapshot,
  getSystemThemeColors,
  subscribeSystemThemeColors,
  type SystemThemeSnapshot,
} from "@/core/platform/system-theme";

let cachedSnapshot: SystemThemeSnapshot | null = null;
let snapshotVersion = 0;
const snapshotListeners = new Set<(snapshot: SystemThemeSnapshot) => void>();

export function updateSharedSystemThemeSnapshot(snapshot: SystemThemeSnapshot): void {
  snapshotVersion += 1;
  cachedSnapshot = snapshot;
  snapshotListeners.forEach((listener) => listener(snapshot));
}

export function resetSharedSystemThemeSnapshotForTests(): void {
  cachedSnapshot = null;
  snapshotVersion = 0;
}

export function useSystemThemeSnapshot(): SystemThemeSnapshot {
  const [snapshot, setSnapshot] = useState<SystemThemeSnapshot>(
    () => cachedSnapshot ?? getFallbackSystemThemeSnapshot(),
  );

  useEffect(() => {
    let active = true;
    const handleUpdate = (next: SystemThemeSnapshot) => {
      if (active) setSnapshot(next);
    };

    snapshotListeners.add(handleUpdate);

    // Subscribe to live OS theme pushes before issuing the initial pull so
    // any push arriving while the pull is in flight supersedes the stale pull.
    const unsubscribe = subscribeSystemThemeColors((next) => {
      updateSharedSystemThemeSnapshot(next);
    });

    const requestVersion = snapshotVersion;
    void getSystemThemeColors().then((next) => {
      if (!active || snapshotVersion !== requestVersion) return;
      updateSharedSystemThemeSnapshot(next);
    });

    return () => {
      active = false;
      snapshotListeners.delete(handleUpdate);
      unsubscribe();
    };
  }, []);

  return snapshot;
}
