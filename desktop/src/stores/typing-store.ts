/**
 * Typing indicator store.
 *
 * Tracks which users are currently typing in each room.
 * Updated by the TypingChanged event from the Rust EventBus.
 *
 * Following Element X iOS conventions: presentation state is kept
 * separate from domain data (room list, timeline).
 */

import { create } from "zustand";

interface TypingState {
  /** Map of roomId → list of user IDs currently typing. */
  typingUsers: Record<string, string[]>;

  /** Clear all typing state for an account switch or logout. */
  reset: () => void;

  /** Replace the full typing set for a room. */
  setTypingUsers: (roomId: string, userIds: string[]) => void;
}

export const useTypingStore = create<TypingState>((set) => ({
  typingUsers: {},

  reset: () => set({ typingUsers: {} }),

  setTypingUsers: (roomId, userIds) =>
    set((state) => ({
      typingUsers: { ...state.typingUsers, [roomId]: userIds },
    })),
}));
