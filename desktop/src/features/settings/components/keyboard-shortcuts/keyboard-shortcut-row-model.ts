import type { CommandId } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import type { CustomShortcutMap } from "@/core/shortcuts/keymap";
import type { ShortcutBinding } from "@/core/shortcuts/types";
import type { DraftKeyboardShortcutRow } from "@/features/settings/model/keyboard-shortcut-settings";
import type { RecordingKeyboardShortcutTarget } from "./keyboard-shortcut-recording";

export interface KeyboardShortcutEntry {
  binding: ShortcutBinding;
  command: AppCommand;
  defaultBinding: ShortcutBinding | undefined;
}

export interface KeyboardShortcutRowsModel {
  entries: KeyboardShortcutEntry[];
  draftRows: DraftKeyboardShortcutRow[];
  customShortcuts: CustomShortcutMap;
  keyboardActionCommands: AppCommand[];
  configuredCommandIds: ReadonlySet<CommandId>;
  draftCommandIds: ReadonlySet<CommandId>;
}

export interface KeyboardShortcutRowsState {
  flashedRowKeys: ReadonlySet<string>;
  recordingShortcut: RecordingKeyboardShortcutTarget;
  disabled: boolean;
  canAddDraft: boolean;
}

export interface KeyboardShortcutRowsActions {
  updateShortcutAction: (
    currentCommandId: CommandId,
    nextCommandId: CommandId,
    keys: string,
  ) => void | Promise<void>;
  startRecording: (
    target: Exclude<RecordingKeyboardShortcutTarget, null>,
  ) => void;
  removeShortcut: (commandId: CommandId) => void | Promise<void>;
  resetShortcut: (commandId: CommandId) => void | Promise<void>;
  updateDraft: (
    draftId: string,
    updates: Partial<Omit<DraftKeyboardShortcutRow, "id">>,
  ) => void;
  commitDraft: (
    draft: DraftKeyboardShortcutRow,
    commandId: CommandId,
  ) => void | Promise<void>;
  removeDraft: (draftId: string) => void;
  addDraft: () => void;
}
