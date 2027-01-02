import { create } from "zustand";
import { getRoomPermissions } from "@/core/bridge/rooms";
import type { Permissions } from "@/core/types";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";

export type RoomPermissionsEntry =
    | { status: "loading" }
    | { status: "ready"; value: Permissions }
    | { status: "error"; error: Error };

interface PendingPermissionRequest {
    promise: Promise<Permissions>;
    clientId: string;
}

interface RoomPermissionsState {
    entries: Record<string, RoomPermissionsEntry>;
    fetchRoomPermissions: (clientId: string, roomId: string, options?: { force?: boolean }) => Promise<RoomPermissionsEntry>;
    invalidateRoomPermissions: (clientId: string, roomId: string) => void;
    clearClient: (clientId: string) => void;
    resetRoomPermissions: () => void;
}

export const MAX_CACHED_ROOM_PERMISSIONS = 256;

const pendingRequests = new Map<string, PendingPermissionRequest>();
const keyClientIds = new Map<string, string>();
const clientGenerations = new Map<string, number>();
const entryRecency = new Set<string>();
let globalEpoch = 0;

function touchEntry(key: string): void {
    entryRecency.delete(key);
    entryRecency.add(key);
}

function isEntryProtected(key: string, preserveKey?: string): boolean {
    return key === preserveKey || pendingRequests.has(key);
}

function evictOverflowEntries(
    entries: Record<string, RoomPermissionsEntry>,
    preserveKey?: string,
): Record<string, RoomPermissionsEntry> {
    const keys = Object.keys(entries);
    if (keys.length <= MAX_CACHED_ROOM_PERMISSIONS) {
        return entries;
    }

    const nextEntries = { ...entries };
    let remaining = keys.length;

    for (const key of Array.from(entryRecency)) {
        if (remaining <= MAX_CACHED_ROOM_PERMISSIONS) break;
        if (!(key in nextEntries)) {
            entryRecency.delete(key);
            continue;
        }
        if (isEntryProtected(key, preserveKey)) continue;
        delete nextEntries[key];
        entryRecency.delete(key);
        keyClientIds.delete(key);
        remaining -= 1;
    }

    if (remaining > MAX_CACHED_ROOM_PERMISSIONS) {
        for (const key of Object.keys(nextEntries)) {
            if (remaining <= MAX_CACHED_ROOM_PERMISSIONS) break;
            if (isEntryProtected(key, preserveKey)) continue;
            delete nextEntries[key];
            entryRecency.delete(key);
            keyClientIds.delete(key);
            remaining -= 1;
        }
    }

    return remaining === keys.length ? entries : nextEntries;
}

function pruneOverflowEntriesInStore(): void {
    useRoomPermissionsStore.setState((state) => {
        const pruned = evictOverflowEntries(state.entries);
        return pruned === state.entries ? state : { entries: pruned };
    });
}

function currentClientGeneration(clientId: string): number {
    return clientGenerations.get(clientId) ?? 0;
}

function bumpClientGeneration(clientId: string): void {
    clientGenerations.set(clientId, currentClientGeneration(clientId) + 1);
}

function keyBelongsToClient(key: string, clientId: string): boolean {
    const trackedClientId = keyClientIds.get(key);
    if (trackedClientId !== undefined) {
        return trackedClientId === clientId;
    }
    return key.startsWith(`${clientId}:`);
}

