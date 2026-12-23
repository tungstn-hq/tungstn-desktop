import { useState } from "react";
import type { CommandId } from "@/core/commands/ids";
import {
  applyCustomShortcuts,
  getDefaultShortcuts,
  orderShortcutBindings,
  serializeCustomShortcutMap,
  type CustomShortcutMap,
} from "@/core/shortcuts/keymap";
import {
  createDraftKeyboardShortcutRow,
  keyboardShortcutsWithBinding,
  keyboardShortcutsWithReassignedBinding,
  keyboardShortcutsWithResetBinding,
  keyboardShortcutsWithoutCommand,
  removeDraftKeyboardShortcutRow,
  type DraftKeyboardShortcutRow,
  updateDraftKeyboardShortcutRows,
} from "@/features/settings/model/keyboard-shortcut-settings";
import {
  createDraftSystemShortcutRow,
  removeDraftSystemShortcutRow,
  serializeSystemShortcutSettings,
  systemShortcutIsActive,
  systemShortcutSettingWithTrigger,
  systemShortcutsWithEnabled,
  systemShortcutsWithReassignedCommand,
  systemShortcutsWithoutCommand,
  type DraftSystemShortcutRow,
  type SystemShortcutSetting,
  updateDraftSystemShortcutRows,
  upsertSystemShortcut,
} from "@/features/settings/model/system-shortcut-settings";

interface ShortcutPreference<T> {
  setValue: (value: T) => Promise<void>;
}

interface UseShortcutSettingsActionsOptions {
  customShortcuts: CustomShortcutMap;
  systemShortcutSettings: SystemShortcutSetting[];
  shortcutsPreference: ShortcutPreference<string>;
  systemShortcutsPreference: ShortcutPreference<string>;
  reloadSystemShortcutsStatus: () => Promise<void>;
}

