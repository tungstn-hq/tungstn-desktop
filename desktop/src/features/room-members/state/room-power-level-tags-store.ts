import { create } from "zustand";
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
  metaFailed: boolean;
  membersFailed: boolean;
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
export const MAX_INACTIVE_ROOM_ENTRIES = 256;
export const MAX_INACTIVE_MEMBER_LIST_ROOMS = 6;
export const MAX_INACTIVE_MEMBER_ROWS = 10_000;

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
const clientEpochs = new Map<string, number>();
const inFlightRequestCounts = new Map<string, number>();
const entryRecency = new Set<string>();
const memberEntryRecency = new Set<string>();

let globalEpoch = 0;
let nextKeyEpoch = 0;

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
    metaFailed: false,
    membersFailed: false,
  };
}

function touchEntry(key: string): void {
  entryRecency.delete(key);
  entryRecency.add(key);
}

function touchMemberEntry(key: string): void {
  memberEntryRecency.delete(key);
  memberEntryRecency.add(key);
}

function hasRetainedMembers(entry: RoomPowerLevelTagsEntry): boolean {
  return entry.hasMembers || entry.members.length > 0;
}

function isEntryProtected(key: string, preserveKey?: string): boolean {
  return (
    key === preserveKey
    || activeConsumers.has(key)
    || pendingMetaRequests.has(key)
    || pendingMembersRequests.has(key)
    || refreshTimers.has(key)
  );
}

function isMembersProtected(key: string, preserveKey?: string): boolean {
  return (
    key === preserveKey
    || (activeConsumers.get(key)?.membersCount ?? 0) > 0
    || pendingMembersRequests.has(key)
  );
}

function evictOverflowInactiveEntries(
  entries: Record<string, RoomPowerLevelTagsEntry>,
  preserveKey?: string,
): Record<string, RoomPowerLevelTagsEntry> {
  let inactiveCount = 0;
  for (const key of Object.keys(entries)) {
    if (!isEntryProtected(key, preserveKey)) {
      inactiveCount += 1;
    }
  }
  if (inactiveCount <= MAX_INACTIVE_ROOM_ENTRIES) {
    return entries;
  }

  const nextEntries = { ...entries };
  let toEvict = inactiveCount - MAX_INACTIVE_ROOM_ENTRIES;
  for (const key of Array.from(entryRecency)) {
    if (toEvict <= 0) break;
    if (!(key in nextEntries)) {
      entryRecency.delete(key);
      continue;
    }
    if (isEntryProtected(key, preserveKey)) continue;
    delete nextEntries[key];
    entryRecency.delete(key);
    memberEntryRecency.delete(key);
    if ((inFlightRequestCounts.get(key) ?? 0) === 0) {
      keyEpochs.delete(key);
    }
    toEvict -= 1;
  }

  if (toEvict > 0) {
    for (const key of Object.keys(nextEntries)) {
      if (toEvict <= 0) break;
      if (isEntryProtected(key, preserveKey)) continue;
      delete nextEntries[key];
      entryRecency.delete(key);
      memberEntryRecency.delete(key);
      if ((inFlightRequestCounts.get(key) ?? 0) === 0) {
        keyEpochs.delete(key);
      }
      toEvict -= 1;
    }
  }

  return nextEntries;
}

