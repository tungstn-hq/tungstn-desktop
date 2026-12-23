import { useEffect, useState } from "react";
import { getGlobalShortcutsStatus } from "@/core/bridge/desktop-integration";
import { onCoreEvent } from "@/core/bridge/events";
import type { GlobalShortcutsStatus } from "@/core/types";

const initialGlobalStatus: GlobalShortcutsStatus = {
  state: "Unavailable",
  message: "Loading system shortcut status.",
  version: null,
  canConfigure: false,
  pendingApply: false,
  desktopEnvironment: null,
  shortcuts: [],
};

export function useGlobalShortcutStatus() {
  const [globalStatus, setGlobalStatus] = useState(initialGlobalStatus);
  useEffect(() => {
    let acceptRead = true;
    void getGlobalShortcutsStatus()
      .then((status) => {
        if (acceptRead) setGlobalStatus(status);
      })
      .catch((error) => {
        if (acceptRead) {
          setGlobalStatus({
            ...initialGlobalStatus,
            state: "Error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });

    const unlisten = onCoreEvent((event) => {
      if (event.domain === "GlobalShortcutsStatusChanged") {
        acceptRead = false;
        setGlobalStatus(event.payload);
      }
    });
    return () => {
      acceptRead = false;
      unlisten();
    };
  }, []);

  return { globalStatus, setGlobalStatus };
}
