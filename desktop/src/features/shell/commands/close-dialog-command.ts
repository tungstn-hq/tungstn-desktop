import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import {
  canCloseSettingsOverlay,
  useShellStore,
} from "../state/shell-store";

function isInsideUnmanagedDialog(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) {
    return false;
  }
  const dialog = target.closest("[role='dialog'], [role='alertdialog']");
  return dialog !== null && !dialog.hasAttribute("data-settings-overlay");
}

export const closeDialogCommand: AppCommand = {
  id: commandIds.dialogClose,
  title: "Close dialog",
  domain: "dialog",
  allowInEditable: true,
  canRun: (ctx) => {
    const shell = useShellStore.getState();
    if (shell.shortcutOverviewOpen) {
      const target = ctx.target instanceof Element ? ctx.target : document.activeElement;
      return Boolean(target?.closest("[role='dialog'], [role='alertdialog']")?.hasAttribute("data-shortcut-overview"));
    }
    if (shell.commandPaletteOpen) return true;
    return (
      canCloseSettingsOverlay(shell)
      && !isInsideUnmanagedDialog(ctx.target)
    );
  },
  run: () => {
    const shell = useShellStore.getState();
    if (shell.shortcutOverviewOpen) {
      shell.closeShortcutOverview();
      return;
    }
    if (shell.commandPaletteOpen) {
      shell.closeCommandPalette();
      return;
    }
    if (canCloseSettingsOverlay(shell)) {
      shell.closeSettings();
    }
  },
};
