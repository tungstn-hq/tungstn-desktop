import type { CommandId } from "@/core/commands/ids";

export type RecordingKeyboardShortcutTarget =
  | { kind: "setting"; commandId: CommandId }
  | { kind: "draft"; draftId: string }
  | null;
