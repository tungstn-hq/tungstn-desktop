import { create } from "zustand";
import { onCoreEvent } from "@/core/bridge/events";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import type { MemberInfo, RoomPowerLevelState, RoomPowerLevelTags } from "@/core/types";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import { roleForPowerLevel } from "../model/power-level-tags";

export type RoomPowerLevelTagsKind = "room" | "space";

export interface RoomPowerLevelTagsEntry {
  clientId: string;
  roomId: string;
  powerLevels: RoomPowerLevelState | null;
  rawTags: RoomPowerLevelTags | null;
  members: MemberInfo[];
  hasMeta: boolean;
  hasMembers: boolean;
  loadingMeta: boolean;
  loadingMembers: boolean;
}

interface ActiveConsumerRecord {
  clientId: string;
  roomId: string;
  kind: RoomPowerLevelTagsKind;
  metaCount: number;
  membersCount: number;
}

interface RoomPowerLevelTagsStoreState {
  entries: Record<string, RoomPowerLevelTagsEntry>;
  ensureLoaded: (
    clientId: string,
    roomId: string,
    options?: { kind?: RoomPowerLevelTagsKind; includeMembers?: boolean; force?: boolean },
  ) => Promise<void>;
  applyOptimisticLevelChange: (
    clientId: string,
    roomId: string,
    userId: string,
    nextLevel: number,
  ) => void;
  handleRoomUpdated: (clientId: string, roomId: string) => void;
  handleResyncNeeded: () => void;
  invalidateRoom: (clientId: string, roomId: string) => void;
  clearClient: (clientId: string) => void;
  reset: () => void;
}

export const ROOM_POWER_LEVEL_TAGS_REFRESH_DEBOUNCE_MS = 200;

const EMPTY_MEMBERS: MemberInfo[] = [];
const EMPTY_TAGS: RoomPowerLevelTags = {
  source: "None",
  tags: [],
  can_edit: false,
};

const pendingMetaRequests = new Map<string, Promise<void>>();
const pendingMembersRequests = new Map<string, Promise<void>>();
const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const activeConsumers = new Map<string, ActiveConsumerRecord>();
const keyEpochs = new Map<string, number>();

let globalEpoch = 0;
let coreEventUnsubscribe: (() => void) | null = null;
let totalConsumerCount = 0;

export function roomPowerLevelTagsKey(clientId: string, roomId: string): string {
  return `${clientId}\u0000${roomId}`;
}

function readBridgeFn<T extends object, K extends keyof T>(
  bridge: T,
  key: K,
): T[K] | undefined {
  try {
    const value = bridge[key];
    return typeof value === "function" ? value : undefined;
  } catch {
    return undefined;
  }
}

function createInitialEntry(clientId: string, roomId: string): RoomPowerLevelTagsEntry {
  return {
    clientId,
    roomId,
    powerLevels: null,
    rawTags: null,
    members: EMPTY_MEMBERS,
    hasMeta: false,
    hasMembers: false,
    loadingMeta: false,
    loadingMembers: false,
  };
}

function currentKeyEpoch(key: string): number {
  return keyEpochs.get(key) ?? 0;
}

function bumpKeyEpoch(key: string): number {
  const next = currentKeyEpoch(key) + 1;
  keyEpochs.set(key, next);
  return next;
}

function clearRefreshTimer(key: string): void {
  const timer = refreshTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    refreshTimers.delete(key);
  }
}

function clearAllRefreshTimers(): void {
  for (const timer of refreshTimers.values()) {
    clearTimeout(timer);
  }
  refreshTimers.clear();
}

function ensureCoreEventSubscription(): void {
  if (coreEventUnsubscribe !== null || totalConsumerCount <= 0) return;
  try {
    if (typeof onCoreEvent !== "function") return;
    coreEventUnsubscribe = onCoreEvent((event) => {
      if (event.domain === "ResyncNeeded") {
        useRoomPowerLevelTagsStore.getState().handleResyncNeeded();
        return;
      }
      if (event.domain === "RoomUpdated") {
        useRoomPowerLevelTagsStore
          .getState()
          .handleRoomUpdated(event.payload.client_id, event.payload.room_id);
      }
    });
  } catch {
    // Allow tests that partially mock @/core/bridge/events to operate without crashing.
  }
}

function releaseCoreEventSubscriptionIfUnused(): void {
  if (totalConsumerCount > 0 || coreEventUnsubscribe === null) return;
  const unsub = coreEventUnsubscribe;
  coreEventUnsubscribe = null;
  unsub();
}

