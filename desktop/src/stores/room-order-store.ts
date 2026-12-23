/**
 * Persistent order caches for rooms (per space) and for the space list.
 *
 * Room cache: keyed by space_id; the special keys HOME_ORDER_KEY and
 * OTHER_ROOMS_ORDER_KEY cover meta-space room lists. Persisted to
 * localStorage so room order is stable across fetchRooms() calls and app
 * restarts while SDK latest-event state is still initializing.
 *
 * Older profiles also contain account-scoped space orders. The native rail
 * imports that saved order when its renderer attaches.
 */

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { getSafeLocalStorage } from "./persist-storage";

/** Stable empty sentinel — use as the default value in selectors. */
export const EMPTY_ORDER: string[] = [];

/** Key used for the home (DM) room list. */
export const HOME_ORDER_KEY = "home";

/** Key used for the Other rooms meta-space list. */
export const OTHER_ROOMS_ORDER_KEY = "other-rooms";

interface RoomOrderState {
  /** space_id (or a meta-space order key) → ordered room IDs */
  orderBySpace: Record<string, string[]>;
  /** Legacy ordered space IDs for the sidebar. */
  spaceOrder: string[];
  /** Account client_id -> locally mirrored ordered space IDs for the sidebar. */
  spaceOrderByAccount: Record<string, string[]>;
  /** True after Zustand has loaded the persisted localStorage payload. */
  hasHydrated: boolean;

  /**
   * Persist a new room order for the given space key.
   * No-ops when the order is identical to avoid triggering re-renders.
   */
  syncOrder: (spaceKey: string, orderedIds: string[]) => void;

  /** Mark the persisted cache as hydrated. */
  setHasHydrated: (hasHydrated: boolean) => void;
}

export const useRoomOrderStore = create<RoomOrderState>()(
  persist(
    (set) => ({
      orderBySpace: {},
      spaceOrder: [],
      spaceOrderByAccount: {},
      hasHydrated: false,

      syncOrder: (spaceKey, orderedIds) =>
        set((s) => {
          const current = s.orderBySpace[spaceKey];
          if (
            current &&
            current.length === orderedIds.length &&
            current.every((id, i) => id === orderedIds[i])
          ) {
            return s;
          }
          return { orderBySpace: { ...s.orderBySpace, [spaceKey]: orderedIds } };
        }),

      setHasHydrated: (hasHydrated) => set({ hasHydrated }),
    }),
    {
      name: "room-order-cache",
      storage: createJSONStorage(getSafeLocalStorage),
      partialize: (state) => ({
        orderBySpace: state.orderBySpace,
        spaceOrder: state.spaceOrder,
        spaceOrderByAccount: state.spaceOrderByAccount,
      }),
      onRehydrateStorage: () => (state) => {
        state?.setHasHydrated(true);
      },
    },
  ),
);