function evictOverflowInactiveMembers(
  entries: Record<string, RoomPowerLevelTagsEntry>,
  preserveKey?: string,
): Record<string, RoomPowerLevelTagsEntry> {
  let inactiveMemberRooms = 0;
  let inactiveMemberRows = 0;
  for (const [key, entry] of Object.entries(entries)) {
    if (!isMembersProtected(key, preserveKey) && hasRetainedMembers(entry)) {
      inactiveMemberRooms += 1;
      inactiveMemberRows += entry.members.length;
    }
  }
  if (
    inactiveMemberRooms <= MAX_INACTIVE_MEMBER_LIST_ROOMS
    && inactiveMemberRows <= MAX_INACTIVE_MEMBER_ROWS
  ) {
    return entries;
  }

  const nextEntries = { ...entries };
  const clearEntryMembers = (key: string): void => {
    const entry = nextEntries[key];
    if (!entry || !hasRetainedMembers(entry)) {
      memberEntryRecency.delete(key);
      return;
    }
    inactiveMemberRooms -= 1;
    inactiveMemberRows -= entry.members.length;
    nextEntries[key] = {
      ...entry,
      members: EMPTY_MEMBERS,
      hasMembers: false,
      loadingMembers: false,
      membersFailed: false,
    };
    memberEntryRecency.delete(key);
  };

  for (const key of Array.from(memberEntryRecency)) {
    if (
      inactiveMemberRooms <= MAX_INACTIVE_MEMBER_LIST_ROOMS
      && inactiveMemberRows <= MAX_INACTIVE_MEMBER_ROWS
    ) {
      break;
    }
    if (!(key in nextEntries)) {
      memberEntryRecency.delete(key);
      continue;
    }
    if (isMembersProtected(key, preserveKey)) continue;
    clearEntryMembers(key);
  }

  if (
    inactiveMemberRooms > MAX_INACTIVE_MEMBER_LIST_ROOMS
    || inactiveMemberRows > MAX_INACTIVE_MEMBER_ROWS
  ) {
    for (const key of Object.keys(nextEntries)) {
      if (
        inactiveMemberRooms <= MAX_INACTIVE_MEMBER_LIST_ROOMS
        && inactiveMemberRows <= MAX_INACTIVE_MEMBER_ROWS
      ) {
        break;
      }
      if (isMembersProtected(key, preserveKey)) continue;
      const entry = nextEntries[key];
      if (!entry || !hasRetainedMembers(entry)) continue;
      clearEntryMembers(key);
    }
  }

  return nextEntries;
}

function pruneInactiveEntriesInStore(): void {
  useRoomPowerLevelTagsStore.setState((state) => {
    const pruned = evictOverflowInactiveEntries(state.entries);
    return pruned === state.entries ? state : { entries: pruned };
  });
}

function pruneInactiveMembersInStore(): void {
  useRoomPowerLevelTagsStore.setState((state) => {
    const pruned = evictOverflowInactiveMembers(state.entries);
    return pruned === state.entries ? state : { entries: pruned };
  });
}

function currentClientEpoch(clientId: string): number {
  return clientEpochs.get(clientId) ?? 0;
}

function bumpClientEpoch(clientId: string): void {
  clientEpochs.set(clientId, currentClientEpoch(clientId) + 1);
}

function currentKeyEpoch(key: string): number {
  return keyEpochs.get(key) ?? 0;
}

function incrementInFlightRequest(key: string): void {
  inFlightRequestCounts.set(key, (inFlightRequestCounts.get(key) ?? 0) + 1);
}

function decrementInFlightRequest(key: string): void {
  const current = inFlightRequestCounts.get(key) ?? 0;
  if (current <= 1) {
    inFlightRequestCounts.delete(key);
    keyEpochs.delete(key);
  } else {
    inFlightRequestCounts.set(key, current - 1);
  }
}