export function useShortcutSettingsActions({
  customShortcuts,
  systemShortcutSettings,
  shortcutsPreference,
  systemShortcutsPreference,
  reloadSystemShortcutsStatus,
}: UseShortcutSettingsActionsOptions) {
  const [draftSystemShortcuts, setDraftSystemShortcuts] = useState<
    DraftSystemShortcutRow[]
  >([]);
  const [draftKeyboardShortcuts, setDraftKeyboardShortcuts] = useState<
    DraftKeyboardShortcutRow[]
  >([]);
  const [keyboardShortcutOrder, setKeyboardShortcutOrder] = useState<
    CommandId[]
  >([]);

  const updateKeyboardShortcutOrder = (
    update: (commandIds: CommandId[]) => CommandId[],
  ) => {
    setKeyboardShortcutOrder((currentOrder) => {
      const effectiveShortcuts = applyCustomShortcuts(
        getDefaultShortcuts(),
        customShortcuts,
      );
      const commandIds = orderShortcutBindings(
        effectiveShortcuts,
        currentOrder,
      ).map((binding) => binding.command);
      return update(commandIds);
    });
  };

  const updateShortcut = async (commandId: CommandId, keys: string) => {
    const next = keyboardShortcutsWithBinding(customShortcuts, commandId, keys);
    await shortcutsPreference.setValue(serializeCustomShortcutMap(next));
  };

  const updateKeyboardShortcutAction = async (
    currentCommandId: CommandId,
    nextCommandId: CommandId,
    keys: string,
  ) => {
    updateKeyboardShortcutOrder((commandIds) =>
      commandIds.map((commandId) =>
        commandId === currentCommandId ? nextCommandId : commandId,
      ));
    const next = keyboardShortcutsWithReassignedBinding(
      customShortcuts,
      currentCommandId,
      nextCommandId,
      keys,
    );
    await shortcutsPreference.setValue(serializeCustomShortcutMap(next));
  };

  const unassignKeyboardShortcut = async (commandId: CommandId) => {
    updateKeyboardShortcutOrder((commandIds) =>
      commandIds.filter((candidate) => candidate !== commandId));
    const next = keyboardShortcutsWithoutCommand(customShortcuts, commandId);
    await shortcutsPreference.setValue(serializeCustomShortcutMap(next));
  };

  const resetShortcut = async (commandId: CommandId) => {
    const next = keyboardShortcutsWithResetBinding(
      customShortcuts,
      commandId,
    );
    await shortcutsPreference.setValue(serializeCustomShortcutMap(next));
  };

  const updateSystemShortcut = async (
    commandId: CommandId,
    preferredTrigger: string | null,
  ) => {
    const nextSetting = systemShortcutSettingWithTrigger(
      systemShortcutSettings,
      commandId,
      preferredTrigger,
    );
    const next = upsertSystemShortcut(systemShortcutSettings, nextSetting);
    if (systemShortcutIsActive(nextSetting)) {
      await unassignKeyboardShortcut(commandId);
    }
    await systemShortcutsPreference.setValue(
      serializeSystemShortcutSettings(next),
    );
    await reloadSystemShortcutsStatus();
  };

  const updateSystemShortcutAction = async (
    currentCommandId: CommandId,
    nextCommandId: CommandId,
  ) => {
    const next = systemShortcutsWithReassignedCommand(
      systemShortcutSettings,
      currentCommandId,
      nextCommandId,
    );
    const nextSetting = next.find(
      (setting) => setting.commandId === nextCommandId,
    );
    if (nextSetting && systemShortcutIsActive(nextSetting)) {
      await unassignKeyboardShortcut(nextCommandId);
    }
    await systemShortcutsPreference.setValue(
      serializeSystemShortcutSettings(next),
    );
    await reloadSystemShortcutsStatus();
  };

  const addDraftSystemShortcut = () => {
    setDraftSystemShortcuts((rows) => [
      ...rows,
      createDraftSystemShortcutRow(crypto.randomUUID()),
    ]);
  };

  const addDraftKeyboardShortcut = () => {
    setDraftKeyboardShortcuts((rows) => [
      ...rows,
      createDraftKeyboardShortcutRow(crypto.randomUUID()),
    ]);
  };

  const updateDraftSystemShortcut = (
    draftId: string,
    updates: Partial<Omit<DraftSystemShortcutRow, "id">>,
  ) => {
    setDraftSystemShortcuts((rows) =>
      updateDraftSystemShortcutRows(rows, draftId, updates),
    );
  };

  const updateDraftKeyboardShortcut = (
    draftId: string,
    updates: Partial<Omit<DraftKeyboardShortcutRow, "id">>,
  ) => {
    setDraftKeyboardShortcuts((rows) =>
      updateDraftKeyboardShortcutRows(rows, draftId, updates),
    );
  };

  const commitDraftKeyboardShortcut = async (
    draft: DraftKeyboardShortcutRow,
    commandId: CommandId,
    keys = draft.keys,
  ) => {
    if (!keys) {
      updateDraftKeyboardShortcut(draft.id, { commandId });
      return;
    }
    updateKeyboardShortcutOrder((commandIds) => [
      ...commandIds.filter((candidate) => candidate !== commandId),
      commandId,
    ]);
    await updateShortcut(commandId, keys);
    setDraftKeyboardShortcuts((rows) =>
      rows.filter((row) => row.id !== draft.id),
    );
  };

  const commitDraftSystemShortcut = async (
    draft: DraftSystemShortcutRow,
    commandId: CommandId,
  ) => {
    const nextSetting = {
      commandId,
      preferredTrigger: draft.preferredTrigger,
      enabled: draft.enabled,
    };
    const next = upsertSystemShortcut(systemShortcutSettings, nextSetting);
    setDraftSystemShortcuts((rows) =>
      removeDraftSystemShortcutRow(rows, draft.id),
    );
    if (systemShortcutIsActive(nextSetting)) {
      await unassignKeyboardShortcut(commandId);
    }
    await systemShortcutsPreference.setValue(
      serializeSystemShortcutSettings(next),
    );
    await reloadSystemShortcutsStatus();
  };

  const removeDraftSystemShortcut = (draftId: string) => {
    setDraftSystemShortcuts((rows) =>
      removeDraftSystemShortcutRow(rows, draftId),
    );
  };

  const removeDraftKeyboardShortcut = (draftId: string) => {
    setDraftKeyboardShortcuts((rows) =>
      removeDraftKeyboardShortcutRow(rows, draftId),
    );
  };

  const removeKeyboardShortcut = async (commandId: CommandId) => {
    await unassignKeyboardShortcut(commandId);
  };

  const removeSystemShortcut = async (commandId: CommandId) => {
    const next = systemShortcutsWithoutCommand(
      systemShortcutSettings,
      commandId,
    );
    await systemShortcutsPreference.setValue(
      serializeSystemShortcutSettings(next),
    );
    await reloadSystemShortcutsStatus();
  };

  const setSystemShortcutEnabled = async (
    commandId: CommandId,
    enabled: boolean,
  ) => {
    const next = systemShortcutsWithEnabled(
      systemShortcutSettings,
      commandId,
      enabled,
    );
    const nextSetting = next.find((setting) => setting.commandId === commandId);
    if (nextSetting && systemShortcutIsActive(nextSetting)) {
      await unassignKeyboardShortcut(commandId);
    }
    await systemShortcutsPreference.setValue(
      serializeSystemShortcutSettings(next),
    );
    await reloadSystemShortcutsStatus();
  };

  return {
    draftSystemShortcuts,
    draftKeyboardShortcuts,
    keyboardShortcutOrder,
    updateShortcut,
    updateKeyboardShortcutAction,
    removeKeyboardShortcut,
    resetShortcut,
    updateSystemShortcut,
    updateSystemShortcutAction,
    addDraftSystemShortcut,
    addDraftKeyboardShortcut,
    updateDraftSystemShortcut,
    updateDraftKeyboardShortcut,
    commitDraftKeyboardShortcut,
    commitDraftSystemShortcut,
    removeDraftSystemShortcut,
    removeDraftKeyboardShortcut,
    removeSystemShortcut,
    setSystemShortcutEnabled,
  };
}
