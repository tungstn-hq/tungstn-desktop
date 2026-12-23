export const ROOM_SWITCH_MARK_PREFIX = "tungstn:room-switch:";

export type RoomSwitchPhase =
  | "selection-received"
  | "navigation-committed"
  | "navigation-render"
  | "room-chrome-committed"
  | "timeline-first-commit"
  | "scroll-restored"
  | "composer-ready"
  | "timeline-settled";

export interface RoomSwitchIdentity {
  generation: number;
  roomId: string | null;
}

interface RoomSwitchMarkDetail extends RoomSwitchIdentity {
  navigationRenderCount?: number;
  rowCount?: number;
}

let currentIdentity: RoomSwitchIdentity = {
  generation: 0,
  roomId: null,
};
let navigationRenderCount = 0;

function canMarkPerformance(): boolean {
  return import.meta.env.DEV
    && typeof performance !== "undefined"
    && typeof performance.mark === "function";
}

export function markRoomSwitchPhase(
  phase: RoomSwitchPhase,
  detail: RoomSwitchMarkDetail = currentIdentity,
): void {
  if (!canMarkPerformance()) return;
  performance.mark(`${ROOM_SWITCH_MARK_PREFIX}${phase}`, { detail });
}

export function beginRoomSwitch(roomId: string | null): RoomSwitchIdentity {
  currentIdentity = {
    generation: currentIdentity.generation + 1,
    roomId,
  };
  markRoomSwitchPhase("selection-received", currentIdentity);
  return currentIdentity;
}

export function currentRoomSwitchIdentity(roomId?: string | null): RoomSwitchIdentity {
  if (roomId === undefined || currentIdentity.roomId === roomId) {
    return currentIdentity;
  }
  return {
    generation: currentIdentity.generation,
    roomId,
  };
}

export function markNavigationSurfaceRender(): void {
  navigationRenderCount += 1;
  markRoomSwitchPhase("navigation-render", {
    ...currentIdentity,
    navigationRenderCount,
  });
}

export function resetRoomSwitchPerformanceForTests(): void {
  currentIdentity = { generation: 0, roomId: null };
  navigationRenderCount = 0;
}
