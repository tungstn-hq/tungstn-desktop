import type { AppEvent, RoomSummary } from "@/core/types";

interface RoomsEventDeps {
  fetchRooms: (clientId?: string | null) => void;
  fetchSpaces: (clientId?: string | null) => void;
  upsertRoom: (room: RoomSummary) => void;
  getRoom?: (clientId: string, roomId: string) => RoomSummary | undefined;
  removeRoom: (
    clientId: string,
    roomId: string,
    options?: { preserveActive?: boolean; forgetNavigationMemory?: boolean },
  ) => void;
  hydrateNotifications: (clientId?: string | null) => void;
  refreshMyProfile: () => void;
  applyRoomUnread: (clientId: string, roomId: string, unread: number, highlights: number) => void;
  invalidateRoomPermissions?: (clientId: string, roomId: string) => void;
  handleRoomPowerLevelTagsUpdated?: (clientId: string, roomId: string) => void;
  invalidateRoomPowerLevelTags?: (clientId: string, roomId: string) => void;
}

export function handleRoomsEvent(event: AppEvent, deps: RoomsEventDeps): boolean {
  switch (event.domain) {
    case "SyncCompleted":
      deps.fetchSpaces(event.payload.client_id);
      deps.hydrateNotifications(event.payload.client_id);
      deps.refreshMyProfile();
      return true;

    case "RoomAdded":
    case "RoomRemoved":
      deps.invalidateRoomPermissions?.(event.payload.client_id, event.payload.room_id);
      if (event.domain === "RoomRemoved") {
        deps.invalidateRoomPowerLevelTags?.(event.payload.client_id, event.payload.room_id);
      }
      deps.fetchRooms(event.payload.client_id);
      deps.hydrateNotifications(event.payload.client_id);
      return true;

    case "RoomListEntryUpdated": {
      const { room } = event.payload;
      const previous = deps.getRoom?.(room.client_id, room.room_id);
      // Power-level changes arrive as RoomUpdated. Activity and unread counts
      // can change on every message while the user is typing.
      if (!previous || previous.membership !== room.membership || previous.is_encrypted !== room.is_encrypted) {
        deps.invalidateRoomPermissions?.(room.client_id, room.room_id);
      }
      deps.upsertRoom(room);
      deps.applyRoomUnread(
        event.payload.room.client_id,
        event.payload.room.room_id,
        event.payload.room.unread_count,
        event.payload.room.highlight_count,
      );
      deps.hydrateNotifications(event.payload.room.client_id);
      return true;
    }

    case "RoomListEntryRemoved":
      deps.invalidateRoomPermissions?.(event.payload.client_id, event.payload.room_id);
      deps.invalidateRoomPowerLevelTags?.(event.payload.client_id, event.payload.room_id);
      // Dynamic room-list diffs can transiently remove and re-add the active
      // room when activity metadata changes; do not treat that as navigation.
      deps.removeRoom(event.payload.client_id, event.payload.room_id, {
        preserveActive: true,
        forgetNavigationMemory: false,
      });
      deps.hydrateNotifications(event.payload.client_id);
      return true;

    case "RoomUpdated":
      deps.invalidateRoomPermissions?.(event.payload.client_id, event.payload.room_id);
      deps.handleRoomPowerLevelTagsUpdated?.(event.payload.client_id, event.payload.room_id);
      deps.fetchRooms(event.payload.client_id);
      return true;

    case "RoomNotificationModesChanged":
      deps.fetchRooms(event.payload.client_id);
      deps.hydrateNotifications(event.payload.client_id);
      return true;

    default:
      return false;
  }
}
