import { useEffect, useRef } from "react";
import {
  recordGlobalMouseShortcut,
  recordNativeShortcut,
} from "@/core/bridge/desktop-integration";
import type { CommandId } from "@/core/commands/ids";
import { installFocusedBrowserShortcutRecorder } from "@/core/shortcuts/shortcut-recorder";
import {
  portalTriggerFromFocusedShortcut,
} from "@/features/settings/model/shortcut-trigger-conversion";
import {
  systemShortcutTriggerIsDuplicate,
  systemShortcutTriggerIsMouse,
  type DraftSystemShortcutRow,
  type SystemShortcutSetting,
} from "@/features/settings/model/system-shortcut-settings";
import {
  describeLinuxDesktopEnvironment,
  isLinuxPlatform,
  linuxUsesNativeMouseShortcutBackend,
} from "@/features/settings/model/system-shortcut-platform";
import { useTranslation } from "react-i18next";
import type {
  RecordingSystemShortcutTarget,
  SystemShortcutRecordingError,
} from "./system-shortcut-recording";
import { systemRecordingTargetKey } from "./system-shortcut-recording";

const SYSTEM_SHORTCUT_RECORDING_TIMEOUT_MS = 5_000;

interface SystemShortcutRecordingActions {
  clearKeyboardRecording: () => void;
  setRecordingCommand: (target: RecordingSystemShortcutTarget) => void;
  setRecordingError: (error: SystemShortcutRecordingError | null) => void;
  updateSystemShortcut: (
    commandId: CommandId,
    preferredTrigger: string | null,
  ) => void | Promise<void>;
  updateDraftShortcut: (
    draftId: string,
    updates: Partial<Omit<DraftSystemShortcutRow, "id">>,
  ) => void;
}

interface UseSystemShortcutRecordingOptions {
  recordingCommand: RecordingSystemShortcutTarget;
  systemShortcutSettings: SystemShortcutSetting[];
  draftRows: DraftSystemShortcutRow[];
  desktopEnvironment: string | null;
  actions: SystemShortcutRecordingActions;
}

