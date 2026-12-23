import type { AppCommand } from "@/core/commands/types";
import { showKeyboardShortcutsCommand } from "./show-keyboard-shortcuts-command";
import { closeDialogCommand } from "./close-dialog-command";
import { openInboxCommand } from "./open-inbox-command";
import { toggleCommandPaletteCommand } from "./toggle-command-palette-command";

export const shellCommands: AppCommand[] = [
  toggleCommandPaletteCommand,
  closeDialogCommand,
  openInboxCommand,
  showKeyboardShortcutsCommand,
];