export function roomPermissionsKey(clientId: string, roomId: string): string {
    return `${clientId}:${roomId}`;
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

export const useRoomPermissionsStore = create<RoomPermissionsState>((set, get) => ({
    entries: {},

    fetchRoomPermissions: async (clientId, roomId, options) => {
        const key = roomPermissionsKey(clientId, roomId);
        const existing = get().entries[key];
        if (!options?.force && existing?.status === "ready") {
            touchEntry(key);
            return existing;
        }

        const requestGlobalEpoch = globalEpoch;
        const requestClientGeneration = currentClientGeneration(clientId);
        const isFenced = (): boolean =>
            globalEpoch !== requestGlobalEpoch
            || currentClientGeneration(clientId) !== requestClientGeneration;

        let pending = options?.force ? undefined : pendingRequests.get(key);
        if (!pending) {
            pending = { promise: getRoomPermissions(clientId, roomId), clientId };
            pendingRequests.set(key, pending);
            keyClientIds.set(key, clientId);
            touchEntry(key);
            set((state) => ({
                entries: evictOverflowEntries(
                    {
                        ...state.entries,
                        [key]: { status: "loading" },
                    },
                    key,
                ),
            }));
        }

        const resolveSuperseded = (): Promise<RoomPermissionsEntry> | RoomPermissionsEntry => {
            const currentEntry = get().entries[key];
            if (currentEntry?.status === "ready" || currentEntry?.status === "error") {
                return currentEntry;
            }
            if (pendingRequests.has(key)) {
                return get().fetchRoomPermissions(clientId, roomId);
            }
            return { status: "loading" };
        };

        try {
            const value = await pending.promise;
            if (isFenced()) return { status: "loading" };
            const entry: RoomPermissionsEntry = { status: "ready", value };
            if (pendingRequests.get(key) !== pending) return await resolveSuperseded();
            keyClientIds.set(key, clientId);
            touchEntry(key);
            set((state) => ({
                entries: evictOverflowEntries(
                    {
                        ...state.entries,
                        [key]: entry,
                    },
                    key,
                ),
            }));
            return entry;
        } catch (error) {
            if (isFenced()) return { status: "loading" };
            const entry: RoomPermissionsEntry = { status: "error", error: toError(error) };
            if (pendingRequests.get(key) !== pending) return await resolveSuperseded();
            keyClientIds.set(key, clientId);
            touchEntry(key);
            set((state) => ({
                entries: evictOverflowEntries(
                    {
                        ...state.entries,
                        [key]: entry,
                    },
                    key,
                ),
            }));
            return entry;
        } finally {
            if (pendingRequests.get(key) === pending) {
                pendingRequests.delete(key);
                if (Object.keys(get().entries).length > MAX_CACHED_ROOM_PERMISSIONS) {
                    pruneOverflowEntriesInStore();
                }
            }
        }
    },

    invalidateRoomPermissions: (clientId, roomId) => {
        const key = roomPermissionsKey(clientId, roomId);
        pendingRequests.delete(key);
        keyClientIds.delete(key);
        entryRecency.delete(key);
        set((state) => {
            if (!(key in state.entries)) return state;
            const { [key]: _removed, ...entries } = state.entries;
            return { entries };
        });
    },

    clearClient: (clientId) => {
        bumpClientGeneration(clientId);
        for (const [key, pending] of pendingRequests.entries()) {
            if (pending.clientId === clientId) {
                pendingRequests.delete(key);
            }
        }
        set((state) => {
            let changed = false;
            const nextEntries = { ...state.entries };
            for (const key of Object.keys(nextEntries)) {
                if (keyBelongsToClient(key, clientId)) {
                    delete nextEntries[key];
                    keyClientIds.delete(key);
                    entryRecency.delete(key);
                    changed = true;
                }
            }
            for (const [key, trackedClientId] of keyClientIds.entries()) {
                if (trackedClientId === clientId) {
                    keyClientIds.delete(key);
                    entryRecency.delete(key);
                }
            }
            for (const key of entryRecency) {
                if (keyBelongsToClient(key, clientId)) {
                    entryRecency.delete(key);
                }
            }
            return changed ? { entries: nextEntries } : state;
        });
    },

    resetRoomPermissions: () => {
        globalEpoch += 1;
        clientGenerations.clear();
        pendingRequests.clear();
        keyClientIds.clear();
        entryRecency.clear();
        set({ entries: {} });
    },
}));

export function resetRoomPermissionsCache(): void {
    useRoomPermissionsStore.getState().resetRoomPermissions();
}

export function clearRoomPermissionsForClient(clientId: string): void {
    useRoomPermissionsStore.getState().clearClient(clientId);
}

export function refreshRoomPermissions(clientId: string, roomId: string) {
    return useRoomPermissionsStore.getState().fetchRoomPermissions(clientId, roomId, { force: true });
}

export function invalidateRoomPermissionsCache(clientId: string, roomId: string): void {
    useRoomPermissionsStore.getState().invalidateRoomPermissions(clientId, roomId);
}

export function getCachedRoomPermissions(
    clientId: string,
    roomId: string,
): RoomPermissionsEntry | undefined {
    const key = roomPermissionsKey(clientId, roomId);
    const entry = useRoomPermissionsStore.getState().entries[key];
    if (entry) {
        touchEntry(key);
    }
    return entry;
}

export function fetchRoomPermissions(
    clientId: string,
    roomId: string,
    options?: { force?: boolean },
): Promise<RoomPermissionsEntry> {
    return useRoomPermissionsStore.getState().fetchRoomPermissions(clientId, roomId, options);
}

export function getRoomPermissionsTrackedClientKeyCountForTests(): number {
    return keyClientIds.size;
}

registerActiveWorkspaceResetter("room-permissions", resetRoomPermissionsCache);
