import { create } from "zustand";
import * as profileBridge from "@/core/bridge/profile";
import * as roomBridge from "@/core/bridge/rooms";
import type { EmoticonPack, GlobalEmoticonPack } from "@/core/types";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import { registerEmoticonPacksInvalidator } from "./emoticons";

export interface CachedRoomEmoticonEntry {
  clientId: string;
  roomId: string;
  packs: EmoticonPack[];
  parentSpacePacks: GlobalEmoticonPack[];
  parentSpaceIds: string[];
  loaded: boolean;
  stale: boolean;
}

export interface CachedAccountEmoticonEntry {
  clientId: string;
  ownedPacks: EmoticonPack[];
  globalPacks: GlobalEmoticonPack[];
  subscribedRoomIds: string[];
  loaded: boolean;
  stale: boolean;
}

interface PendingRoomRequest {
  promise: Promise<void>;
  dirty: boolean;
  localOnly: boolean;
}

interface PendingAccountRequest {
  promise: Promise<void>;
  dirty: boolean;
}

interface EmoticonPacksStoreState {
  roomEntries: Record<string, CachedRoomEmoticonEntry>;
  accountEntries: Record<string, CachedAccountEmoticonEntry>;
  ensureRoomLoaded: (
    clientId: string,
    roomId: string,
    options?: { localOnly?: boolean; force?: boolean },
  ) => Promise<void>;
  ensureAccountLoaded: (
    clientId: string,
    options?: { force?: boolean },
  ) => Promise<void>;
  invalidateForEmoticonsChanged: (
    clientId: string,
    roomId: string | null,
    spaceChildRoomIds?: ReadonlySet<string>,
  ) => void;
  invalidateForSpaceTopologyChanged: (clientId: string, spaceId: string) => void;
  invalidateClient: (clientId: string) => void;
  invalidateAll: () => void;
  clearClient: (clientId: string) => void;
  reset: () => void;
}

export const MAX_INACTIVE_ROOM_ENTRIES = 256;

const pendingRoomRequests = new Map<string, PendingRoomRequest>();
const pendingAccountRequests = new Map<string, PendingAccountRequest>();
const activeRoomConsumers = new Map<string, number>();
const activeAccountConsumers = new Map<string, number>();
const roomEntryRecency = new Set<string>();
const clientEpochs = new Map<string, number>();
let globalEpoch = 0;

export function roomEmoticonKey(clientId: string, roomId: string): string {
  return `${clientId}\u0000${roomId}`;
}

function touchRoomEntry(key: string): void {
  roomEntryRecency.delete(key);
  roomEntryRecency.add(key);
}

function isRoomEntryProtected(key: string, preserveKey?: string): boolean {
  return (
    key === preserveKey
    || (activeRoomConsumers.get(key) ?? 0) > 0
    || pendingRoomRequests.has(key)
  );
}

function evictOverflowInactiveRoomEntries(
  roomEntries: Record<string, CachedRoomEmoticonEntry>,
  preserveKey?: string,
): Record<string, CachedRoomEmoticonEntry> {
  let inactiveCount = 0;
  for (const key of Object.keys(roomEntries)) {
    if (!isRoomEntryProtected(key, preserveKey)) {
      inactiveCount += 1;
    }
  }
  if (inactiveCount <= MAX_INACTIVE_ROOM_ENTRIES) {
    return roomEntries;
  }

  const nextEntries = { ...roomEntries };
  let toEvict = inactiveCount - MAX_INACTIVE_ROOM_ENTRIES;
  for (const key of Array.from(roomEntryRecency)) {
    if (toEvict <= 0) break;
    if (!(key in nextEntries)) {
      roomEntryRecency.delete(key);
      continue;
    }
    if (isRoomEntryProtected(key, preserveKey)) continue;
    delete nextEntries[key];
    roomEntryRecency.delete(key);
    toEvict -= 1;
  }

  if (toEvict > 0) {
    for (const key of Object.keys(nextEntries)) {
      if (toEvict <= 0) break;
      if (isRoomEntryProtected(key, preserveKey)) continue;
      delete nextEntries[key];
      roomEntryRecency.delete(key);
      toEvict -= 1;
    }
  }

  return nextEntries;
}

function pruneInactiveRoomEntriesInStore(): void {
  useEmoticonPacksStore.setState((state) => {
    const pruned = evictOverflowInactiveRoomEntries(state.roomEntries);
    return pruned === state.roomEntries ? state : { roomEntries: pruned };
  });
}

function currentClientEpoch(clientId: string): number {
  return clientEpochs.get(clientId) ?? 0;
}

function bumpClientEpoch(clientId: string): void {
  clientEpochs.set(clientId, currentClientEpoch(clientId) + 1);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter((value) => value.length > 0)));
}

