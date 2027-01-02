import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Permissions } from "@/core/types";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import {
    MAX_CACHED_ROOM_PERMISSIONS,
    getCachedRoomPermissions,
    getRoomPermissionsTrackedClientKeyCountForTests,
    refreshRoomPermissions,
    resetRoomPermissionsCache,
    roomPermissionsKey,
    useRoomPermissionsStore,
} from "./room-permissions-store";

const bridgeMocks = vi.hoisted(() => ({
    getRoomPermissions: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async () => {
    const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
        "@/core/bridge/rooms",
    );
    return {
        ...actual,
        getRoomPermissions: (clientId: string, roomId: string) =>
            bridgeMocks.getRoomPermissions(clientId, roomId),
    };
});

const permissions: Permissions = {
    can_send_message: true,
    can_edit_name: true,
    can_edit_avatar: true,
    can_edit_topic: true,
    can_kick: true,
    can_ban: true,
    can_invite: true,
    can_change_roles: true,
    can_enable_e2ee: true,
    can_change_visibility: true,
    can_redact_others: true,
    can_edit_emoticons: true,
    can_edit_children: true,
    can_upgrade_room: true,
    can_join_voice: true,
};

describe("room permissions store", () => {
    beforeEach(() => {
        bridgeMocks.getRoomPermissions.mockReset();
        resetRoomPermissionsCache();
    });

    afterEach(() => {
        resetRoomPermissionsCache();
    });

    it("fetches and caches permissions by client and room", async () => {
        bridgeMocks.getRoomPermissions.mockResolvedValue(permissions);

        const first = await useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!room:example.com");
        const second = await useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!room:example.com");

        expect(first).toEqual({ status: "ready", value: permissions });
        expect(second).toEqual({ status: "ready", value: permissions });
        expect(bridgeMocks.getRoomPermissions).toHaveBeenCalledTimes(1);
    });

    it("deduplicates concurrent permission requests", async () => {
        let resolvePermissions: (value: Permissions) => void = () => {};
        bridgeMocks.getRoomPermissions.mockImplementation(() =>
            new Promise<Permissions>((resolve) => {
                resolvePermissions = resolve;
            }),
        );

        const first = useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!room:example.com");
        const second = useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!room:example.com");

        expect(bridgeMocks.getRoomPermissions).toHaveBeenCalledTimes(1);
        resolvePermissions(permissions);

        await expect(first).resolves.toEqual({ status: "ready", value: permissions });
        await expect(second).resolves.toEqual({ status: "ready", value: permissions });
    });

    it("keeps a new permission decision when an invalidated request finishes late", async () => {
        let finish!: (value: Permissions) => void;
        bridgeMocks.getRoomPermissions.mockImplementationOnce(() => new Promise<Permissions>((resolve) => { finish = resolve; }));
        const store = useRoomPermissionsStore.getState();
        const old = store.fetchRoomPermissions("client", "room");
        store.invalidateRoomPermissions("client", "room");
        const restricted = { ...permissions, can_send_message: false, can_react: false };
        bridgeMocks.getRoomPermissions.mockResolvedValueOnce(restricted);
        await store.fetchRoomPermissions("client", "room");
        finish(permissions);
        await old;
        expect(useRoomPermissionsStore.getState().entries["client:room"]).toEqual({ status: "ready", value: restricted });
    });

    it("stores failed permission reads as error states", async () => {
        bridgeMocks.getRoomPermissions.mockRejectedValue(new Error("denied"));

        const result = await useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!room:example.com");

        expect(result.status).toBe("error");
        expect(useRoomPermissionsStore.getState().entries["client-1:!room:example.com"]?.status).toBe("error");
    });

    it("can invalidate cached permissions", async () => {
        bridgeMocks.getRoomPermissions.mockResolvedValue(permissions);

        await useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!room:example.com");
        useRoomPermissionsStore.getState().invalidateRoomPermissions("client-1", "!room:example.com");

        expect(useRoomPermissionsStore.getState().entries["client-1:!room:example.com"]).toBeUndefined();
    });

    it("supersedes an in-flight permission fetch when forced to refresh", async () => {
        let resolveStale!: (value: Permissions) => void;
        bridgeMocks.getRoomPermissions.mockImplementationOnce(
            () => new Promise<Permissions>((resolve) => { resolveStale = resolve; }),
        );
        const stale = useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!room:example.com");

        const updated: Permissions = { ...permissions, can_join_voice: false };
        bridgeMocks.getRoomPermissions.mockResolvedValueOnce(updated);
        const refreshed = await refreshRoomPermissions("client-1", "!room:example.com");

        expect(refreshed).toEqual({ status: "ready", value: updated });
        resolveStale(permissions);
        await expect(stale).resolves.toEqual({ status: "ready", value: updated });
        expect(useRoomPermissionsStore.getState().entries["client-1:!room:example.com"]).toEqual({
            status: "ready",
            value: updated,
        });
    });

    it("does not return stale permissions when invalidated without a replacement fetch", async () => {
        let resolveStale!: (value: Permissions) => void;
        bridgeMocks.getRoomPermissions.mockImplementationOnce(
            () => new Promise<Permissions>((resolve) => { resolveStale = resolve; }),
        );
        const stale = useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!room:example.com");
        useRoomPermissionsStore.getState().invalidateRoomPermissions("client-1", "!room:example.com");

        resolveStale(permissions);
        await expect(stale).resolves.toEqual({ status: "loading" });
        expect(useRoomPermissionsStore.getState().entries["client-1:!room:example.com"]).toBeUndefined();
    });

    it("resets cached permissions via registered workspace resetter and fences in-flight requests across reset", async () => {
        let resolveStale!: (value: Permissions) => void;
        let rejectStale!: (error: Error) => void;
        bridgeMocks.getRoomPermissions
            .mockResolvedValueOnce(permissions)
            .mockImplementationOnce(
                () => new Promise<Permissions>((resolve) => { resolveStale = resolve; }),
            )
            .mockImplementationOnce(
                () => new Promise<Permissions>((_resolve, reject) => { rejectStale = reject; }),
            );

        await useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!cached:example.com");
        const inFlightOk = useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!inflight-ok:example.com");
        const inFlightErr = useRoomPermissionsStore.getState().fetchRoomPermissions("client-1", "!inflight-err:example.com");

        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-1", "!cached:example.com")]).toEqual({
            status: "ready",
            value: permissions,
        });

        resetRegisteredActiveWorkspaceState();
        expect(useRoomPermissionsStore.getState().entries).toEqual({});

        resolveStale(permissions);
        rejectStale(new Error("stale failure"));
        await expect(inFlightOk).resolves.toEqual({ status: "loading" });
        await expect(inFlightErr).resolves.toEqual({ status: "loading" });
        expect(useRoomPermissionsStore.getState().entries).toEqual({});
    });

    it("clearClient removes only that client's permissions and fences in-flight requests for that client", async () => {
        let resolveRemovedOk!: (value: Permissions) => void;
        let rejectRemovedErr!: (error: Error) => void;
        let resolveKept!: (value: Permissions) => void;

        bridgeMocks.getRoomPermissions.mockImplementation((clientId: string, roomId: string) => {
            if (clientId === "client-1" && roomId === "!cached:example.com") {
                return Promise.resolve(permissions);
            }
            if (clientId === "client-1:extra" && roomId === "!room:example.com") {
                return Promise.resolve(permissions);
            }
            if (clientId === "client-2" && roomId === "!cached:example.com") {
                return Promise.resolve(permissions);
            }
            if (clientId === "client-1" && roomId === "!inflight-ok:example.com") {
                return new Promise<Permissions>((resolve) => { resolveRemovedOk = resolve; });
            }
            if (clientId === "client-1" && roomId === "!inflight-err:example.com") {
                return new Promise<Permissions>((_resolve, reject) => { rejectRemovedErr = reject; });
            }
            if (clientId === "client-2" && roomId === "!inflight-kept:example.com") {
                return new Promise<Permissions>((resolve) => { resolveKept = resolve; });
            }
            return Promise.resolve(permissions);
        });

        const store = useRoomPermissionsStore.getState();
        await store.fetchRoomPermissions("client-1", "!cached:example.com");
        await store.fetchRoomPermissions("client-1:extra", "!room:example.com");
        await store.fetchRoomPermissions("client-2", "!cached:example.com");

        const removedOk = store.fetchRoomPermissions("client-1", "!inflight-ok:example.com");
        const removedErr = store.fetchRoomPermissions("client-1", "!inflight-err:example.com");
        const keptInFlight = store.fetchRoomPermissions("client-2", "!inflight-kept:example.com");

        store.clearClient("client-1");

        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-1", "!cached:example.com")]).toBeUndefined();
        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-1", "!inflight-ok:example.com")]).toBeUndefined();
        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-1", "!inflight-err:example.com")]).toBeUndefined();
        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-1:extra", "!room:example.com")]).toEqual({
            status: "ready",
            value: permissions,
        });
        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-2", "!cached:example.com")]).toEqual({
            status: "ready",
            value: permissions,
        });

        resolveRemovedOk(permissions);
        rejectRemovedErr(new Error("removed client failure"));
        resolveKept(permissions);

        await expect(removedOk).resolves.toEqual({ status: "loading" });
        await expect(removedErr).resolves.toEqual({ status: "loading" });
        await expect(keptInFlight).resolves.toEqual({ status: "ready", value: permissions });

        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-1", "!inflight-ok:example.com")]).toBeUndefined();
        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-1", "!inflight-err:example.com")]).toBeUndefined();
        expect(useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-2", "!inflight-kept:example.com")]).toEqual({
            status: "ready",
            value: permissions,
        });
    });

    it("enforces MAX_CACHED_ROOM_PERMISSIONS LRU cap, refreshes recency, cleans keyClientIds, and protects in-flight requests", async () => {
        let resolveInFlight!: (value: Permissions) => void;
        bridgeMocks.getRoomPermissions.mockImplementation((_clientId: string, roomId: string) => {
            if (roomId === "!inflight:example.com") {
                return new Promise<Permissions>((resolve) => {
                    resolveInFlight = resolve;
                });
            }
            return Promise.resolve(permissions);
        });

        const store = useRoomPermissionsStore.getState();

        // Start an in-flight request first so it is the oldest key in recency order.
        const inFlightPromise = store.fetchRoomPermissions("client-1", "!inflight:example.com");

        // Fill remaining slots up to MAX_CACHED_ROOM_PERMISSIONS total entries.
        const settledCount = MAX_CACHED_ROOM_PERMISSIONS - 1;
        for (let i = 0; i < settledCount; i += 1) {
            await store.fetchRoomPermissions("client-1", `!room-${i}:example.com`);
        }
        expect(Object.keys(useRoomPermissionsStore.getState().entries)).toHaveLength(
            MAX_CACHED_ROOM_PERMISSIONS,
        );
        expect(getRoomPermissionsTrackedClientKeyCountForTests()).toBe(MAX_CACHED_ROOM_PERMISSIONS);

        // Refresh !room-0 via getCachedRoomPermissions and !room-1 via fetchRoomPermissions cache hit.
        expect(getCachedRoomPermissions("client-1", "!room-0:example.com")).toEqual({
            status: "ready",
            value: permissions,
        });
        await store.fetchRoomPermissions("client-1", "!room-1:example.com");

        // Loading 2 more rooms must keep !inflight, !room-0, and !room-1 while evicting !room-2 and !room-3.
        await store.fetchRoomPermissions("client-1", "!overflow-1:example.com");
        await store.fetchRoomPermissions("client-1", "!overflow-2:example.com");

        const entries = useRoomPermissionsStore.getState().entries;
        expect(Object.keys(entries)).toHaveLength(MAX_CACHED_ROOM_PERMISSIONS);
        expect(getRoomPermissionsTrackedClientKeyCountForTests()).toBe(MAX_CACHED_ROOM_PERMISSIONS);
        expect(entries[roomPermissionsKey("client-1", "!inflight:example.com")]).toEqual({
            status: "loading",
        });
        expect(entries[roomPermissionsKey("client-1", "!room-0:example.com")]).toBeDefined();
        expect(entries[roomPermissionsKey("client-1", "!room-1:example.com")]).toBeDefined();
        expect(entries[roomPermissionsKey("client-1", "!room-2:example.com")]).toBeUndefined();
        expect(entries[roomPermissionsKey("client-1", "!room-3:example.com")]).toBeUndefined();
        expect(entries[roomPermissionsKey("client-1", "!overflow-2:example.com")]).toBeDefined();

        // Resolving the in-flight request transitions it to ready without exceeding the cap.
        resolveInFlight(permissions);
        await expect(inFlightPromise).resolves.toEqual({ status: "ready", value: permissions });
        expect(Object.keys(useRoomPermissionsStore.getState().entries)).toHaveLength(
            MAX_CACHED_ROOM_PERMISSIONS,
        );
        expect(getRoomPermissionsTrackedClientKeyCountForTests()).toBe(MAX_CACHED_ROOM_PERMISSIONS);
    });

    it("retains >MAX_CACHED_ROOM_PERMISSIONS concurrent in-flight requests and prunes overflow once they settle", async () => {
        const resolvers: Array<(value: Permissions) => void> = [];
        bridgeMocks.getRoomPermissions.mockImplementation(
            () => new Promise<Permissions>((resolve) => { resolvers.push(resolve); }),
        );

        const store = useRoomPermissionsStore.getState();
        const totalConcurrent = MAX_CACHED_ROOM_PERMISSIONS + 5;
        const promises = Array.from({ length: totalConcurrent }, (_, i) =>
            store.fetchRoomPermissions("client-1", `!concurrent-${i}:example.com`),
        );

        expect(Object.keys(useRoomPermissionsStore.getState().entries)).toHaveLength(totalConcurrent);
        for (const resolve of resolvers) resolve(permissions);
        await Promise.all(promises);

        expect(Object.keys(useRoomPermissionsStore.getState().entries)).toHaveLength(
            MAX_CACHED_ROOM_PERMISSIONS,
        );
        expect(getRoomPermissionsTrackedClientKeyCountForTests()).toBe(MAX_CACHED_ROOM_PERMISSIONS);
    });
});
