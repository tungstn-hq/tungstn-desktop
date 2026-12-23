import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { useShellStore } from "@/features/shell";

export const openSettingsCommand: AppCommand = {
  id: commandIds.settingsOpen,
  title: "Open settings",
  domain: "settings",
  keywords: ["preferences", "options", "configuration"],
  run: () => {
    useShellStore.getState().openSettings();
  },
};
