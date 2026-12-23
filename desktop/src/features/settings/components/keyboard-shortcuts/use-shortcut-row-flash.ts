import { useEffect, useMemo, useRef, useState } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import { normalizeKeyEvent, normalizeMouseEvent } from "@/core/shortcuts/normalize-key-event";
import { isEditableShortcutTarget } from "@/core/shortcuts/shortcut-manager";
import type { ShortcutBinding } from "@/core/shortcuts/types";
import type { GlobalShortcutBindingStatus } from "@/core/types";
import type { DraftKeyboardShortcutRow } from "@/features/settings/model/keyboard-shortcut-settings";
import {
  shortcutFlashRowsForCommand,
  shortcutFlashRowsForShortcut,
  type ShortcutFlashBinding,
} from "@/features/settings/model/shortcut-trigger-conversion";
import type {
  DraftSystemShortcutRow,
  SystemShortcutSetting,
} from "@/features/settings/model/system-shortcut-settings";
import type { RecordingKeyboardShortcutTarget } from "./keyboard-shortcut-recording";
import {
  draftKeyboardShortcutRowKey,
  draftSystemShortcutRowKey,
  keyboardShortcutRowKey,
  systemShortcutRowKey,
} from "./shortcut-row-layout";
import type { RecordingSystemShortcutTarget } from "./system-shortcut-recording";

interface UseShortcutRowFlashOptions {
  effectiveKeyboardShortcuts: ShortcutBinding[];
  draftKeyboardShortcuts: DraftKeyboardShortcutRow[];
  systemShortcutSettings: SystemShortcutSetting[];
  draftSystemShortcuts: DraftSystemShortcutRow[];
  globalShortcuts: GlobalShortcutBindingStatus[];
  recordingKeyboardShortcut: RecordingKeyboardShortcutTarget;
  recordingSystemCommand: RecordingSystemShortcutTarget;
}

export function useShortcutRowFlash({
  effectiveKeyboardShortcuts,
  draftKeyboardShortcuts,
  systemShortcutSettings,
  draftSystemShortcuts,
  globalShortcuts,
  recordingKeyboardShortcut,
  recordingSystemCommand,
}: UseShortcutRowFlashOptions): ReadonlySet<string> {
  const [flashedShortcutRows, setFlashedShortcutRows] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const shortcutFlashTimeoutsRef = useRef<Map<string, number>>(new Map());
  const shortcutFlashBindings = useMemo<ShortcutFlashBinding[]>(() => {
    const bindings: ShortcutFlashBinding[] = [];

    for (const binding of effectiveKeyboardShortcuts) {
      bindings.push({
        rowKey: keyboardShortcutRowKey(binding.command),
        commandId: binding.command,
        keyboardShortcut: binding.keys,
      });
    }

    for (const draft of draftKeyboardShortcuts) {
      if (!draft.keys) continue;
      bindings.push({
        rowKey: draftKeyboardShortcutRowKey(draft.id),
        commandId: draft.commandId ?? undefined,
        keyboardShortcut: draft.keys,
      });
    }

    const statusByCommandId = new Map(
      globalShortcuts.map((shortcut) => [
        shortcut.commandId,
        shortcut.triggerDescription,
      ]),
    );
    for (const setting of systemShortcutSettings) {
      if (!setting.enabled) continue;
      for (const trigger of [
        setting.preferredTrigger,
        statusByCommandId.get(setting.commandId) ?? null,
      ]) {
        if (!trigger) continue;
        bindings.push({
          rowKey: systemShortcutRowKey(setting.commandId),
          commandId: setting.commandId,
          systemTrigger: trigger,
        });
      }
    }

    for (const draft of draftSystemShortcuts) {
      if (!draft.enabled || !draft.preferredTrigger) continue;
      bindings.push({
        rowKey: draftSystemShortcutRowKey(draft.id),
        commandId: draft.commandId ?? undefined,
        systemTrigger: draft.preferredTrigger,
      });
    }

    return bindings;
  }, [
    draftKeyboardShortcuts,
    draftSystemShortcuts,
    effectiveKeyboardShortcuts,
    globalShortcuts,
    systemShortcutSettings,
  ]);

  useEffect(() => {
    return () => {
      for (const timeout of shortcutFlashTimeoutsRef.current.values()) {
        window.clearTimeout(timeout);
      }
      shortcutFlashTimeoutsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (recordingKeyboardShortcut || recordingSystemCommand) return;

    const flashRows = (rowKeys: readonly string[]) => {
      if (rowKeys.length === 0) return;
      setFlashedShortcutRows((current) => {
        const next = new Set(current);
        for (const rowKey of rowKeys) next.add(rowKey);
        return next;
      });
      for (const rowKey of rowKeys) {
        const existingTimeout = shortcutFlashTimeoutsRef.current.get(rowKey);
        if (existingTimeout !== undefined) {
          window.clearTimeout(existingTimeout);
        }
        const timeout = window.setTimeout(() => {
          shortcutFlashTimeoutsRef.current.delete(rowKey);
          setFlashedShortcutRows((current) => {
            if (!current.has(rowKey)) return current;
            const next = new Set(current);
            next.delete(rowKey);
            return next;
          });
        }, 650);
        shortcutFlashTimeoutsRef.current.set(rowKey, timeout);
      }
    };

    const flashShortcut = (shortcut: string | null) => {
      if (!shortcut) return;
      flashRows(
        shortcutFlashRowsForShortcut(
          shortcut,
          shortcutFlashBindings,
          navigator.platform,
        ),
      );
    };

    const shouldIgnoreEvent = (event: KeyboardEvent | MouseEvent) =>
      document.body.dataset.shortcutRecording === "true" ||
      isEditableShortcutTarget(event.target);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || shouldIgnoreEvent(event)) return;
      flashShortcut(normalizeKeyEvent(event));
    };
    const onMouseDown = (event: MouseEvent) => {
      if (shouldIgnoreEvent(event)) return;
      flashShortcut(normalizeMouseEvent(event));
    };
    const unlistenCoreCommand = onCoreEvent((event) => {
      if (
        event.domain !== "CommandRequested" ||
        event.payload.action === "released"
      ) {
        return;
      }
      flashRows(
        shortcutFlashRowsForCommand(
          event.payload.command_id,
          shortcutFlashBindings,
        ),
      );
    });

    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("mousedown", onMouseDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("mousedown", onMouseDown, { capture: true });
      unlistenCoreCommand();
    };
  }, [
    recordingKeyboardShortcut,
    recordingSystemCommand,
    shortcutFlashBindings,
  ]);

  return flashedShortcutRows;
}
