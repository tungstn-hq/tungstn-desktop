import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { useShellStore } from "../state/shell-store";

export const toggleCommandPaletteCommand: AppCommand = {
  id: commandIds.commandPaletteToggle,
  title: "Toggle command palette",
  domain: "commandPalette",
  allowInEditable: true,
  run: () => {
    useShellStore.getState().toggleCommandPalette();
  },
};