export function registerRoomEmoticonConsumer(clientId: string, roomId: string): () => void {
  const key = roomEmoticonKey(clientId, roomId);
  activeRoomConsumers.set(key, (activeRoomConsumers.get(key) ?? 0) + 1);
  touchRoomEntry(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (activeRoomConsumers.get(key) ?? 0) - 1;
    if (next <= 0) {
      activeRoomConsumers.delete(key);
      touchRoomEntry(key);
      pruneInactiveRoomEntriesInStore();
    } else {
      activeRoomConsumers.set(key, next);
    }
  };
}

export function registerAccountEmoticonConsumer(clientId: string): () => void {
  activeAccountConsumers.set(clientId, (activeAccountConsumers.get(clientId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (activeAccountConsumers.get(clientId) ?? 0) - 1;
    if (next <= 0) {
      activeAccountConsumers.delete(clientId);
    } else {
      activeAccountConsumers.set(clientId, next);
    }
  };
}

export const useEmoticonPacksStore = create<EmoticonPacksStoreState>((set, get) => {
  const invalidateRoomKeys = (keys: readonly string[]): void => {
    if (keys.length === 0) return;
    const keysToMarkStale: string[] = [];
    const keysToDelete: string[] = [];

    for (const key of keys) {
      const pending = pendingRoomRequests.get(key);
      if (pending) {
        pending.dirty = true;
        continue;
      }
      if ((activeRoomConsumers.get(key) ?? 0) > 0) {
        keysToMarkStale.push(key);
      } else {
        keysToDelete.push(key);
      }
    }

    if (keysToMarkStale.length === 0 && keysToDelete.length === 0) return;

    set((state) => {
      let changed = false;
      const nextEntries = { ...state.roomEntries };
      for (const key of keysToMarkStale) {
        const entry = nextEntries[key];
        if (entry && !entry.stale) {
          nextEntries[key] = { ...entry, stale: true };
          changed = true;
        }
      }
      for (const key of keysToDelete) {
        roomEntryRecency.delete(key);
        if (key in nextEntries) {
          delete nextEntries[key];
          changed = true;
        }
      }
      return changed ? { roomEntries: nextEntries } : state;
    });
  };

  const invalidateAccountKeys = (clientIds: readonly string[]): void => {
    if (clientIds.length === 0) return;
    const idsToMarkStale: string[] = [];
    const idsToDelete: string[] = [];

    for (const clientId of clientIds) {
      const pending = pendingAccountRequests.get(clientId);
      if (pending) {
        pending.dirty = true;
        continue;
      }
      if ((activeAccountConsumers.get(clientId) ?? 0) > 0) {
        idsToMarkStale.push(clientId);
      } else {
        idsToDelete.push(clientId);
      }
    }

    if (idsToMarkStale.length === 0 && idsToDelete.length === 0) return;

    set((state) => {
      let changed = false;
      const nextEntries = { ...state.accountEntries };
      for (const clientId of idsToMarkStale) {
        const entry = nextEntries[clientId];
        if (entry && !entry.stale) {
          nextEntries[clientId] = { ...entry, stale: true };
          changed = true;
        }
      }
      for (const clientId of idsToDelete) {
        if (clientId in nextEntries) {
          delete nextEntries[clientId];
          changed = true;
        }
      }
      return changed ? { accountEntries: nextEntries } : state;
    });
  };

  return {
    roomEntries: {},
    accountEntries: {},

    ensureRoomLoaded: async (clientId, roomId, options = {}) => {
      const localOnly = options.localOnly ?? true;
      const force = options.force ?? false;
      const key = roomEmoticonKey(clientId, roomId);
      const existing = get().roomEntries[key];

      if (!force && existing?.loaded && !existing.stale) {
        touchRoomEntry(key);
        return;
      }

      const inFlight = pendingRoomRequests.get(key);
      if (inFlight) {
        if (force) {
          inFlight.dirty = true;
          if (!localOnly) inFlight.localOnly = false;
        }
        return inFlight.promise;
      }

      const capturedGlobalEpoch = globalEpoch;
      const capturedClientEpoch = currentClientEpoch(clientId);
      const record: PendingRoomRequest = {
        promise: Promise.resolve(),
        dirty: false,
        localOnly,
      };

      const fetchOptions = localOnly ? { localOnly: true } : undefined;
      record.promise = roomBridge
        .getRoomEmoticonState(clientId, roomId, fetchOptions)
        .then((state) => {
          if (
            capturedGlobalEpoch !== globalEpoch
            || capturedClientEpoch !== currentClientEpoch(clientId)
          ) {
            return;
          }
          const packs = Array.isArray(state?.packs) ? state.packs : [];
          const parentSpacePacks = Array.isArray(state?.parent_space_packs)
            ? state.parent_space_packs
            : [];
          const parentSpaceIds = uniqueStrings(
            parentSpacePacks.map((entry) => entry.room_id),
          );
          touchRoomEntry(key);
          set((storeState) => ({
            roomEntries: evictOverflowInactiveRoomEntries(
              {
                ...storeState.roomEntries,
                [key]: {
                  clientId,
                  roomId,
                  packs,
                  parentSpacePacks,
                  parentSpaceIds,
                  loaded: true,
                  stale: record.dirty,
                },
              },
              key,
            ),
          }));
        })
        .catch(() => {
          if (
            capturedGlobalEpoch !== globalEpoch
            || capturedClientEpoch !== currentClientEpoch(clientId)
          ) {
            return;
          }
          set((storeState) => {
            const current = storeState.roomEntries[key];
            if (!current) return storeState;
            return {
              roomEntries: {
                ...storeState.roomEntries,
                [key]: {
                  ...current,
                  stale: true,
                },
              },
            };
          });
        })
        .finally(() => {
          if (pendingRoomRequests.get(key) === record) {
            pendingRoomRequests.delete(key);
          }
          if (
            record.dirty
            && capturedGlobalEpoch === globalEpoch
            && capturedClientEpoch === currentClientEpoch(clientId)
            && (activeRoomConsumers.get(key) ?? 0) > 0
          ) {
            void get().ensureRoomLoaded(clientId, roomId, {
              localOnly: record.localOnly,
              force: true,
            });
            return;
          }
          if (!isRoomEntryProtected(key)) {
            pruneInactiveRoomEntriesInStore();
          }
        });

      pendingRoomRequests.set(key, record);
      return record.promise;
    },

    ensureAccountLoaded: async (clientId, options = {}) => {
      const force = options.force ?? false;
      const existing = get().accountEntries[clientId];

      if (!force && existing?.loaded && !existing.stale) {
        return;
      }

      const inFlight = pendingAccountRequests.get(clientId);
      if (inFlight) {
        if (force) inFlight.dirty = true;
        return inFlight.promise;
      }

      const capturedGlobalEpoch = globalEpoch;
      const capturedClientEpoch = currentClientEpoch(clientId);
      const record: PendingAccountRequest = {
        promise: Promise.resolve(),
        dirty: false,
      };

      record.promise = profileBridge
        .getAccountEmoticonState(clientId)
        .then((state) => {
          if (
            capturedGlobalEpoch !== globalEpoch
            || capturedClientEpoch !== currentClientEpoch(clientId)
          ) {
            return;
          }
          const ownedPacks = Array.isArray(state?.owned_packs) ? state.owned_packs : [];
          const globalPacks = Array.isArray(state?.global_packs) ? state.global_packs : [];
          const roomRefs = Array.isArray(state?.room_references) ? state.room_references : [];
          const subscribedRoomIds = uniqueStrings([
            ...roomRefs.map((ref) => ref.room_id),
            ...globalPacks.map((entry) => entry.room_id),
          ]);
          set((storeState) => ({
            accountEntries: {
              ...storeState.accountEntries,
              [clientId]: {
                clientId,
                ownedPacks,
                globalPacks,
                subscribedRoomIds,
                loaded: true,
                stale: record.dirty,
              },
            },
          }));
        })
        .catch(() => {
          if (
            capturedGlobalEpoch !== globalEpoch
            || capturedClientEpoch !== currentClientEpoch(clientId)
          ) {
            return;
          }
          set((storeState) => {
            const current = storeState.accountEntries[clientId];
            if (!current) return storeState;
            return {
              accountEntries: {
                ...storeState.accountEntries,
                [clientId]: {
                  ...current,
                  stale: true,
                },
              },
            };
          });
        })
        .finally(() => {
          if (pendingAccountRequests.get(clientId) === record) {
            pendingAccountRequests.delete(clientId);
          }
          if (
            record.dirty
            && capturedGlobalEpoch === globalEpoch
            && capturedClientEpoch === currentClientEpoch(clientId)
            && (activeAccountConsumers.get(clientId) ?? 0) > 0
          ) {
            void get().ensureAccountLoaded(clientId, { force: true });
          }
        });

      pendingAccountRequests.set(clientId, record);
      return record.promise;
    },

    invalidateForEmoticonsChanged: (clientId, roomId, spaceChildRoomIds) => {
      if (roomId === null) {
        invalidateAccountKeys([clientId]);
        return;
      }

      const affectedRoomKeys = new Set<string>([roomEmoticonKey(clientId, roomId)]);
      const entries = get().roomEntries;
      for (const [key, entry] of Object.entries(entries)) {
        if (entry.clientId !== clientId) continue;
        if (
          entry.roomId === roomId
          || entry.parentSpaceIds.includes(roomId)
          || spaceChildRoomIds?.has(entry.roomId) === true
        ) {
          affectedRoomKeys.add(key);
        }
      }
      if (spaceChildRoomIds) {
        for (const childRoomId of spaceChildRoomIds) {
          affectedRoomKeys.add(roomEmoticonKey(clientId, childRoomId));
        }
      }
      invalidateRoomKeys(Array.from(affectedRoomKeys));

      const accountEntry = get().accountEntries[clientId];
      if (accountEntry?.subscribedRoomIds.includes(roomId)) {
        invalidateAccountKeys([clientId]);
      }
    },

    invalidateForSpaceTopologyChanged: (clientId, spaceId) => {
      const prefix = `${clientId}\u0000`;
      const affectedRoomKeys = new Set<string>([roomEmoticonKey(clientId, spaceId)]);
      for (const key of Object.keys(get().roomEntries)) {
        if (key.startsWith(prefix)) affectedRoomKeys.add(key);
      }
      for (const key of pendingRoomRequests.keys()) {
        if (key.startsWith(prefix)) affectedRoomKeys.add(key);
      }
      invalidateRoomKeys(Array.from(affectedRoomKeys));
    },

    invalidateClient: (clientId) => {
      const prefix = `${clientId}\u0000`;
      const affectedRoomKeys = new Set<string>();
      for (const key of Object.keys(get().roomEntries)) {
        if (key.startsWith(prefix)) affectedRoomKeys.add(key);
      }
      for (const key of pendingRoomRequests.keys()) {
        if (key.startsWith(prefix)) affectedRoomKeys.add(key);
      }
      invalidateRoomKeys(Array.from(affectedRoomKeys));
      invalidateAccountKeys([clientId]);
    },

    invalidateAll: () => {
      const affectedRoomKeys = new Set<string>([
        ...Object.keys(get().roomEntries),
        ...pendingRoomRequests.keys(),
      ]);
      const affectedAccountIds = new Set<string>([
        ...Object.keys(get().accountEntries),
        ...pendingAccountRequests.keys(),
      ]);
      invalidateRoomKeys(Array.from(affectedRoomKeys));
      invalidateAccountKeys(Array.from(affectedAccountIds));
    },

    clearClient: (clientId) => {
      bumpClientEpoch(clientId);
      const prefix = `${clientId}\u0000`;
      for (const key of pendingRoomRequests.keys()) {
        if (key.startsWith(prefix)) pendingRoomRequests.delete(key);
      }
      pendingAccountRequests.delete(clientId);
      set((state) => {
        let roomsChanged = false;
        const nextRoomEntries = { ...state.roomEntries };
        for (const key of Object.keys(nextRoomEntries)) {
          if (key.startsWith(prefix)) {
            delete nextRoomEntries[key];
            roomEntryRecency.delete(key);
            roomsChanged = true;
          }
        }
        const accountsChanged = clientId in state.accountEntries;
        if (!roomsChanged && !accountsChanged) return state;
        const nextAccountEntries = { ...state.accountEntries };
        delete nextAccountEntries[clientId];
        return {
          roomEntries: nextRoomEntries,
          accountEntries: nextAccountEntries,
        };
      });
    },

    reset: () => {
      globalEpoch += 1;
      clientEpochs.clear();
      roomEntryRecency.clear();
      pendingRoomRequests.clear();
      pendingAccountRequests.clear();
      set({ roomEntries: {}, accountEntries: {} });
    },
  };
});

export function invalidateEmoticonsForChange(
  clientId: string,
  roomId: string | null,
  spaceChildRoomIds?: ReadonlySet<string>,
): void {
  useEmoticonPacksStore
    .getState()
    .invalidateForEmoticonsChanged(clientId, roomId, spaceChildRoomIds);
}

export function invalidateSpaceEmoticons(clientId: string, spaceId: string): void {
  useEmoticonPacksStore
    .getState()
    .invalidateForSpaceTopologyChanged(clientId, spaceId);
}

export function invalidateEmoticonPacksForClient(clientId: string): void {
  useEmoticonPacksStore.getState().invalidateClient(clientId);
}

export function clearEmoticonPacksForClient(clientId: string): void {
  useEmoticonPacksStore.getState().clearClient(clientId);
}

export function resetEmoticonPacksCache(): void {
  useEmoticonPacksStore.getState().reset();
}

registerEmoticonPacksInvalidator(() => {
  useEmoticonPacksStore.getState().invalidateAll();
});

registerActiveWorkspaceResetter("emoticon-packs", resetEmoticonPacksCache);