export function useSystemShortcutRecording({
  recordingCommand,
  systemShortcutSettings,
  draftRows,
  desktopEnvironment,
  actions,
}: UseSystemShortcutRecordingOptions): void {
  const { t } = useTranslation();
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  useEffect(() => {
    if (!recordingCommand) return;

    actionsRef.current.clearKeyboardRecording();
    actionsRef.current.setRecordingError(null);
    document.body.dataset.shortcutRecording = "true";
    let cancelled = false;
    let removeRecorder: (() => void) | null = null;
    let focusedRecorderTimeout: number | null = null;
    const targetKey = systemRecordingTargetKey(recordingCommand);
    const targetPreferredTrigger = systemRecordingTargetPreferredTrigger(
      recordingCommand,
      systemShortcutSettings,
      draftRows,
    );
    const linuxDesktopKind =
      describeLinuxDesktopEnvironment(desktopEnvironment)?.kind;
    const shouldUseLinuxMouseRecorder =
      isLinuxPlatform() &&
      linuxUsesNativeMouseShortcutBackend(linuxDesktopKind) &&
      systemShortcutTriggerIsMouse(targetPreferredTrigger);

    const clearFocusedRecorderTimeout = () => {
      if (focusedRecorderTimeout === null) return;
      window.clearTimeout(focusedRecorderTimeout);
      focusedRecorderTimeout = null;
    };

    const failRecording = (
      reason: SystemShortcutRecordingError["reason"],
      message: string,
    ) => {
      if (cancelled) return;
      clearFocusedRecorderTimeout();
      actionsRef.current.setRecordingError({
        targetKey,
        reason,
        message,
      });
      actionsRef.current.setRecordingCommand(null);
    };

    const commitPreferredTrigger = (preferredTrigger: string) => {
      if (cancelled) return;
      clearFocusedRecorderTimeout();
      if (
        systemShortcutTriggerIsDuplicate(
          preferredTrigger,
          recordingCommand,
          systemShortcutSettings,
          draftRows,
        )
      ) {
        actionsRef.current.setRecordingError({
          targetKey,
          reason: "duplicate",
          message: t("settings.shortcuts.system.duplicateKeybind", {
            defaultValue: "That keybind is already assigned.",
          }),
        });
        actionsRef.current.setRecordingCommand(null);
        return;
      }

      if (recordingCommand.kind === "setting") {
        void actionsRef.current.updateSystemShortcut(
          recordingCommand.commandId,
          preferredTrigger,
        );
      } else {
        actionsRef.current.updateDraftShortcut(recordingCommand.draftId, {
          preferredTrigger,
        });
      }
      actionsRef.current.setRecordingCommand(null);
    };

    const installFocusedSystemRecorder = () => {
      if (cancelled || removeRecorder) return;
      removeRecorder = installFocusedBrowserShortcutRecorder((shortcut) => {
        const preferredTrigger = portalTriggerFromFocusedShortcut(shortcut);
        if (!preferredTrigger) {
          failRecording(
            "error",
            t("settings.shortcuts.system.recordingFailed", {
              defaultValue: "Shortcut recording failed.",
            }),
          );
          return;
        }
        commitPreferredTrigger(preferredTrigger);
      });
      focusedRecorderTimeout = window.setTimeout(() => {
        failRecording(
          "timeout",
          t("settings.shortcuts.system.recordingTimedOut", {
            defaultValue: "Recording timed out.",
          }),
        );
      }, SYSTEM_SHORTCUT_RECORDING_TIMEOUT_MS);
    };

    if (shouldUseLinuxMouseRecorder) {
      void Promise.resolve()
        .then(recordGlobalMouseShortcut)
        .then((preferredTrigger) => {
          if (cancelled) return;
          if (preferredTrigger) {
            commitPreferredTrigger(preferredTrigger);
            return;
          }
          failRecording(
            "timeout",
            t("settings.shortcuts.system.recordingTimedOut", {
              defaultValue: "Recording timed out.",
            }),
          );
        })
        .catch((error) => {
          if (cancelled) return;
          failRecording(
            "error",
            error instanceof Error
              ? error.message
              : t("settings.shortcuts.system.recordingFailed", {
                  defaultValue: "Shortcut recording failed.",
                }),
          );
        });
    } else if (isLinuxPlatform()) {
      installFocusedSystemRecorder();
    } else {
      void Promise.resolve()
        .then(recordNativeShortcut)
        .then((preferredTrigger) => {
          if (cancelled) return;
          if (preferredTrigger) {
            commitPreferredTrigger(preferredTrigger);
            return;
          }
          failRecording(
            "timeout",
            t("settings.shortcuts.system.recordingTimedOut", {
              defaultValue: "Recording timed out.",
            }),
          );
        })
        .catch((error) => {
          if (cancelled) return;
          failRecording(
            "error",
            error instanceof Error
              ? error.message
              : t("settings.shortcuts.system.recordingFailed", {
                  defaultValue: "Shortcut recording failed.",
                }),
          );
        });
    }

    return () => {
      cancelled = true;
      delete document.body.dataset.shortcutRecording;
      clearFocusedRecorderTimeout();
      removeRecorder?.();
    };
  }, [
    desktopEnvironment,
    draftRows,
    recordingCommand,
    systemShortcutSettings,
    t,
  ]);
}

function systemRecordingTargetPreferredTrigger(
  target: Exclude<RecordingSystemShortcutTarget, null>,
  settings: readonly SystemShortcutSetting[],
  draftRows: readonly DraftSystemShortcutRow[],
): string | null {
  if (target.kind === "setting") {
    return (
      settings.find((setting) => setting.commandId === target.commandId)
        ?.preferredTrigger ?? null
    );
  }
  return (
    draftRows.find((row) => row.id === target.draftId)?.preferredTrigger ??
    null
  );
}
