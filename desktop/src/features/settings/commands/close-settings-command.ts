import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import {
  canCloseSettingsOverlay,
  useShellStore,
} from "@/features/shell";

export const closeSettingsCommand: AppCommand = {
  id: commandIds.settingsClose,
  title: "Close settings",
  domain: "settings",
  keywords: ["preferences", "options", "dismiss"],
  canRun: () => canCloseSettingsOverlay(useShellStore.getState()),
  run: () => {
    useShellStore.getState().closeSettings();
  },
};
