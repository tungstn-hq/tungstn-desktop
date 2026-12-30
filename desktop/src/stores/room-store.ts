/**
 * Room store: room list state and active room selection.
 */

import { create } from "zustand";
import { getRooms, sendMessage as sendRoomMessage } from "@/core/bridge/rooms";
import type { RoomSummary } from "@/core/types";
import { useNavigationStore } from "@/features/navigation/navigation-store";
import { workspaceGeneration } from "./workspace-generation";
import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { useSpaceStore } from "@/stores/space-store";
import { resolveNavigationScopeForRoom } from "@/lib/navigation-room-memory";
import { preloadAvatar } from "@/shared/avatar-cache";
import { beginRoomSwitch } from "@/core/performance/room-switch-performance";
import { retainEqualValue } from "@/lib/retain-equal-value";
import { createSingleFlightByKey } from "@/lib/single-flight";

interface RoomState {
  rooms: RoomSummary[];
  activeRoomId: string | null;
  isLoading: boolean;
  hasInitialized: boolean;
  error: string | null;

  // Actions
  reset: () => void;
  fetchRooms: (clientId?: string | null) => Promise<void>;
  upsertRoom: (room: RoomSummary) => void;
  removeRoom: (
    clientId: string,
    roomId: string,
    options?: { preserveActive?: boolean; forgetNavigationMemory?: boolean },
  ) => void;
  setActiveRoom: (roomId: string | null) => void;
  sendMessage: (
    body: string,
    options?: {
      formattedBody?: string | null;
      replyToEventId?: string;
      mentionedUserIds?: string[];
    },
  ) => Promise<string>;
}

let roomsRequest = 0;
const roomsFetchSingleFlight = createSingleFlightByKey();

export const useRoomStore = create<RoomState>((set, get) => ({
  rooms: [],
  activeRoomId: null,
  isLoading: false,
  hasInitialized: false,
  error: null,

  reset: () => {
    roomsRequest += 1;
    roomsFetchSingleFlight.clear();
    set({ rooms: [], activeRoomId: null, isLoading: false, hasInitialized: false, error: null });
  },

  fetchRooms: async (clientId) => {
    if (!clientId) {
      roomsRequest += 1;
      roomsFetchSingleFlight.clear();
      set({ rooms: [], activeRoomId: null, isLoading: false, hasInitialized: false, error: null });
      return;
    }

    await roomsFetchSingleFlight.run(clientId, async () => {
      const generation = workspaceGeneration();
      const request = ++roomsRequest;
      set({ isLoading: true, error: null });
      try {
        const rooms = await getRooms(clientId);
        if (generation !== workspaceGeneration() || request !== roomsRequest) return;
        set((state) => ({
          hasInitialized: true,
          rooms: retainEqualValue(state.rooms, rooms),
          isLoading: false,
        }));
        for (const room of rooms) {
          if (room.avatar_url) {
            preloadAvatar(room.avatar_url, {
              clientId: room.client_id,
              size: room.is_direct ? "md" : "sm",
            });
          }
        }
      } catch {
        if (generation !== workspaceGeneration() || request !== roomsRequest) return;
        set({ isLoading: false, error: "unavailable" });
      }
    });
  },

  upsertRoom: (room) => {
    if (room.avatar_url) {
      preloadAvatar(room.avatar_url, {
        clientId: room.client_id,
        size: room.is_direct ? "md" : "sm",
      });
    }
    set((state) => {
      const index = state.rooms.findIndex(
        (entry) => entry.client_id === room.client_id && entry.room_id === room.room_id,
      );
      if (index === -1) {
        return { rooms: [...state.rooms, room] };
      }

      const existing = state.rooms[index]!;
      const retained = retainEqualValue(existing, room);
      if (retained === existing) return state;
      const rooms = [...state.rooms];
      rooms[index] = retained;
      return { rooms };
    });
  },

  removeRoom: (clientId, roomId, options) => {
    if (options?.preserveActive && get().activeRoomId === roomId) {
      return;
    }

    set((state) => ({
      rooms: state.rooms.filter(
        (entry) => entry.client_id !== clientId || entry.room_id !== roomId,
      ),
      activeRoomId: state.activeRoomId === roomId ? null : state.activeRoomId,
    }));
    if (options?.forgetNavigationMemory !== false) {
      useNavigationMemoryStore.getState().forgetRoom(roomId, clientId);
    }
  },

  setActiveRoom: (roomId: string | null) => {
    if (get().activeRoomId !== roomId) {
      beginRoomSwitch(roomId);
    }
    set({ activeRoomId: roomId });
    const context = useSpaceStore.getState();
    if (roomId) {
      useNavigationStore.getState().record({ kind: "room", roomId, context: { spaceId: context.activeSpaceId, otherRooms: context.activeMetaSpace === "otherRooms" } });
    } else if (context.activeSpaceId) {
      useNavigationStore.getState().record({ kind: "space", spaceId: context.activeSpaceId });
    } else {
      useNavigationStore.getState().record({ kind: context.activeMetaSpace === "otherRooms" ? "otherRooms" : "inbox" });
    }
    if (!roomId) return;

    const room = get().rooms.find((entry) => entry.room_id === roomId);
    if (!room) return;

    const { spaces, roomFilters, activeSpaceId, activeMetaSpace } = useSpaceStore.getState();
    const scope = resolveNavigationScopeForRoom(
      room.client_id,
      roomId,
      get().rooms,
      spaces,
      activeSpaceId,
      activeMetaSpace,
      roomFilters,
    );
    if (scope) {
      useNavigationMemoryStore.getState().rememberRoom(scope, roomId);
    }
  },

  sendMessage: async (body: string, options?: { formattedBody?: string | null; replyToEventId?: string; mentionedUserIds?: string[] }) => {
    const { activeRoomId, rooms } = get();
    if (!activeRoomId) return "";

    const room = rooms.find((r) => r.room_id === activeRoomId);
    if (!room) return "";

    return sendRoomMessage(
      room.client_id,
      room.room_id,
      body,
      options?.formattedBody ?? null,
      options?.replyToEventId,
      options?.mentionedUserIds ?? [],
    );
  },
}));
