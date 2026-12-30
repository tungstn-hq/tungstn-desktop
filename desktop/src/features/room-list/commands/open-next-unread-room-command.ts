import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import type { RoomSummary } from "@/core/types";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";

function hasUnread(room: RoomSummary): boolean {
  if (room.push_rule === "DontNotify") return false;
  const state = useNotificationStore.getState();
  const unread = state.roomUnread[roomUnreadKey(room.client_id, room.room_id)];
  const highlights = unread?.highlights ?? room.highlight_count;
  const unreadCount = unread?.unread ?? room.unread_count;
  if (room.push_rule === "MentionsOnly") {
    return highlights > 0 || room.is_marked_unread === true;
  }
  return (
    highlights > 0
    || unreadCount > 0
    || room.is_marked_unread === true
  );
}

function findNextUnreadRoomId(): string | null {
  const { rooms, activeRoomId } = useRoomStore.getState();
  if (rooms.length === 0) return null;

  const activeIndex = Math.max(0, rooms.findIndex((room) => room.room_id === activeRoomId));
  for (let offset = 1; offset <= rooms.length; offset += 1) {
    const room = rooms[(activeIndex + offset) % rooms.length];
    if (!room) continue;
    if (room.room_id === activeRoomId) continue;
    if (hasUnread(room)) return room.room_id;
  }

  return null;
}

export const openNextUnreadRoomCommand: AppCommand = {
  id: commandIds.roomOpenNextUnread,
  title: "Open next unread room",
  domain: "room",
  keywords: ["unread", "next message", "notification", "navigate"],
  canRun: () => findNextUnreadRoomId() !== null,
  run: () => {
    const roomId = findNextUnreadRoomId();
    if (!roomId) return;
    useRoomStore.getState().setActiveRoom(roomId);
  },
};
