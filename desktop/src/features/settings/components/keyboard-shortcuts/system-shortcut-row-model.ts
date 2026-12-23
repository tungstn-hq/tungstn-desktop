import type { CommandId } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import type { GlobalShortcutBindingStatus } from "@/core/types";
import type {
  DraftSystemShortcutRow,
  SystemShortcutSetting,
} from "@/features/settings/model/system-shortcut-settings";
import type { LinuxDesktopEnvironmentKind } from "@/features/settings/model/system-shortcut-platform";
import type {
  RecordingSystemShortcutTarget,
  SystemShortcutRecordingError,
} from "./system-shortcut-recording";

export interface SystemShortcutEntry {
  setting: SystemShortcutSetting;
  command: AppCommand;
  status: GlobalShortcutBindingStatus | undefined;
}

export interface SystemShortcutRowsModel {
  entries: SystemShortcutEntry[];
  draftRows: DraftSystemShortcutRow[];
  systemActionCommands: AppCommand[];
  configuredCommandIds: ReadonlySet<CommandId>;
}

export interface SystemShortcutRowsState {
  flashedRowKeys: ReadonlySet<string>;
  recordingCommand: RecordingSystemShortcutTarget;
  recordingError: SystemShortcutRecordingError | null;
  disabled: boolean;
  canAddDraft: boolean;
}

export interface SystemShortcutRowsCapabilities {
  usesWaylandPortalUi: boolean;
  linuxDesktopKind: LinuxDesktopEnvironmentKind | null | undefined;
  usesDesktopShortcutDialog: boolean;
  usesSystemShortcutApprovalRequest: boolean;
  systemShortcutPendingApply: boolean;
}

export interface SystemShortcutRowsActions {
  updateShortcutAction: (
    currentCommandId: CommandId,
    nextCommandId: CommandId,
  ) => void | Promise<void>;
  startRecording: (
    target: Exclude<RecordingSystemShortcutTarget, null>,
  ) => void;
  removeShortcut: (commandId: CommandId) => void | Promise<void>;
  setShortcutEnabled: (
    commandId: CommandId,
    enabled: boolean,
  ) => void | Promise<void>;
  updateDraft: (
    draftId: string,
    updates: Partial<Omit<DraftSystemShortcutRow, "id">>,
  ) => void;
  commitDraft: (
    draft: DraftSystemShortcutRow,
    commandId: CommandId,
  ) => void | Promise<void>;
  removeDraft: (draftId: string) => void;
  addDraft: () => void;
}
