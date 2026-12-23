import { workspaceGeneration } from "./workspace-generation";
import { create } from "zustand";
import { getNotificationState } from "@/core/bridge/rooms";
import type {
  GlobalNotificationState,
  InboxMention,
  RoomNotificationState,
  SpaceNotificationState,
} from "@/core/types";
import { retainEqualValue } from "@/lib/retain-equal-value";

export interface UnreadState {
  unread: number;
  highlights: number;
}

interface NotificationState {
  mentions: InboxMention[];
  isLoading: boolean;
  hasInitialized: boolean;
  error: string | null;
  roomNotifications: Record<string, RoomNotificationState>;
  spaceNotifications: Record<string, SpaceNotificationState>;
  roomUnread: Record<string, UnreadState>;
  spaceUnread: Record<string, UnreadState>;
  reset: () => void;
  hydrate: (clientId?: string | null) => Promise<void>;
  syncState: (state: GlobalNotificationState) => void;
  applyRoomUnread: (clientId: string, roomId: string, unread: number, highlights: number) => void;
}

export function roomUnreadKey(clientId: string, roomId: string) {
  return `${clientId}:${roomId}`;
}

export function spaceUnreadKey(clientId: string, spaceId: string) {
  return `${clientId}:${spaceId}`;
}

function roomNotificationsToUnread(
  rooms: Record<string, RoomNotificationState>,
): Record<string, UnreadState> {
  return Object.fromEntries(
    Object.entries(rooms).map(([key, room]) => [
      key,
      { unread: room.unread_count, highlights: room.highlight_count },
    ]),
  );
}

function spaceNotificationsToUnread(
  spaces: Record<string, SpaceNotificationState>,
): Record<string, UnreadState> {
  return Object.fromEntries(
    Object.entries(spaces).map(([key, space]) => [
      key,
      { unread: space.unread_count, highlights: space.highlight_count },
    ]),
  );
}

function indexRooms(state: GlobalNotificationState): Record<string, RoomNotificationState> {
  return Object.fromEntries(
    state.rooms.map((room) => [roomUnreadKey(room.client_id, room.room_id), room]),
  );
}

function indexSpaces(state: GlobalNotificationState): Record<string, SpaceNotificationState> {
  return Object.fromEntries(
    state.spaces.map((space) => [spaceUnreadKey(space.client_id, space.space_id), space]),
  );
}

let notificationRequest = 0;

export const useNotificationStore = create<NotificationState>((set) => ({
  mentions: [],
  isLoading: false,
  hasInitialized: false,
  error: null,
  roomNotifications: {},
  spaceNotifications: {},
  roomUnread: {},
  spaceUnread: {},

  reset: () => {
    notificationRequest += 1;
    set({
      mentions: [],
      isLoading: false,
      hasInitialized: false,
      error: null,
      roomNotifications: {},
      spaceNotifications: {},
      roomUnread: {},
      spaceUnread: {},
    });
  },

  hydrate: async (clientId) => {
    if (!clientId) {
      set({
        isLoading: false,
        hasInitialized: true,
        error: null,
        roomNotifications: {},
        spaceNotifications: {},
        roomUnread: {},
        spaceUnread: {},
      });
      return;
    }

    const generation = workspaceGeneration();
    const request = ++notificationRequest;
    set({ isLoading: true, error: null });
    try {
      const state = await getNotificationState(clientId);
      if (generation !== workspaceGeneration() || request !== notificationRequest) return;
      const roomNotifications = indexRooms(state);
      const spaceNotifications = indexSpaces(state);
      set((current) => {
        const retainedRooms = retainEqualValue(
          current.roomNotifications,
          roomNotifications,
        );
        const retainedSpaces = retainEqualValue(
          current.spaceNotifications,
          spaceNotifications,
        );
        return {
          isLoading: false,
          hasInitialized: true,
          error: null,
          roomNotifications: retainedRooms,
          spaceNotifications: retainedSpaces,
          roomUnread: retainEqualValue(
            current.roomUnread,
            roomNotificationsToUnread(retainedRooms),
          ),
          spaceUnread: retainEqualValue(
            current.spaceUnread,
            spaceNotificationsToUnread(retainedSpaces),
          ),
        };
      });
    } catch (error) {
      if (generation !== workspaceGeneration() || request !== notificationRequest) return;
      set({ isLoading: false, error: String(error) });
    }
  },

  syncState: (state) => {
    notificationRequest += 1;
    const roomNotifications = indexRooms(state);
    const spaceNotifications = indexSpaces(state);
    set((current) => {
      const retainedRooms = retainEqualValue(
        current.roomNotifications,
        roomNotifications,
      );
      const retainedSpaces = retainEqualValue(
        current.spaceNotifications,
        spaceNotifications,
      );
      return {
        hasInitialized: true,
        isLoading: false,
        error: null,
        roomNotifications: retainedRooms,
        spaceNotifications: retainedSpaces,
        roomUnread: retainEqualValue(
          current.roomUnread,
          roomNotificationsToUnread(retainedRooms),
        ),
        spaceUnread: retainEqualValue(
          current.spaceUnread,
          spaceNotificationsToUnread(retainedSpaces),
        ),
      };
    });
  },

  applyRoomUnread: (clientId, roomId, unread, highlights) => {
    const key = roomUnreadKey(clientId, roomId);
    set((state) => {
      const existing = state.roomNotifications[key];
      return {
        roomUnread: {
          ...state.roomUnread,
          [key]: { unread, highlights },
        },
        roomNotifications: existing
          ? {
              ...state.roomNotifications,
              [key]: {
                ...existing,
                unread_count: unread,
                notification_count: unread,
                highlight_count: highlights,
              },
            }
          : state.roomNotifications,
      };
    });
  },
}));