function bumpKeyEpochIfInFlight(key: string): void {
  if ((inFlightRequestCounts.get(key) ?? 0) > 0) {
    nextKeyEpoch += 1;
    keyEpochs.set(key, nextKeyEpoch);
  } else {
    keyEpochs.delete(key);
  }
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
  touchEntry(key);
  if (options.includeMembers) {
    touchMemberEntry(key);
  }

  // Clear transient failure flags once on fresh consumer mount so remounting
  // or revisiting a room retries cleanly without looping on loading transitions.
  useRoomPowerLevelTagsStore.setState((state) => {
    const entry = state.entries[key];
    if (!entry) return state;
    const clearMetaFailed = entry.metaFailed && !entry.hasMeta;
    const clearMembersFailed = options.includeMembers && entry.membersFailed && !entry.hasMembers;
    if (!clearMetaFailed && !clearMembersFailed) return state;
    return {
      entries: {
        ...state.entries,
        [key]: {
          ...entry,
          metaFailed: clearMetaFailed ? false : entry.metaFailed,
          membersFailed: clearMembersFailed ? false : entry.membersFailed,
        },
      },
    };
  });

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const record = activeConsumers.get(key);
    if (record) {
      record.metaCount = Math.max(0, record.metaCount - 1);
      let membersBecameInactive = false;
      if (options.includeMembers) {
        const previousMembersCount = record.membersCount;
        record.membersCount = Math.max(0, record.membersCount - 1);
        membersBecameInactive = previousMembersCount > 0 && record.membersCount === 0;
      }
      if (membersBecameInactive) {
        const entry = useRoomPowerLevelTagsStore.getState().entries[key];
        if (entry && hasRetainedMembers(entry)) {
          touchMemberEntry(key);
        }
      }
      if (record.metaCount === 0) {
        activeConsumers.delete(key);
        clearRefreshTimer(key);
        touchEntry(key);
        useRoomPowerLevelTagsStore.setState((state) => {
          const afterEntries = evictOverflowInactiveEntries(state.entries);
          const afterMembers = membersBecameInactive
            ? evictOverflowInactiveMembers(afterEntries)
            : afterEntries;
          return afterMembers === state.entries ? state : { entries: afterMembers };
        });
      } else if (membersBecameInactive) {
        pruneInactiveMembersInStore();
      }
    }
  };
}

