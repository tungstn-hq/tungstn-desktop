import type { SystemShortcutConflictTarget } from "@/features/settings/model/system-shortcut-settings";

export type RecordingSystemShortcutTarget = SystemShortcutConflictTarget | null;

export interface SystemShortcutRecordingError {
  targetKey: string;
  message: string;
  reason: "duplicate" | "timeout" | "error";
}

export function systemRecordingTargetKey(
  target: Exclude<RecordingSystemShortcutTarget, null>,
): string {
  return target.kind === "setting"
    ? `setting:${target.commandId}`
    : `draft:${target.draftId}`;
}
