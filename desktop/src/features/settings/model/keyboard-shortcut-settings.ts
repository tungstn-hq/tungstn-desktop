import type { CommandId } from "@/core/commands/ids";
import {
  commandHasDefaultShortcut,
  getDefaultShortcuts,
  type CustomShortcutMap,
} from "@/core/shortcuts/keymap";

export interface DraftKeyboardShortcutRow {
  id: string;
  commandId: CommandId | null;
  keys: string | null;
}

export function createDraftKeyboardShortcutRow(
  id: string,
): DraftKeyboardShortcutRow {
  return {
    id,
    commandId: null,
    keys: null,
  };
}

export function updateDraftKeyboardShortcutRows(
  rows: readonly DraftKeyboardShortcutRow[],
  draftId: string,
  updates: Partial<Omit<DraftKeyboardShortcutRow, "id">>,
): DraftKeyboardShortcutRow[] {
  return rows.map((row) =>
    row.id === draftId ? { ...row, ...updates } : row,
  );
}

export function removeDraftKeyboardShortcutRow(
  rows: readonly DraftKeyboardShortcutRow[],
  draftId: string,
): DraftKeyboardShortcutRow[] {
  return rows.filter((row) => row.id !== draftId);
}

export function keyboardShortcutsWithoutCommand(
  shortcuts: CustomShortcutMap,
  commandId: CommandId,
): CustomShortcutMap {
  const next = { ...shortcuts };
  if (commandHasDefaultShortcut(commandId)) {
    next[commandId] = null;
  } else {
    delete next[commandId];
  }
  return next;
}

export function keyboardShortcutsWithBinding(
  shortcuts: CustomShortcutMap,
  commandId: CommandId,
  keys: string,
): CustomShortcutMap {
  const defaultBinding = getDefaultShortcuts().find(
    (binding) => binding.command === commandId,
  );
  const next = { ...shortcuts };
  if (defaultBinding?.keys === keys) {
    delete next[commandId];
  } else {
    next[commandId] = keys;
  }
  return next;
}

export function keyboardShortcutsWithReassignedBinding(
  shortcuts: CustomShortcutMap,
  currentCommandId: CommandId,
  nextCommandId: CommandId,
  keys: string,
): CustomShortcutMap {
  return keyboardShortcutsWithBinding(
    keyboardShortcutsWithoutCommand(shortcuts, currentCommandId),
    nextCommandId,
    keys,
  );
}

export function keyboardShortcutsWithResetBinding(
  shortcuts: CustomShortcutMap,
  commandId: CommandId,
): CustomShortcutMap {
  const next = { ...shortcuts };
  delete next[commandId];
  return next;
}
