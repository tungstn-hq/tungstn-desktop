/**
 * Presence store.
 *
 * Each entry carries an optional expiry timestamp. Entries without an expiry
 * (own user) stay Online indefinitely. Expired entries are reset to Unknown
 * by purgeExpired(), called on a 30-second interval from useCoreEvents.
 */

import { create } from "zustand";
import { MemberPresence } from "@/core/types";

interface PresenceEntry {
  presence: MemberPresence;
  /** Unix ms timestamp after which this entry decays to Unknown. null = permanent. */
  expiresAt: number | null;
}

interface PresenceState {
  entries: Record<string, PresenceEntry>;
  reset: () => void;
  setPresence: (userId: string, presence: MemberPresence, ttlMs: number | null) => void;
  purgeExpired: () => void;
  getPresence: (userId: string) => MemberPresence;
}

export const usePresenceStore = create<PresenceState>((set, get) => ({
  entries: {},

  reset: () => set({ entries: {} }),

  setPresence: (userId, presence, ttlMs) =>
    set((s) => ({
      entries: {
        ...s.entries,
        [userId]: {
          presence,
          expiresAt: ttlMs !== null ? Date.now() + ttlMs : null,
        },
      },
    })),

  purgeExpired: () => {
    const now = Date.now();
    set((s) => {
      const next: Record<string, PresenceEntry> = {};
      let changed = false;
      for (const [id, entry] of Object.entries(s.entries)) {
        if (entry.expiresAt !== null && entry.expiresAt <= now) {
          next[id] = { presence: MemberPresence.Unknown, expiresAt: null };
          changed = true;
        } else {
          next[id] = entry;
        }
      }
      return changed ? { entries: next } : s;
    });
  },

  getPresence: (userId) => {
    const entry = get().entries[userId];
    if (!entry) return MemberPresence.Unknown;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) return MemberPresence.Unknown;
    return entry.presence;
  },
}));
