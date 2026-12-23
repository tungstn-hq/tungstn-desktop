import { useEffect, useRef } from "react";
import type { CommandId } from "@/core/commands/ids";
import { installFocusedBrowserShortcutRecorder } from "@/core/shortcuts/shortcut-recorder";
import type { DraftKeyboardShortcutRow } from "@/features/settings/model/keyboard-shortcut-settings";
import type { RecordingKeyboardShortcutTarget } from "./keyboard-shortcut-recording";

const FOCUSED_SHORTCUT_RECORDING_TIMEOUT_MS = 5_000;

interface KeyboardShortcutRecordingActions {
  clearSystemRecording: () => void;
  setRecordingShortcut: (target: RecordingKeyboardShortcutTarget) => void;
  updateShortcut: (commandId: CommandId, keys: string) => void | Promise<void>;
  commitDraftShortcut: (
    draft: DraftKeyboardShortcutRow,
    commandId: CommandId,
    keys?: string | null,
  ) => void | Promise<void>;
  updateDraftShortcut: (
    draftId: string,
    updates: Partial<Omit<DraftKeyboardShortcutRow, "id">>,
  ) => void;
}

interface UseKeyboardShortcutRecordingOptions {
  recordingShortcut: RecordingKeyboardShortcutTarget;
  draftRows: DraftKeyboardShortcutRow[];
  actions: KeyboardShortcutRecordingActions;
}

export function useKeyboardShortcutRecording({
  recordingShortcut,
  draftRows,
  actions,
}: UseKeyboardShortcutRecordingOptions): void {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  useEffect(() => {
    if (!recordingShortcut) return;

    actionsRef.current.clearSystemRecording();
    document.body.dataset.shortcutRecording = "true";
    const stopRecording = () => actionsRef.current.setRecordingShortcut(null);
    const commitShortcut = (keys: string) => {
      if (recordingShortcut.kind === "setting") {
        void actionsRef.current.updateShortcut(
          recordingShortcut.commandId,
          keys,
        );
      } else {
        const draft = draftRows.find(
          (row) => row.id === recordingShortcut.draftId,
        );
        if (draft?.commandId) {
          void actionsRef.current.commitDraftShortcut(
            draft,
            draft.commandId,
            keys,
          );
        } else {
          actionsRef.current.updateDraftShortcut(recordingShortcut.draftId, {
            keys,
          });
        }
      }
      stopRecording();
    };

    // In-app dispatch and recording must see the same physical keys, including
    // punctuation the optional system helper cannot record on every platform.
    const removeRecorder = installFocusedBrowserShortcutRecorder(commitShortcut);
    const timeout = window.setTimeout(stopRecording, FOCUSED_SHORTCUT_RECORDING_TIMEOUT_MS);
    return () => {
      delete document.body.dataset.shortcutRecording;
      window.clearTimeout(timeout);
      removeRecorder();
    };
  }, [
    draftRows,
    recordingShortcut,
  ]);
}
