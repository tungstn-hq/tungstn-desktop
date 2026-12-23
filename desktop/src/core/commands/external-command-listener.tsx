import { useEffect } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import { onAppCommand } from "@/core/platform/app-commands";
import { dispatchCommand } from "./dispatch";
import { getCommand } from "./registry";
import type { CommandId } from "./ids";
import type { CommandPhase } from "./types";
import { useRoomStore } from "@/stores/room-store";
import type { AppEvent } from "@/core/types";

function isKnownCommandId(commandId: string): commandId is CommandId {
  return getCommand(commandId as CommandId) !== undefined;
}

function normalizeExternalCommand(
  command: string | { id: string; phase?: CommandPhase },
): { id: CommandId; phase: CommandPhase } | null {
  const id = typeof command === "string" ? command : command.id;
  if (!isKnownCommandId(id)) return null;
  const phase = typeof command === "string" ? "pressed" : (command.phase ?? "pressed");
  return { id, phase };
}

function normalizeCoreCommandEvent(
  event: AppEvent,
): { id: CommandId; phase: CommandPhase } | null {
  if (event.domain !== "CommandRequested") return null;
  return normalizeExternalCommand({
    id: event.payload.command_id,
    phase: event.payload.action ?? undefined,
  });
}

function runExternalCommand(normalized: {
  id: CommandId;
  phase: CommandPhase;
}) {
  const appCommand = getCommand(normalized.id);
  if (
    normalized.phase === "released" &&
    appCommand?.shortcutBehavior !== "hold"
  )
    return;
  const ctx = {
    source: "external",
    activeRoomId: useRoomStore.getState().activeRoomId,
    target: null,
    phase: normalized.phase,
  } as const;
  void dispatchCommand(normalized.id, ctx).then((didRun) => {
    if (didRun) return;
    console.warn(
      "[app-command] External command was received but did not run",
      normalized,
    );
  });
}

export function ExternalCommandListener() {
  useEffect(() => {
    const unlistenAppCommand =
      onAppCommand((command) => {
        const normalized = normalizeExternalCommand(command);
        if (!normalized) {
          console.warn("[app-command] Ignoring unknown external command", command);
          return;
        }
        runExternalCommand(normalized);
      });
    const unlistenCoreEvent = onCoreEvent((event) => {
      const normalized = normalizeCoreCommandEvent(event);
      if (!normalized) return;
      runExternalCommand(normalized);
    });
    return () => {
      unlistenAppCommand();
      unlistenCoreEvent();
    };
  }, []);

  return null;
}
