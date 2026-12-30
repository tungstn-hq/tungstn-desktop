import type { RoomSummary } from "@/core/types";
import { roomUnreadKey, type UnreadState } from "@/stores/notification-store";

export function colorForSpaceEntityId(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = ((hash * 31) + id.charCodeAt(index)) >>> 0;
  }
  const palette = [
    "#6366f1",
    "#8b5cf6",
    "#ec4899",
    "#f97316",
    "#22c55e",
    "#14b8a6",
    "#3b82f6",
  ];
  return palette[hash % palette.length] ?? palette[0]!;
}

export function computeSpaceUnreadCount(
  rooms: readonly RoomSummary[],
  clientId: string,
  spaceRoomIds: ReadonlySet<string>,
  roomUnread: Readonly<Record<string, UnreadState>>,
): number {
  return rooms.reduce((total, room) => {
    if (room.client_id !== clientId || !spaceRoomIds.has(room.room_id)) {
      return total;
    }
    if (room.push_rule === "DontNotify") {
      return total;
    }
    const unreadState = roomUnread[roomUnreadKey(room.client_id, room.room_id)];
    const unread = unreadState?.unread ?? room.unread_count;
    const highlights = unreadState?.highlights ?? room.highlight_count;
    if (room.push_rule === "MentionsOnly") {
      return total + (room.is_marked_unread === true ? Math.max(highlights, 1) : highlights);
    }
    return total + Math.max(unread, highlights);
  }, 0);
}
