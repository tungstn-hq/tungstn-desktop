import { useEffect, useEffectEvent } from "react";
import { commandIds } from "@/core/commands/ids";
import { canDispatchCommand, dispatchCommand } from "@/core/commands/dispatch";
import { getCommand } from "@/core/commands/registry";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useRoomStore } from "@/stores/room-store";
import { useVoiceStore } from "@/features/voice";
import { useShortcutBindings } from "./use-shortcut-bindings";
import { normalizeKeyEvent, normalizeMouseEvent } from "./normalize-key-event";
import { matchFocusedShortcut, getActiveShortcutScopes, hasOpenShortcutModal, isEditableShortcutTarget } from "./shortcut-manager";
import type { ShortcutBinding } from "./types";

export function ShortcutListener() {
  const { bindings } = useShortcutBindings();
  const currentBindings = useEffectEvent(() => bindings);
  const pushToTalk = usePreference<boolean>(preferenceKeys.voipPushToTalkEnabled, false);
  useEffect(() => {
    if (!pushToTalk.isLoading) void useVoiceStore.getState().setPushToTalkConfigured(pushToTalk.value);
  }, [pushToTalk.isLoading, pushToTalk.value]);

  useEffect(() => {
    const activeHoldBindings = new Map<string, ShortcutBinding>();

    const dispatchPressedShortcut = (
      keys: string,
      event: KeyboardEvent | MouseEvent,
    ) => {
      const activeRoomId = useRoomStore.getState().activeRoomId;
      const match = matchFocusedShortcut(currentBindings(), keys, getActiveShortcutScopes({
        activeRoomId,
        hasActiveVoiceSession: useVoiceStore.getState().joinState.status === "success",
        hasOpenModal: hasOpenShortcutModal(),
        target: event.target,
      }), isEditableShortcutTarget(event.target));
      if (!match) return;
      const { binding, command } = match;
      if (document.querySelector("[data-shortcut-overview][data-state='open']") && binding.command !== commandIds.dialogClose) return;

      if (
        "repeat" in event &&
        event.repeat &&
        (command.shortcutBehavior === "hold" || command.id === commandIds.showKeyboardShortcuts || command.id === commandIds.dialogClose)
      )
        return;

      const ctx = {
        source: "keyboard" as const,
        activeRoomId,
        target: event.target,
        phase: "pressed" as const,
      };

      if (!canDispatchCommand(binding.command, ctx)) return;

      event.preventDefault();
      event.stopPropagation();
      if (command.shortcutBehavior === "hold") {
        activeHoldBindings.set(binding.command, binding);
      }
      void dispatchCommand(binding.command, ctx);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (document.body.dataset.shortcutRecording === "true") return;

      const keys = normalizeKeyEvent(event);
      if (!keys) return;
      dispatchPressedShortcut(keys, event);
    };

    const onMouseDown = (event: MouseEvent) => {
      if (document.body.dataset.shortcutRecording === "true") return;
      const keys = normalizeMouseEvent(event);
      if (!keys) return;
      dispatchPressedShortcut(keys, event);
    };

    const releaseHoldCommand = (
      commandId: string,
      binding: ShortcutBinding,
      target: EventTarget | null,
    ) => {
      const command = getCommand(binding.command);
      if (!command || command.shortcutBehavior !== "hold") return;
      activeHoldBindings.delete(commandId);
      void dispatchCommand(binding.command, {
        source: "keyboard",
        activeRoomId: useRoomStore.getState().activeRoomId,
        target,
        phase: "released",
      });
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (activeHoldBindings.size === 0) return;
      const keys = normalizeKeyEvent(event);
      if (!keys) return;
      for (const [commandId, binding] of activeHoldBindings) {
        if (binding.keys !== keys) continue;
        event.preventDefault();
        event.stopPropagation();
        releaseHoldCommand(commandId, binding, event.target);
      }
    };

    const onMouseUp = (event: MouseEvent) => {
      if (activeHoldBindings.size === 0) return;
      const keys = normalizeMouseEvent(event);
      if (!keys) return;
      for (const [commandId, binding] of activeHoldBindings) {
        if (binding.keys !== keys) continue;
        event.preventDefault();
        event.stopPropagation();
        releaseHoldCommand(commandId, binding, event.target);
      }
    };

    const onBlur = () => {
      for (const [commandId, binding] of activeHoldBindings) {
        releaseHoldCommand(commandId, binding, null);
      }
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("keyup", onKeyUp, { capture: true });
    window.addEventListener("mousedown", onMouseDown, { capture: true });
    window.addEventListener("mouseup", onMouseUp, { capture: true });
    window.addEventListener("blur", onBlur);
    return () => {
      onBlur();
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("keyup", onKeyUp, { capture: true });
      window.removeEventListener("mousedown", onMouseDown, { capture: true });
      window.removeEventListener("mouseup", onMouseUp, { capture: true });
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  return null;
}
