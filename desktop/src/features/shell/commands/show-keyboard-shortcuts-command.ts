import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { hasOpenShortcutModal } from "@/core/shortcuts/shortcut-manager";
import { useClientStore } from "@/stores/client-store";
import { useShellStore } from "../state/shell-store";

export const showKeyboardShortcutsCommand: AppCommand = {
  id: commandIds.showKeyboardShortcuts,
  title: "Show keyboard shortcuts",
  domain: "dialog",
  keywords: ["keys", "keybinds", "hotkeys"],
  allowInEditable: true,
  canRun: ctx => Boolean(useClientStore.getState().activeClientId) && !useShellStore.getState().shortcutOverviewOpen
    && (ctx.source === "command-palette" || !hasOpenShortcutModal()),
  run: () => useShellStore.getState().openShortcutOverview(),
};
