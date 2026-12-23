import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  navigationRoomScopeKey,
  type NavigationRoomScope,
} from "@/lib/navigation-room-memory";
import { getSafeLocalStorage } from "./persist-storage";

interface NavigationMemoryState {
  lastRoomByScope: Record<string, string>;
  rememberRoom: (scope: NavigationRoomScope, roomId: string) => void;
  forgetRoom: (roomId: string, clientId?: string) => void;
  clear: () => void;
}

export const useNavigationMemoryStore = create<NavigationMemoryState>()(
  persist(
    (set) => ({
      lastRoomByScope: {},

      rememberRoom: (scope, roomId) => {
        const key = navigationRoomScopeKey(scope);
        set((state) => {
          if (state.lastRoomByScope[key] === roomId) return state;
          return {
            lastRoomByScope: {
              ...state.lastRoomByScope,
              [key]: roomId,
            },
          };
        });
      },

      forgetRoom: (roomId, clientId) => {
        set((state) => {
          const next = Object.fromEntries(
            Object.entries(state.lastRoomByScope).filter(([key, storedRoomId]) => storedRoomId !== roomId || (clientId !== undefined && !key.startsWith(`${clientId}:`))),
          );
          if (Object.keys(next).length === Object.keys(state.lastRoomByScope).length) return state;
          return { lastRoomByScope: next };
        });
      },

      clear: () => set({ lastRoomByScope: {} }),
    }),
    {
      name: "navigation-room-memory",
      storage: createJSONStorage(getSafeLocalStorage),
    },
  ),
);
