// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
    getRooms: vi.fn(),
    getSpaces: vi.fn(),
    leaveRoom: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async () => {
    const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
        "@/core/bridge/rooms",
    );
    return {
        ...actual,
        getRooms: (clientId: string) => bridgeMocks.getRooms(clientId),
        leaveRoom: (clientId: string, roomId: string) => bridgeMocks.leaveRoom(clientId, roomId),
    };
});

vi.mock("@/core/bridge/spaces", async () => {
    const actual = await vi.importActual<typeof import("@/core/bridge/spaces")>(
        "@/core/bridge/spaces",
    );
    return {
        ...actual,
        getSpaces: (clientId: string) => bridgeMocks.getSpaces(clientId),
    };
});

vi.mock("@/features/invites", () => ({
    InvitePeopleDialog: ({
        open,
        targetLabel,
        variant,
    }: {
        open: boolean;
        targetLabel: string;
        variant: "room" | "space";
    }) => open ? createElement("div", { role: "dialog" }, `Invite ${variant} ${targetLabel}`) : null,
}));

import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { useClientStore } from "@/stores/client-store";
import { useSpaceStore } from "@/stores/space-store";
import { ContextActionHost } from "./context-action-host";
import { useContextActionStore } from "./context-action-store";

function room(overrides: Partial<RoomSummary> = {}): RoomSummary {
    return {
        client_id: "client-1",
        room_id: "!room:example.com",
        display_name: "Chat",
        avatar_url: null,
        topic: null,
        permalink: null,
        room_version: "10",
        upgrade: {
            predecessor_room_id: null,
            successor_reason: null,
            successor_room_id: null,
        },
        room_type: RoomType.Default,
        membership: "Joined",
        is_encrypted: false,
        is_direct: false,
        invite_sender_id: null,
        can_invite: true,
        unread_count: 0,
        highlight_count: 0,
        last_event_timestamp: null,
        last_event_preview: null,
        push_rule: "Notify",
        member_count: 3,
        ...overrides,
    };
}

function space(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
    return {
        client_id: "client-1",
        space_id: "!space:example.com",
        display_name: "Workspace",
        order: null,
        avatar_url: null,
        banner_url: null,
        topic: null,
        permalink: null,
        room_version: "10",
        upgrade: {
            predecessor_room_id: null,
            successor_reason: null,
            successor_room_id: null,
        },
        membership: "Joined",
        ...overrides,
    };
}

describe("ContextActionHost", () => {
    let container: HTMLDivElement;
    let root: Root;
    const chat = room();
    const workspace = space();

    beforeEach(() => {
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        bridgeMocks.getRooms.mockReset();
        bridgeMocks.getSpaces.mockReset();
        bridgeMocks.leaveRoom.mockReset();
        bridgeMocks.getRooms.mockResolvedValue([]);
        bridgeMocks.getSpaces.mockResolvedValue([]);
        bridgeMocks.leaveRoom.mockResolvedValue(undefined);
        useContextActionStore.getState().closeContextActionDialog();
        useClientStore.setState({ activeClientId: chat.client_id });
        useRoomStore.setState({
            rooms: [chat],
            activeRoomId: chat.room_id,
            isLoading: false,
        });
        useSpaceStore.setState({
            spaces: [workspace],
            activeSpaceId: workspace.space_id,
            activeMetaSpace: null,
            isLoading: false,
        });

        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
        useContextActionStore.getState().closeContextActionDialog();
    });

    it("switches invite targets without mounting per-owner dialogs", async () => {
        await act(async () => {
            root.render(createElement(ContextActionHost));
        });

        await act(async () => {
            useContextActionStore.getState().openContextActionDialog({
                type: "invite",
                target: { kind: "room", room: chat },
            });
        });
        expect(document.body.textContent).toContain("Invite room Chat");

        await act(async () => {
            useContextActionStore.getState().openContextActionDialog({
                type: "invite",
                target: { kind: "space", space: workspace },
            });
        });
        expect(document.body.textContent).not.toContain("Invite room Chat");
        expect(document.body.textContent).toContain("Invite space Workspace");
    });

    it("cancels a leave dialog without mutating the room", async () => {
        await act(async () => {
            root.render(createElement(ContextActionHost));
            useContextActionStore.getState().openContextActionDialog({ type: "leave-room", room: chat });
        });

        expect(document.body.textContent).toContain("Leave Chat?");
        const cancelButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button"))
            .find((button) => button.textContent === "Cancel");
        expect(cancelButton).not.toBeUndefined();

        await act(async () => {
            cancelButton!.click();
        });

        expect(bridgeMocks.leaveRoom).not.toHaveBeenCalled();
        expect(useContextActionStore.getState().dialog).toBeNull();
    });

    it("confirms a space leave through the host and clears active navigation", async () => {
        await act(async () => {
            root.render(createElement(ContextActionHost));
            useContextActionStore.getState().openContextActionDialog({ type: "leave-space", space: workspace });
        });

        const confirmButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button"))
            .find((button) => button.textContent === "Leave Space");
        expect(confirmButton).not.toBeUndefined();

        await act(async () => {
            confirmButton!.click();
        });

        await vi.waitFor(() => {
            expect(bridgeMocks.leaveRoom).toHaveBeenCalledWith("client-1", "!space:example.com");
            expect(bridgeMocks.getRooms).toHaveBeenCalledWith("client-1");
            expect(bridgeMocks.getSpaces).toHaveBeenCalledWith("client-1");
        });
        expect(useSpaceStore.getState().activeSpaceId).toBeNull();
        expect(useRoomStore.getState().activeRoomId).toBeNull();
    });

    it.each(["room", "account"] as const)("retries a failed leave once and preserves a newer %s selection", async (navigation) => {
        let finish!: () => void;
        bridgeMocks.leaveRoom.mockRejectedValueOnce(new Error("Offline"))
            .mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
        const dialog = { type: "leave-room" as const, room: chat };
        await act(async () => {
            root.render(createElement(ContextActionHost));
            useContextActionStore.getState().openContextActionDialog(dialog);
        });
        const confirm = () => Array.from(document.body.querySelectorAll("button")).find(b => b.textContent === "Leave Room")!;
        await act(async () => confirm().click());
        expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("Offline");
        await act(async () => { confirm().click(); confirm().click(); });
        expect(bridgeMocks.leaveRoom.mock.calls).toEqual([[chat.client_id, chat.room_id], [chat.client_id, chat.room_id]]);
        const next = navigation === "room" ? room({ room_id: "!next:example.com" }) : room({ client_id: "client-2" });
        await act(async () => {
            useClientStore.setState({ activeClientId: next.client_id });
            useRoomStore.setState({ activeRoomId: next.room_id, rooms: [next] });
            if (navigation === "account") useContextActionStore.getState().openContextActionDialog({ type: "leave-room", room: next });
            finish();
        });
        expect(useRoomStore.getState().activeRoomId).toBe(next.room_id);
        if (navigation === "account") {
            expect(useContextActionStore.getState().dialog).toEqual({ type: "leave-room", room: next });
            expect(bridgeMocks.getRooms).not.toHaveBeenCalled();
            expect(bridgeMocks.getSpaces).not.toHaveBeenCalled();
        } else {
            expect(bridgeMocks.getRooms).toHaveBeenCalledExactlyOnceWith(chat.client_id);
            expect(bridgeMocks.getSpaces).toHaveBeenCalledExactlyOnceWith(chat.client_id);
            expect(useContextActionStore.getState().dialog).toBeNull();
        }
    });
});
