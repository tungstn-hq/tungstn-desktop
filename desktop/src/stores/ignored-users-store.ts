import { useMemo } from "react";
import { create } from "zustand";
import * as ignoredUsersBridge from "@/core/bridge/ignored-users";
import type { IgnoredUserEntry, IgnoredUsersState } from "@/core/types";

interface IgnoredUsersStore {
  byClientId: Record<string, IgnoredUsersState>;
  errors: Record<string, string | null>;
  loading: Record<string, boolean>;
  reset: () => void;
  fetchIgnoredUsers: (clientId?: string | null) => Promise<IgnoredUsersState | null>;
  ignoreUser: (clientId: string, userId: string) => Promise<IgnoredUsersState>;
  unignoreUser: (clientId: string, userId: string) => Promise<IgnoredUsersState>;
  applyIgnoredUsersChanged: (clientId: string, userIds: string[]) => void;
  isIgnored: (clientId: string, userId: string) => boolean;
}

function stateFromUserIds(
  clientId: string,
  userIds: string[],
  existing?: IgnoredUsersState,
): IgnoredUsersState {
  const existingById = new Map(existing?.users.map((entry) => [entry.user_id, entry]));
  const users: IgnoredUserEntry[] = Array.from(new Set(userIds))
    .sort((left, right) => left.localeCompare(right))
    .map((userId) => existingById.get(userId) ?? {
      client_id: clientId,
      user_id: userId,
      display_name: null,
      avatar_url: null,
    });

  return { client_id: clientId, users };
}

function upsertClientState(
  states: Record<string, IgnoredUsersState>,
  nextState: IgnoredUsersState,
): Record<string, IgnoredUsersState> {
  return {
    ...states,
    [nextState.client_id]: nextState,
  };
}

export const useIgnoredUsersStore = create<IgnoredUsersStore>((set, get) => ({
  byClientId: {},
  errors: {},
  loading: {},

  reset: () => {
    set({ byClientId: {}, errors: {}, loading: {} });
  },

  fetchIgnoredUsers: async (clientId) => {
    if (!clientId) return null;

    set((state) => ({
      loading: { ...state.loading, [clientId]: true },
      errors: { ...state.errors, [clientId]: null },
    }));

    try {
      const nextState = await ignoredUsersBridge.getIgnoredUsers(clientId);
      set((state) => ({
        byClientId: upsertClientState(state.byClientId, nextState),
        loading: { ...state.loading, [clientId]: false },
        errors: { ...state.errors, [clientId]: null },
      }));
      return nextState;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set((state) => ({
        loading: { ...state.loading, [clientId]: false },
        errors: { ...state.errors, [clientId]: message },
      }));
      return null;
    }
  },

  ignoreUser: async (clientId, userId) => {
    const nextState = await ignoredUsersBridge.ignoreUser(clientId, userId);
    set((state) => ({
      byClientId: upsertClientState(state.byClientId, nextState),
      errors: { ...state.errors, [clientId]: null },
    }));
    return nextState;
  },

  unignoreUser: async (clientId, userId) => {
    const nextState = await ignoredUsersBridge.unignoreUser(clientId, userId);
    set((state) => ({
      byClientId: upsertClientState(state.byClientId, nextState),
      errors: { ...state.errors, [clientId]: null },
    }));
    return nextState;
  },

  applyIgnoredUsersChanged: (clientId, userIds) => {
    set((state) => ({
      byClientId: upsertClientState(
        state.byClientId,
        stateFromUserIds(clientId, userIds, state.byClientId[clientId]),
      ),
      errors: { ...state.errors, [clientId]: null },
    }));
    void get().fetchIgnoredUsers(clientId);
  },

  isIgnored: (clientId, userId) => {
    const state = get().byClientId[clientId];
    return state?.users.some((entry) => entry.user_id === userId) ?? false;
  },
}));

export function useIgnoredUserIds(clientId: string): ReadonlySet<string> {
  const entries = useIgnoredUsersStore((state) => state.byClientId[clientId]?.users);
  return useMemo(() => new Set(entries?.map((entry) => entry.user_id)), [entries]);
}
