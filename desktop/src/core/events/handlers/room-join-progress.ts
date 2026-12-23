import type { AppEvent, RoomJoinProgress } from "@/core/types";

interface RoomJoinProgressEventDeps {
  applyProgress: (progress: RoomJoinProgress) => void;
}

export function handleRoomJoinProgressEvent(
  event: AppEvent,
  deps: RoomJoinProgressEventDeps,
): boolean {
  if (event.domain !== "RoomJoinProgress") return false;
  deps.applyProgress(event.payload.progress);
  return true;
}
