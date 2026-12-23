import { useCallback } from "react";
import type { SyntheticEvent } from "react";
import { useRoomStore } from "@/stores/room-store";
import type { CommandId } from "./ids";
import { dispatchCommand } from "./dispatch";
import type { CommandSource } from "./types";

type CommandEvent = SyntheticEvent<HTMLElement> | Event;

function getCommandTarget(event?: CommandEvent | null): EventTarget | null {
  if (!event) return null;
  if ("currentTarget" in event && event.currentTarget) return event.currentTarget;
  return event.target;
}

export function useCommandDispatcher(source: CommandSource = "ui") {
  const activeRoomId = useRoomStore((state) => state.activeRoomId);

  return useCallback(
    (id: CommandId, event?: CommandEvent | null) => dispatchCommand(id, {
      source,
      activeRoomId,
      target: getCommandTarget(event),
    }),
    [activeRoomId, source],
  );
}

export function useCommandHandler(id: CommandId, source: CommandSource = "ui") {
  const dispatch = useCommandDispatcher(source);

  return useCallback(
    (event?: CommandEvent | null) => {
      void dispatch(id, event);
    },
    [dispatch, id],
  );
}
