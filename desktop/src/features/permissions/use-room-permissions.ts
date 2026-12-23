import { useEffect } from "react";
import type { RoomPermissionsEntry } from "./room-permissions-store";
import { roomPermissionsKey, useRoomPermissionsStore } from "./room-permissions-store";

export type UseRoomPermissionsResult =
    | { status: "idle" }
    | RoomPermissionsEntry;

export function useRoomPermissions(
    clientId: string | null | undefined,
    roomId: string | null | undefined,
    options?: { enabled?: boolean; refreshKey?: unknown },
): UseRoomPermissionsResult {
    const enabled = options?.enabled ?? true;
    const key = enabled && clientId && roomId ? roomPermissionsKey(clientId, roomId) : null;
    const entry = useRoomPermissionsStore((state) => (key ? state.entries[key] : undefined));
    const fetchRoomPermissions = useRoomPermissionsStore((state) => state.fetchRoomPermissions);

    const missing = !entry;
    useEffect(() => {
        if (!enabled || !clientId || !roomId) return;
        void fetchRoomPermissions(clientId, roomId);
    }, [clientId, enabled, fetchRoomPermissions, options?.refreshKey, roomId, missing]);

    if (!key) return { status: "idle" };
    return entry ?? { status: "loading" };
}
