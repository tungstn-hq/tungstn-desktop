import type { CommandId } from "@/core/commands/ids";
import type { CustomShortcutMap } from "@/core/shortcuts/keymap";
import { keyboardShortcutsWithoutCommand } from "./keyboard-shortcut-settings";
import { nativeTriggerParts, xdgShortcutKeyName } from "./shortcut-triggers";

export {
  defaultPushToTalkSystemShortcutSetting,
  defaultSystemShortcutSettings,
  defaultSystemShortcutSettingsJson,
  parseSystemShortcutSettings,
  serializeSystemShortcutSettings,
  systemShortcutIsActive,
  type SystemShortcutSetting,
} from "@/core/shortcuts/system-shortcut-preferences";
import { systemShortcutIsActive, type SystemShortcutSetting } from "@/core/shortcuts/system-shortcut-preferences";

export interface DraftSystemShortcutRow {
  id: string;
  commandId: CommandId | null;
  preferredTrigger: string | null;
  enabled: boolean;
}

export function createDraftSystemShortcutRow(
  id: string,
): DraftSystemShortcutRow {
  return {
    id,
    commandId: null,
    preferredTrigger: null,
    enabled: true,
  };
}

export function updateDraftSystemShortcutRows(
  rows: readonly DraftSystemShortcutRow[],
  draftId: string,
  updates: Partial<Omit<DraftSystemShortcutRow, "id">>,
): DraftSystemShortcutRow[] {
  return rows.map((row) =>
    row.id === draftId ? { ...row, ...updates } : row,
  );
}

export function removeDraftSystemShortcutRow(
  rows: readonly DraftSystemShortcutRow[],
  draftId: string,
): DraftSystemShortcutRow[] {
  return rows.filter((row) => row.id !== draftId);
}

export type SystemShortcutConflictTarget =
  | { kind: "setting"; commandId: CommandId }
  | { kind: "draft"; draftId: string };

export function upsertSystemShortcut(
  settings: readonly SystemShortcutSetting[],
  nextSetting: SystemShortcutSetting,
): SystemShortcutSetting[] {
  const index = settings.findIndex(
    (setting) => setting.commandId === nextSetting.commandId,
  );
  if (index === -1) return [...settings, nextSetting];
  return settings.map((setting, settingIndex) =>
    settingIndex === index ? nextSetting : setting,
  );
}

export function systemShortcutSettingWithTrigger(
  settings: readonly SystemShortcutSetting[],
  commandId: CommandId,
  preferredTrigger: string | null,
): SystemShortcutSetting {
  const current = settings.find((setting) => setting.commandId === commandId);
  return {
    commandId,
    preferredTrigger,
    enabled: current?.enabled ?? true,
  };
}

export function systemShortcutsWithReassignedCommand(
  settings: readonly SystemShortcutSetting[],
  currentCommandId: CommandId,
  nextCommandId: CommandId,
): SystemShortcutSetting[] {
  const current = settings.find(
    (setting) => setting.commandId === currentCommandId,
  );
  const nextSetting = {
    commandId: nextCommandId,
    preferredTrigger: current?.preferredTrigger ?? null,
    enabled: current?.enabled ?? true,
  };
  return settings.map((setting) =>
    setting.commandId === currentCommandId ? nextSetting : setting,
  );
}

export function systemShortcutsWithoutCommand(
  settings: readonly SystemShortcutSetting[],
  commandId: CommandId,
): SystemShortcutSetting[] {
  return settings.filter((setting) => setting.commandId !== commandId);
}

export function systemShortcutsWithEnabled(
  settings: readonly SystemShortcutSetting[],
  commandId: CommandId,
  enabled: boolean,
): SystemShortcutSetting[] {
  return settings.map((setting) =>
    setting.commandId === commandId ? { ...setting, enabled } : setting,
  );
}

export function systemShortcutTriggerIsMouse(
  trigger: string | null | undefined,
): boolean {
  return nativeTriggerParts(trigger ?? "")
    .at(-1)
    ?.startsWith("Mouse") === true;
}

export function keyboardShortcutsWithoutActiveSystemShortcuts(
  shortcuts: CustomShortcutMap,
  settings: readonly SystemShortcutSetting[],
): CustomShortcutMap {
  return settings
    .filter(systemShortcutIsActive)
    .reduce(
      (next, setting) =>
        keyboardShortcutsWithoutCommand(next, setting.commandId),
      shortcuts,
    );
}

export function normalizeSystemShortcutTrigger(
  trigger: string | null,
): string | null {
  const parts = trigger ? nativeTriggerParts(trigger) : [];
  const key = parts.at(-1);
  const normalizedParts =
    key !== undefined
      ? [
          ...parts.slice(0, -1).map((part) => {
            switch (part.toLowerCase()) {
              case "mod":
              case "commandorcontrol":
              case "control":
              case "ctrl":
              case "primary":
                return "ctrl";
              case "shift":
                return "shift";
              case "alt":
              case "option":
                return "alt";
              case "logo":
              case "meta":
              case "super":
              case "command":
                return "logo";
              default:
                return part.toLowerCase();
            }
          }),
          xdgShortcutKeyName(key).toLowerCase(),
        ]
      : [];
  const normalized =
    normalizedParts.length > 0
      ? normalizedParts.join("+")
      : trigger?.trim().toLowerCase();
  return normalized ? normalized : null;
}

export function systemShortcutTriggerIsDuplicate(
  preferredTrigger: string,
  target: SystemShortcutConflictTarget,
  settings: readonly SystemShortcutSetting[],
  drafts: readonly DraftSystemShortcutRow[],
): boolean {
  const normalizedTrigger = normalizeSystemShortcutTrigger(preferredTrigger);
  if (!normalizedTrigger) return false;

  const settingDuplicates = settings.some(
    (setting) =>
      !(target.kind === "setting" && target.commandId === setting.commandId) &&
      normalizeSystemShortcutTrigger(setting.preferredTrigger) ===
        normalizedTrigger,
  );
  if (settingDuplicates) return true;

  return drafts.some(
    (draft) =>
      !(target.kind === "draft" && target.draftId === draft.id) &&
      normalizeSystemShortcutTrigger(draft.preferredTrigger) ===
        normalizedTrigger,
  );
}
