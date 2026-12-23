/**
 * Short-lived marker for rooms we just tore a voice session down in. Prevents
 * refreshDirectRoomCall from re-ringing while the MatrixRTC membership removal
 * races against the next sync: if a RoomUpdated fires in the window before the
 * server has dropped our own (or the remote peer's) membership, the Rust-side
 * participant list can still look non-empty and the stale state would surface
 * as a fresh incoming call.
 *
 * Lives in its own module so voice-store and rtc-call-store can both import it
 * without creating a circular dependency (rtc-call-store already imports
 * voice-store, so voice-store importing this module keeps the graph a DAG).
 */

import * as roomBridge from "@/core/bridge/rooms";
import type { RoomSummary } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";

const GRACE_MS = 10_000;
const recentlyLeft = new Map<string, number>();

export function markRoomRecentlyLeft(roomId: string): void {
  recentlyLeft.set(roomId, Date.now() + GRACE_MS);
}

export function wasRoomRecentlyLeft(roomId: string): boolean {
  const expiresAt = recentlyLeft.get(roomId);
  if (expiresAt === undefined) return false;
  if (Date.now() < expiresAt) return true;
  recentlyLeft.delete(roomId);
  return false;
}

function findRoomSummary(clientId: string, roomId: string): RoomSummary | null {
  return (
    useRoomStore
      .getState()
      .rooms.find(
        (room) => room.client_id === clientId && room.room_id === roomId,
      ) ?? null
  );
}

/**
 * 1:1 voice calls auto-end when the remote peer leaves: there's no second
 * participant to wait for, so any UI that stays "in-call" is just a stuck
 * teardown. Multi-party voice rooms keep the local session alive even when
 * the room empties out because the user may want to wait for others to rejoin.
 */
export async function isDirectTwoMemberRoom(
  clientId: string,
  roomId: string,
): Promise<boolean> {
  const room =
    findRoomSummary(clientId, roomId) ??
    (await roomBridge.getRoom(clientId, roomId).catch(() => null));
  if (!room) return false;

  return room.is_direct && room.member_count === 2;
}

export function __resetCallLifecycleForTests(): void {
  recentlyLeft.clear();
}