function scheduleDebouncedRefresh(key: string): void {
  clearRefreshTimer(key);
  const capturedGlobalEpoch = globalEpoch;
  const consumer = activeConsumers.get(key);
  const capturedClientEpoch = consumer ? currentClientEpoch(consumer.clientId) : 0;
  const timer = setTimeout(() => {
    refreshTimers.delete(key);
    if (capturedGlobalEpoch !== globalEpoch) return;
    const current = activeConsumers.get(key);
    if (!current || capturedClientEpoch !== currentClientEpoch(current.clientId)) return;

    const includeMembers = current.membersCount > 0;
    if (!includeMembers) {
      // Drop stale members cache without firing an eager getRoomMembers IPC
      // when no member-list consumer is mounted.
      pendingMembersRequests.delete(key);
      memberEntryRecency.delete(key);
      useRoomPowerLevelTagsStore.setState((state) => {
        const entry = state.entries[key];
        if (
          !entry
          || (
            !entry.hasMembers
            && !entry.membersFailed
            && !entry.loadingMembers
            && entry.members.length === 0
          )
        ) {
          return state;
        }
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...entry,
              hasMembers: false,
              loadingMembers: false,
              membersFailed: false,
              members: EMPTY_MEMBERS,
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
}

export const useRoomPowerLevelTagsStore = create<RoomPowerLevelTagsStoreState>((set, get) => {
  const fetchMeta = (clientId: string, roomId: string, force: boolean): Promise<void> => {
    const key = roomPowerLevelTagsKey(clientId, roomId);
    const existing = get().entries[key];
    if (!force && existing?.hasMeta) {
      touchEntry(key);
      return Promise.resolve();
    }
    if (!force && existing?.metaFailed) {
      return Promise.resolve();
    }
    if (!force) {
      const inFlight = pendingMetaRequests.get(key);
      if (inFlight) return inFlight;
    }

    const requestGlobalEpoch = globalEpoch;
    const requestClientEpoch = currentClientEpoch(clientId);
    const requestKeyEpoch = currentKeyEpoch(key);

    touchEntry(key);
    set((state) => {
      const base = state.entries[key] ?? createInitialEntry(clientId, roomId);
      if (base.loadingMeta && !base.metaFailed && key in state.entries) return state;
      return {
        entries: evictOverflowInactiveEntries(
          {
            ...state.entries,
            [key]: { ...base, loadingMeta: true, metaFailed: false },
          },
          key,
        ),
      };
    });

    const fetchLevels = readBridgeFn(roomBridge, "getRoomPowerLevels");
    const fetchTags = readBridgeFn(roomBridge, "getRoomPowerLevelTags");

    incrementInFlightRequest(key);
    let levelsPromise: Promise<RoomPowerLevelState | null>;
    let tagsPromise: Promise<RoomPowerLevelTags>;
    try {
      levelsPromise = fetchLevels ? fetchLevels(clientId, roomId) : Promise.resolve(null);
      tagsPromise = fetchTags ? fetchTags(clientId, roomId) : Promise.resolve(EMPTY_TAGS);
    } catch (error) {
      decrementInFlightRequest(key);
      throw error;
    }

    const promise = Promise.allSettled([levelsPromise, tagsPromise])
      .then(([levelsResult, tagsResult]) => {
        if (
          requestGlobalEpoch !== globalEpoch
          || requestClientEpoch !== currentClientEpoch(clientId)
          || requestKeyEpoch !== currentKeyEpoch(key)
        ) {
          return;
        }
        if (pendingMetaRequests.get(key) !== promise) {
          return;
        }
        touchEntry(key);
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
          const nextHasMeta = base.hasMeta || metaSucceeded;
          return {
            entries: evictOverflowInactiveEntries(
              {
                ...state.entries,
                [key]: {
                  ...base,
                  powerLevels: nextPowerLevels,
                  rawTags: nextRawTags,
                  hasMeta: nextHasMeta,
                  loadingMeta: false,
                  metaFailed: !metaSucceeded && !nextHasMeta,
                },
              },
              key,
            ),
          };
        });
      })
      .finally(() => {
        if (requestGlobalEpoch === globalEpoch) {
          decrementInFlightRequest(key);
        }
        if (pendingMetaRequests.get(key) === promise) {
          pendingMetaRequests.delete(key);
          if (!isEntryProtected(key)) {
            pruneInactiveEntriesInStore();
          }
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
      touchEntry(key);
      touchMemberEntry(key);
      return Promise.resolve();
    }
    if (!force && existing?.membersFailed) {
      return Promise.resolve();
    }
    if (!force) {
      const inFlight = pendingMembersRequests.get(key);
      if (inFlight) return inFlight;
    }

    const requestGlobalEpoch = globalEpoch;
    const requestClientEpoch = currentClientEpoch(clientId);
    const requestKeyEpoch = currentKeyEpoch(key);

    touchEntry(key);
    set((state) => {
      const base = state.entries[key] ?? createInitialEntry(clientId, roomId);
      if (base.loadingMembers && !base.membersFailed && key in state.entries) return state;
      return {
        entries: evictOverflowInactiveEntries(
          {
            ...state.entries,
            [key]: { ...base, loadingMembers: true, membersFailed: false },
          },
          key,
        ),
      };
    });

    const fetchMembers = kind === "space"
      ? readBridgeFn(spaceBridge, "getSpaceMembers")
      : readBridgeFn(roomBridge, "getRoomMembers");

    incrementInFlightRequest(key);
    let membersPromise: Promise<MemberInfo[]>;
    try {
      membersPromise = fetchMembers ? fetchMembers(clientId, roomId) : Promise.resolve(EMPTY_MEMBERS);
    } catch (error) {
      decrementInFlightRequest(key);
      throw error;
    }

    const promise = Promise.allSettled([membersPromise])
      .then(([membersResult]) => {
        if (
          requestGlobalEpoch !== globalEpoch
          || requestClientEpoch !== currentClientEpoch(clientId)
          || requestKeyEpoch !== currentKeyEpoch(key)
        ) {
          return;
        }
        if (pendingMembersRequests.get(key) !== promise) {
          return;
        }
        touchEntry(key);
        set((state) => {
          const base = state.entries[key] ?? createInitialEntry(clientId, roomId);
          const nextMembers =
            membersResult.status === "fulfilled" && Array.isArray(membersResult.value)
              ? membersResult.value
              : base.members;
          const membersSucceeded = membersResult.status === "fulfilled";
          const nextHasMembers = base.hasMembers || membersSucceeded;
          if (nextHasMembers || nextMembers.length > 0) {
            touchMemberEntry(key);
          } else {
            memberEntryRecency.delete(key);
          }
          const nextEntries = evictOverflowInactiveEntries(
            {
              ...state.entries,
              [key]: {
                ...base,
                members: nextMembers,
                hasMembers: nextHasMembers,
                loadingMembers: false,
                membersFailed: !membersSucceeded && !nextHasMembers,
              },
            },
            key,
          );
          return {
            entries: evictOverflowInactiveMembers(nextEntries, key),
          };
        });
      })
      .finally(() => {
        if (requestGlobalEpoch === globalEpoch) {
          decrementInFlightRequest(key);
        }
        if (pendingMembersRequests.get(key) === promise) {
          pendingMembersRequests.delete(key);
          const shouldPruneEntries = !isEntryProtected(key);
          const shouldPruneMembers = !isMembersProtected(key);
          if (shouldPruneEntries || shouldPruneMembers) {
            useRoomPowerLevelTagsStore.setState((state) => {
              const afterEntries = shouldPruneEntries
                ? evictOverflowInactiveEntries(state.entries)
                : state.entries;
              const afterMembers = shouldPruneMembers
                ? evictOverflowInactiveMembers(afterEntries)
                : afterEntries;
              return afterMembers === state.entries ? state : { entries: afterMembers };
            });
          }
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
      if (activeConsumers.has(key)) {
        scheduleDebouncedRefresh(key);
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
          bumpKeyEpochIfInFlight(key);
          pendingMetaRequests.delete(key);
          pendingMembersRequests.delete(key);
          clearRefreshTimer(key);
          entryRecency.delete(key);
          memberEntryRecency.delete(key);
        }
        set((state) => {
          const nextEntries = { ...state.entries };
          for (const key of inactiveKeys) {
            delete nextEntries[key];
          }
          return { entries: nextEntries };
        });
      }
      for (const key of activeConsumers.keys()) {
        scheduleDebouncedRefresh(key);
      }
    },

    invalidateRoom: (clientId, roomId) => {
      const key = roomPowerLevelTagsKey(clientId, roomId);
      bumpKeyEpochIfInFlight(key);
      pendingMetaRequests.delete(key);
      pendingMembersRequests.delete(key);
      clearRefreshTimer(key);
      entryRecency.delete(key);
      memberEntryRecency.delete(key);
      set((state) => {
        if (!(key in state.entries)) return state;
        const { [key]: _removed, ...entries } = state.entries;
        return { entries };
      });
    },

    clearClient: (clientId) => {
      bumpClientEpoch(clientId);
      const prefix = `${clientId}\u0000`;
      for (const key of pendingMetaRequests.keys()) {
        if (key.startsWith(prefix)) pendingMetaRequests.delete(key);
      }
      for (const key of pendingMembersRequests.keys()) {
        if (key.startsWith(prefix)) pendingMembersRequests.delete(key);
      }
      for (const key of refreshTimers.keys()) {
        if (key.startsWith(prefix)) clearRefreshTimer(key);
      }
      for (const key of keyEpochs.keys()) {
        if (key.startsWith(prefix)) keyEpochs.delete(key);
      }
      for (const key of entryRecency) {
        if (key.startsWith(prefix)) entryRecency.delete(key);
      }
      for (const key of memberEntryRecency) {
        if (key.startsWith(prefix)) memberEntryRecency.delete(key);
      }
      const keysToRemove: string[] = [];
      for (const key of Object.keys(get().entries)) {
        if (key.startsWith(prefix)) keysToRemove.push(key);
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
      clientEpochs.clear();
      keyEpochs.clear();
      inFlightRequestCounts.clear();
      entryRecency.clear();
      memberEntryRecency.clear();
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

export function getRoomPowerLevelTagsKeyEpochCountForTests(): number {
  return keyEpochs.size;
}

registerActiveWorkspaceResetter("room-power-level-tags", resetRoomPowerLevelTagsCache);
