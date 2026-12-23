import { create } from "zustand";
import { getRoomPermissions } from "@/core/bridge/rooms";
import type { Permissions } from "@/core/types";

export type RoomPermissionsEntry =
    | { status: "loading" }
    | { status: "ready"; value: Permissions }
    | { status: "error"; error: Error };

interface RoomPermissionsState {
    entries: Record<string, RoomPermissionsEntry>;
    fetchRoomPermissions: (clientId: string, roomId: string, options?: { force?: boolean }) => Promise<RoomPermissionsEntry>;
    invalidateRoomPermissions: (clientId: string, roomId: string) => void;
    resetRoomPermissions: () => void;
}

const pendingRequests = new Map<string, Promise<Permissions>>();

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

        let request = options?.force ? undefined : pendingRequests.get(key);
        if (!request) {
            request = getRoomPermissions(clientId, roomId);
            pendingRequests.set(key, request);
        }

        set((state) => ({
            entries: {
                ...state.entries,
                [key]: { status: "loading" },
            },
        }));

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
            const value = await request;
            const entry: RoomPermissionsEntry = { status: "ready", value };
            if (pendingRequests.get(key) !== request) return await resolveSuperseded();
            set((state) => ({
                entries: {
                    ...state.entries,
                    [key]: entry,
                },
            }));
            return entry;
        } catch (error) {
            const entry: RoomPermissionsEntry = { status: "error", error: toError(error) };
            if (pendingRequests.get(key) !== request) return await resolveSuperseded();
            set((state) => ({
                entries: {
                    ...state.entries,
                    [key]: entry,
                },
            }));
            return entry;
        } finally {
            if (pendingRequests.get(key) === request) {
                pendingRequests.delete(key);
            }
        }
    },

    invalidateRoomPermissions: (clientId, roomId) => {
        const key = roomPermissionsKey(clientId, roomId);
        pendingRequests.delete(key);
        set((state) => {
            if (!(key in state.entries)) return state;
            const { [key]: _removed, ...entries } = state.entries;
            return { entries };
        });
    },

    resetRoomPermissions: () => {
        pendingRequests.clear();
        set({ entries: {} });
    },
}));

export function resetRoomPermissionsCache(): void {
    useRoomPermissionsStore.getState().resetRoomPermissions();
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