export function registerRoomPowerLevelTagsConsumer(
  clientId: string,
  roomId: string,
  options: { kind: RoomPowerLevelTagsKind; includeMembers: boolean },
): () => void {
  const key = roomPowerLevelTagsKey(clientId, roomId);
  const existing = activeConsumers.get(key);
  if (existing) {
    existing.metaCount += 1;
    if (options.includeMembers) existing.membersCount += 1;
    if (options.kind === "space") existing.kind = "space";
  } else {
    activeConsumers.set(key, {
      clientId,
      roomId,
      kind: options.kind,
      metaCount: 1,
      membersCount: options.includeMembers ? 1 : 0,
    });
  }
  totalConsumerCount += 1;
  ensureCoreEventSubscription();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    totalConsumerCount = Math.max(0, totalConsumerCount - 1);
    const record = activeConsumers.get(key);
    if (record) {
      record.metaCount = Math.max(0, record.metaCount - 1);
      if (options.includeMembers) {
        record.membersCount = Math.max(0, record.membersCount - 1);
      }
      if (record.metaCount === 0) {
        activeConsumers.delete(key);
        clearRefreshTimer(key);
      }
    }
    releaseCoreEventSubscriptionIfUnused();
  };
}

function scheduleDebouncedRefresh(key: string, consumer: ActiveConsumerRecord): void {
  clearRefreshTimer(key);
  const capturedGlobalEpoch = globalEpoch;
  const timer = setTimeout(() => {
    refreshTimers.delete(key);
    if (capturedGlobalEpoch !== globalEpoch) return;
    const current = activeConsumers.get(key);
    if (!current) return;

    const includeMembers = current.membersCount > 0;
    if (!includeMembers) {
      // Drop stale members cache without firing an eager getRoomMembers IPC
      // when no member-list consumer is mounted.
      useRoomPowerLevelTagsStore.setState((state) => {
        const entry = state.entries[key];
        if (!entry || (!entry.hasMembers && entry.members.length === 0)) return state;
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...entry,
              hasMembers: false,
            },
          },
        };
      });
    }

    void useRoomPowerLevelTagsStore.getState().ensureLoaded(current.clientId, current.roomId, {
      kind: current.kind,
      includeMembers,
      force: true,
    });
  }, ROOM_POWER_LEVEL_TAGS_REFRESH_DEBOUNCE_MS);
  refreshTimers.set(key, timer);
  void consumer;
}

