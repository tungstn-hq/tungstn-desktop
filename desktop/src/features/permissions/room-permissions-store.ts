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

const pendingRequests = new Map<string, PendingPermissionRequest>();
const keyClientIds = new Map<string, string>();
const clientGenerations = new Map<string, number>();
let globalEpoch = 0;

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
        if (!options?.force && existing?.status === "ready") return existing;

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
            set((state) => ({
                entries: {
                    ...state.entries,
                    [key]: { status: "loading" },
                },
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
            set((state) => ({
                entries: {
                    ...state.entries,
                    [key]: entry,
                },
            }));
            return entry;
        } catch (error) {
            if (isFenced()) return { status: "loading" };
            const entry: RoomPermissionsEntry = { status: "error", error: toError(error) };
            if (pendingRequests.get(key) !== pending) return await resolveSuperseded();
            keyClientIds.set(key, clientId);
            set((state) => ({
                entries: {
                    ...state.entries,
                    [key]: entry,
                },
            }));
            return entry;
        } finally {
            if (pendingRequests.get(key) === pending) {
                pendingRequests.delete(key);
            }
        }
    },

    invalidateRoomPermissions: (clientId, roomId) => {
        const key = roomPermissionsKey(clientId, roomId);
        pendingRequests.delete(key);
        keyClientIds.delete(key);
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
                    changed = true;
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
    return useRoomPermissionsStore.getState().entries[roomPermissionsKey(clientId, roomId)];
}

export function fetchRoomPermissions(
    clientId: string,
    roomId: string,
    options?: { force?: boolean },
): Promise<RoomPermissionsEntry> {
    return useRoomPermissionsStore.getState().fetchRoomPermissions(clientId, roomId, options);
}

registerActiveWorkspaceResetter("room-permissions", resetRoomPermissionsCache);
