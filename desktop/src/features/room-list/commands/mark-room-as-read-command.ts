import { markRoomAsRead } from "@/core/bridge/rooms";
import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { resolveAccountReadReceiptType } from "@/core/preferences/read-receipt-preference";
import type { RoomSummary } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";

function getActiveJoinedRoom(): RoomSummary | null {
  const activeClientId = useClientStore.getState().activeClientId;
  const { rooms, activeRoomId } = useRoomStore.getState();
  if (!activeClientId || !activeRoomId) return null;
  const room = rooms.find(
    (entry) => entry.client_id === activeClientId && entry.room_id === activeRoomId,
  );
  if (!room || room.membership !== "Joined") return null;
  return room;
}

export const markRoomAsReadCommand: AppCommand = {
  id: commandIds.roomMarkAsRead,
  title: "Mark current room as read",
  domain: "room",
  keywords: ["read", "unread", "clear", "mark as read", "notification"],
  canRun: () => getActiveJoinedRoom() !== null,
  run: async () => {
    const room = getActiveJoinedRoom();
    if (!room) return;
    const receiptType = await resolveAccountReadReceiptType(room.client_id);
    await markRoomAsRead(room.client_id, room.room_id, receiptType);
  },
};