export const useRoomPowerLevelTagsStore = create<RoomPowerLevelTagsStoreState>((set, get) => {
  const fetchMeta = (clientId: string, roomId: string, force: boolean): Promise<void> => {
    const key = roomPowerLevelTagsKey(clientId, roomId);
    const existing = get().entries[key];
    if (!force && existing?.hasMeta) {
      return Promise.resolve();
    }
    if (!force) {
      const inFlight = pendingMetaRequests.get(key);
      if (inFlight) return inFlight;
    }

    const requestGlobalEpoch = globalEpoch;
    const requestKeyEpoch = currentKeyEpoch(key);

    set((state) => {
      const base = state.entries[key] ?? createInitialEntry(clientId, roomId);
      if (base.loadingMeta && key in state.entries) return state;
      return {
        entries: {
          ...state.entries,
          [key]: { ...base, loadingMeta: true },
        },
      };
    });

    const fetchLevels = readBridgeFn(roomBridge, "getRoomPowerLevels");
    const fetchTags = readBridgeFn(roomBridge, "getRoomPowerLevelTags");

    const promise = Promise.allSettled([
      fetchLevels ? fetchLevels(clientId, roomId) : Promise.resolve(null),
      fetchTags ? fetchTags(clientId, roomId) : Promise.resolve(EMPTY_TAGS),
    ])
      .then(([levelsResult, tagsResult]) => {
        if (requestGlobalEpoch !== globalEpoch || requestKeyEpoch !== currentKeyEpoch(key)) {
          return;
        }
        if (pendingMetaRequests.get(key) !== promise) {
          return;
        }
        set((state) => {
          const base = state.entries[key] ?? createInitialEntry(clientId, roomId);
          let nextPowerLevels = base.powerLevels;
          if (
            levelsResult.status === "fulfilled"
            && levelsResult.value
            && typeof levelsResult.value === "object"
          ) {
            nextPowerLevels = levelsResult.value;
          }
          let nextRawTags = base.rawTags;
          if (
            tagsResult.status === "fulfilled"
            && tagsResult.value
            && Array.isArray(tagsResult.value.tags)
          ) {
            nextRawTags = tagsResult.value;
          }
          const metaSucceeded =
            levelsResult.status === "fulfilled" && tagsResult.status === "fulfilled";
          return {
            entries: {
              ...state.entries,
              [key]: {
                ...base,
                powerLevels: nextPowerLevels,
                rawTags: nextRawTags,
                hasMeta: base.hasMeta || metaSucceeded,
                loadingMeta: false,
              },
            },
          };
        });
      })
      .finally(() => {
        if (pendingMetaRequests.get(key) === promise) {
          pendingMetaRequests.delete(key);
        }
      });

    pendingMetaRequests.set(key, promise);
    return promise;
  };

  const fetchMembersList = (
    clientId: string,
    roomId: string,
    kind: RoomPowerLevelTagsKind,
    force: boolean,
  ): Promise<void> => {
    const key = roomPowerLevelTagsKey(clientId, roomId);
    const existing = get().entries[key];
    if (!force && existing?.hasMembers) {
      return Promise.resolve();
    }
    if (!force) {
      const inFlight = pendingMembersRequests.get(key);
      if (inFlight) return inFlight;
    }

    const requestGlobalEpoch = globalEpoch;
    const requestKeyEpoch = currentKeyEpoch(key);

    set((state) => {
      const base = state.entries[key] ?? createInitialEntry(clientId, roomId);
      if (base.loadingMembers && key in state.entries) return state;
      return {
        entries: {
          ...state.entries,
          [key]: { ...base, loadingMembers: true },
        },
      };
    });

    const fetchMembers = kind === "space"
      ? readBridgeFn(spaceBridge, "getSpaceMembers")
      : readBridgeFn(roomBridge, "getRoomMembers");

    const promise = Promise.allSettled([
      fetchMembers ? fetchMembers(clientId, roomId) : Promise.resolve(EMPTY_MEMBERS),
    ])
      .then(([membersResult]) => {
        if (requestGlobalEpoch !== globalEpoch || requestKeyEpoch !== currentKeyEpoch(key)) {
          return;
        }
        if (pendingMembersRequests.get(key) !== promise) {
          return;
        }
        set((state) => {
          const base = state.entries[key] ?? createInitialEntry(clientId, roomId);
          const nextMembers =
            membersResult.status === "fulfilled" && Array.isArray(membersResult.value)
              ? membersResult.value
              : base.members;
          return {
            entries: {
              ...state.entries,
              [key]: {
                ...base,
                members: nextMembers,
                hasMembers: base.hasMembers || membersResult.status === "fulfilled",
                loadingMembers: false,
              },
            },
          };
        });
      })
      .finally(() => {
        if (pendingMembersRequests.get(key) === promise) {
          pendingMembersRequests.delete(key);
        }
      });

    pendingMembersRequests.set(key, promise);
    return promise;
  };

  return {
    entries: {},

    ensureLoaded: async (clientId, roomId, options = {}) => {
      const kind = options.kind ?? "room";
      const includeMembers = options.includeMembers ?? false;
      const force = options.force ?? false;

      const tasks: Promise<void>[] = [fetchMeta(clientId, roomId, force)];
      if (includeMembers) {
        tasks.push(fetchMembersList(clientId, roomId, kind, force));
      }
      await Promise.all(tasks);
    },

    applyOptimisticLevelChange: (clientId, roomId, userId, nextLevel) => {
      const key = roomPowerLevelTagsKey(clientId, roomId);
      set((state) => {
        const entry = state.entries[key];
        if (!entry) return state;

        const nextMembers = entry.members.map((member) =>
          member.user_id === userId
            ? {
              ...member,
              power_level: nextLevel,
              role: roleForPowerLevel(nextLevel),
            }
            : member,
        );

        let nextPowerLevels = entry.powerLevels;
        if (nextPowerLevels) {
          const others = nextPowerLevels.users.filter((u) => u.user_id !== userId);
          const existingUser = nextPowerLevels.users.find((u) => u.user_id === userId);
          const nextUsers = nextLevel === nextPowerLevels.defaults.users_default
            ? others
            : [
              ...others,
              {
                user_id: userId,
                display_name: existingUser?.display_name ?? null,
                avatar_url: existingUser?.avatar_url ?? null,
                power_level: nextLevel,
                can_edit: existingUser?.can_edit ?? true,
              },
            ];
          nextPowerLevels = { ...nextPowerLevels, users: nextUsers };
        }

        return {
          entries: {
            ...state.entries,
            [key]: {
              ...entry,
              members: nextMembers,
              powerLevels: nextPowerLevels,
            },
          },
        };
      });
    },

    handleRoomUpdated: (clientId, roomId) => {
      const key = roomPowerLevelTagsKey(clientId, roomId);
      const consumer = activeConsumers.get(key);
      if (consumer) {
        scheduleDebouncedRefresh(key, consumer);
        return;
      }
      get().invalidateRoom(clientId, roomId);
    },

    handleResyncNeeded: () => {
      const currentEntries = get().entries;
      const inactiveKeys: string[] = [];
      for (const key of Object.keys(currentEntries)) {
        if (!activeConsumers.has(key)) {
          inactiveKeys.push(key);
        }
      }
      if (inactiveKeys.length > 0) {
        for (const key of inactiveKeys) {
          bumpKeyEpoch(key);
          pendingMetaRequests.delete(key);
          pendingMembersRequests.delete(key);
          clearRefreshTimer(key);
        }
        set((state) => {
          const nextEntries = { ...state.entries };
          for (const key of inactiveKeys) {
            delete nextEntries[key];
          }
          return { entries: nextEntries };
        });
      }
      for (const [key, consumer] of activeConsumers.entries()) {
        scheduleDebouncedRefresh(key, consumer);
      }
    },

    invalidateRoom: (clientId, roomId) => {
      const key = roomPowerLevelTagsKey(clientId, roomId);
      bumpKeyEpoch(key);
      pendingMetaRequests.delete(key);
      pendingMembersRequests.delete(key);
      clearRefreshTimer(key);
      set((state) => {
        if (!(key in state.entries)) return state;
        const { [key]: _removed, ...entries } = state.entries;
        return { entries };
      });
    },

    clearClient: (clientId) => {
      const prefix = `${clientId}\u0000`;
      const keysToRemove: string[] = [];
      for (const key of Object.keys(get().entries)) {
        if (key.startsWith(prefix)) keysToRemove.push(key);
      }
      for (const key of pendingMetaRequests.keys()) {
        if (key.startsWith(prefix)) pendingMetaRequests.delete(key);
      }
      for (const key of pendingMembersRequests.keys()) {
        if (key.startsWith(prefix)) pendingMembersRequests.delete(key);
      }
      for (const key of refreshTimers.keys()) {
        if (key.startsWith(prefix)) clearRefreshTimer(key);
      }
      for (const key of keysToRemove) {
        bumpKeyEpoch(key);
      }
      if (keysToRemove.length === 0) return;
      set((state) => {
        const nextEntries = { ...state.entries };
        for (const key of keysToRemove) {
          delete nextEntries[key];
        }
        return { entries: nextEntries };
      });
    },

    reset: () => {
      globalEpoch += 1;
      keyEpochs.clear();
      pendingMetaRequests.clear();
      pendingMembersRequests.clear();
      clearAllRefreshTimers();
      set({ entries: {} });
    },
  };
});

