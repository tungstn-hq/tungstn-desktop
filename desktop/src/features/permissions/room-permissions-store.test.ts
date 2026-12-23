import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Permissions } from "@/core/types";
import {
    refreshRoomPermissions,
    resetRoomPermissionsCache,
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
});