export function resetRoomPowerLevelTagsCache(): void {
  useRoomPowerLevelTagsStore.getState().reset();
}

export function clearRoomPowerLevelTagsForClient(clientId: string): void {
  useRoomPowerLevelTagsStore.getState().clearClient(clientId);
}

export function invalidateRoomPowerLevelTags(clientId: string, roomId: string): void {
  useRoomPowerLevelTagsStore.getState().invalidateRoom(clientId, roomId);
}

export function handleRoomPowerLevelTagsRoomUpdated(clientId: string, roomId: string): void {
  useRoomPowerLevelTagsStore.getState().handleRoomUpdated(clientId, roomId);
}

export function handleRoomPowerLevelTagsResync(): void {
  useRoomPowerLevelTagsStore.getState().handleResyncNeeded();
}

export function hasCachedRoomPowerLevelTagsMeta(clientId: string, roomId: string): boolean {
  const key = roomPowerLevelTagsKey(clientId, roomId);
  return Boolean(useRoomPowerLevelTagsStore.getState().entries[key]?.hasMeta);
}

export function warmRoomPowerLevelTagsMeta(clientId: string, roomId: string): Promise<void> {
  if (hasCachedRoomPowerLevelTagsMeta(clientId, roomId)) {
    return Promise.resolve();
  }
  return useRoomPowerLevelTagsStore.getState().ensureLoaded(clientId, roomId, {
    kind: "room",
    includeMembers: false,
  });
}

registerActiveWorkspaceResetter("room-power-level-tags", resetRoomPowerLevelTagsCache);
