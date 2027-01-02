// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as roomBridge from "@/core/bridge/rooms";
import { RoomType, type RoomSummary } from "@/core/types";
import * as permissionsFeature from "@/features/permissions";
import * as avatarCache from "@/shared/avatar-cache";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import { useClientStore } from "@/stores/client-store";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { RoomRow } from "./room-row";
import {
    ROOM_INTENT_HOVER_DWELL_MS,
    resetRoomRowIntentWarmingCache,
} from "./use-room-row-intent-warming";

function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
    return {
        client_id: "client-1",
        room_id: "!rust:example.com",
        display_name: "Rust",
        avatar_url: null,
        topic: null,
        permalink: null,
        room_version: "10",
        upgrade: {
            predecessor_room_id: null,
            successor_room_id: null,
            successor_reason: null,
        },
        room_type: RoomType.Default,
        membership: "Joined",
        is_encrypted: false,
        is_direct: false,
        invite_sender_id: null,
        can_invite: true,
        unread_count: 0,
        highlight_count: 0,
        last_event_timestamp: 1,
        last_event_preview: null,
        push_rule: "Notify",
        member_count: 3,
        ...overrides,
    };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    useClientStore.setState({ activeClientId: "client-1" });
    useNotificationStore.setState({ roomUnread: {} });
    resetRoomRowIntentWarmingCache();
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useClientStore.setState({ activeClientId: null });
    vi.useRealTimers();
    vi.restoreAllMocks();
});

async function renderRow(room: RoomSummary, isActive = false, onSelect = vi.fn()) {
    await act(async () => {
        root.render(
            <TooltipProvider>
                <ul>
                    <RoomRow
                        room={room}
                        isActive={isActive}
                        showRoomAvatars={false}
                        onSelect={onSelect}
                    />
                </ul>
            </TooltipProvider>,
        );
    });
    return onSelect;
}

describe("RoomRow mention badges", () => {
    it("renders a mention badge, accessible count, and highlight styling even when unread_count is 0", async () => {
        await renderRow(makeRoom({ unread_count: 0, highlight_count: 1 }));

        const button = container.querySelector<HTMLButtonElement>('button[data-room-id="!rust:example.com"]')!;
        const badge = container.querySelector<HTMLSpanElement>('[data-slot="notification-badge"]')!;
        const indicator = container.querySelector<HTMLSpanElement>('[data-slot="room-unread-indicator"]')!;

        expect(button.getAttribute("aria-label")).toBe("Rust");
        expect(button.className).toContain("text-foreground");
        expect(button.querySelector("span.font-semibold")?.textContent).toBe("Rust");
        expect(indicator.className).toContain("h-2");
        expect(badge).not.toBeNull();
        expect(badge.dataset.size).toBe("default");
        expect(badge.className).toContain("group-data-[collapsible=icon]/sidebar:hidden");
        expect(badge.textContent).toBe("1");
        expect(badge.getAttribute("aria-label")).toBe("1 unread mention");
    });

    it("caps displayed mention badge text at 99+ while preserving the exact aria-label", async () => {
        await renderRow(makeRoom({ unread_count: 0, highlight_count: 120 }));

        const badge = container.querySelector<HTMLSpanElement>('[data-slot="notification-badge"]')!;
        expect(badge.textContent).toBe("99+");
        expect(badge.getAttribute("aria-label")).toBe("120 unread mentions");
    });

    it("updates dynamically from useNotificationStore.roomUnread overrides", async () => {
        const room = makeRoom({ unread_count: 0, highlight_count: 0 });
        await renderRow(room);

        expect(container.querySelector('[data-slot="notification-badge"]')).toBeNull();

        await act(async () => {
            useNotificationStore.setState({
                roomUnread: {
                    [roomUnreadKey(room.client_id, room.room_id)]: { unread: 0, highlights: 3 },
                },
            });
        });

        const badge = container.querySelector<HTMLSpanElement>('[data-slot="notification-badge"]')!;
        expect(badge).not.toBeNull();
        expect(badge.textContent).toBe("3");
        expect(badge.getAttribute("aria-label")).toBe("3 unread mentions");

        await act(async () => {
            useNotificationStore.setState({
                roomUnread: {
                    [roomUnreadKey(room.client_id, room.room_id)]: { unread: 2, highlights: 0 },
                },
            });
        });

        expect(container.querySelector('[data-slot="notification-badge"]')).toBeNull();
        expect(container.querySelector("span.font-semibold")?.textContent).toBe("Rust");
    });

    it("does not render a mention badge for ordinary unread rooms without highlights", async () => {
        await renderRow(makeRoom({ unread_count: 5, highlight_count: 0 }));

        expect(container.querySelector('[data-slot="notification-badge"]')).toBeNull();
        expect(container.querySelector("span.font-semibold")?.textContent).toBe("Rust");
        expect(container.querySelector('[data-slot="room-unread-indicator"]')?.className).toContain("h-2");
    });

    it("renders the Invited badge without a mention badge for invited rooms", async () => {
        await renderRow(makeRoom({ membership: "Invited", unread_count: 1, highlight_count: 2 }));

        expect(container.querySelector('[aria-label="Invited"]')).not.toBeNull();
        expect(container.querySelector('[data-slot="notification-badge"]')).toBeNull();
    });

    it("renders the left unread pill and bold room title when is_marked_unread is true with zero unread_count", async () => {
        await renderRow(makeRoom({ unread_count: 0, highlight_count: 0, is_marked_unread: true }));

        const button = container.querySelector<HTMLButtonElement>('button[data-room-id="!rust:example.com"]')!;
        const indicator = container.querySelector<HTMLSpanElement>('[data-slot="room-unread-indicator"]')!;

        expect(button.className).toContain("text-foreground");
        expect(button.querySelector("span.font-semibold")?.textContent).toBe("Rust");
        expect(indicator.className).toContain("h-2");
        expect(container.querySelector('[data-slot="notification-badge"]')).toBeNull();
    });

    it("suppresses passive unread and highlight badges on DontNotify without dimming or rendering a mute icon", async () => {
        await renderRow(makeRoom({
            push_rule: "DontNotify",
            unread_count: 8,
            highlight_count: 3,
        }));

        const button = container.querySelector<HTMLButtonElement>('button[data-room-id="!rust:example.com"]')!;
        const indicator = container.querySelector<HTMLSpanElement>('[data-slot="room-unread-indicator"]')!;

        expect(button.className).not.toContain("opacity-60");
        expect(button.className).toContain("text-muted-foreground");
        expect(button.querySelector("span.font-semibold")).toBeNull();
        expect(indicator.className).toContain("h-0");
        expect(container.querySelector('[data-slot="notification-badge"]')).toBeNull();
        expect(container.querySelector('[data-slot="room-muted-icon"]')).toBeNull();
    });

    it("preserves explicit is_marked_unread on muted rooms while suppressing passive badges", async () => {
        await renderRow(makeRoom({
            push_rule: "DontNotify",
            unread_count: 4,
            highlight_count: 2,
            is_marked_unread: true,
        }));

        const indicator = container.querySelector<HTMLSpanElement>('[data-slot="room-unread-indicator"]')!;
        expect(indicator.className).toContain("h-2");
        expect(container.querySelector("span.font-semibold")?.textContent).toBe("Rust");
        expect(container.querySelector('[data-slot="notification-badge"]')).toBeNull();
        expect(container.querySelector('[data-slot="room-muted-icon"]')).toBeNull();
    });

    it("suppresses passive unread pills on MentionsOnly rooms when highlight_count is 0 and shows mentions when > 0", async () => {
        await renderRow(makeRoom({
            push_rule: "MentionsOnly",
            unread_count: 7,
            highlight_count: 0,
            is_marked_unread: false,
        }));

        expect(container.querySelector('[data-slot="room-unread-indicator"]')?.className).toContain("h-0");
        expect(container.querySelector("span.font-semibold")).toBeNull();
        expect(container.querySelector('[data-slot="room-muted-icon"]')).toBeNull();

        await renderRow(makeRoom({
            push_rule: "MentionsOnly",
            unread_count: 7,
            highlight_count: 2,
            is_marked_unread: false,
        }));

        expect(container.querySelector('[data-slot="room-unread-indicator"]')?.className).toContain("h-2");
        expect(container.querySelector('[data-slot="notification-badge"]')?.textContent).toBe("2");

        await renderRow(makeRoom({
            push_rule: "MentionsOnly",
            unread_count: 0,
            highlight_count: 0,
            is_marked_unread: true,
        }));

        expect(container.querySelector('[data-slot="room-unread-indicator"]')?.className).toContain("h-2");
    });
});

describe("RoomRow pointer and focus intent warming", () => {
    function setupSpies(senderAvatarUrls: string[] = []) {
        const warmSpy = vi.spyOn(roomBridge, "warmRoomIntent").mockResolvedValue({
            warmed: true,
            sender_avatar_urls: senderAvatarUrls,
        });
        const preloadSpy = vi.spyOn(avatarCache, "preloadAvatar").mockImplementation(() => {});
        vi.spyOn(permissionsFeature, "getCachedRoomPermissions").mockReturnValue(undefined);
        const fetchPermissionsSpy = vi
            .spyOn(permissionsFeature, "fetchRoomPermissions")
            .mockResolvedValue({ status: "loading" });
        return { warmSpy, preloadSpy, fetchPermissionsSpy };
    }

    it("waits 100ms on pointer enter before firing hover warm and preloading up to 12 avatars", async () => {
        vi.useFakeTimers();
        const avatars = Array.from({ length: 14 }, (_, i) => `mxc://example.org/avatar-${i}`);
        const { warmSpy, preloadSpy, fetchPermissionsSpy } = setupSpies(avatars);

        await renderRow(makeRoom());
        const button = container.querySelector<HTMLButtonElement>('button[data-room-id="!rust:example.com"]')!;

        const enterEvent = new PointerEvent("pointerover", { bubbles: true, cancelable: true });
        await act(async () => {
            button.dispatchEvent(enterEvent);
        });
        expect(enterEvent.defaultPrevented).toBe(false);

        await act(async () => {
            vi.advanceTimersByTime(ROOM_INTENT_HOVER_DWELL_MS - 1);
        });
        expect(warmSpy).not.toHaveBeenCalled();

        await act(async () => {
            vi.advanceTimersByTime(1);
            await Promise.resolve();
        });
        expect(warmSpy).toHaveBeenCalledTimes(1);
        expect(warmSpy).toHaveBeenCalledWith("client-1", "!rust:example.com", "hover");
        expect(fetchPermissionsSpy).toHaveBeenCalledWith("client-1", "!rust:example.com");
        expect(preloadSpy).toHaveBeenCalledTimes(12);
        expect(preloadSpy).toHaveBeenNthCalledWith(1, "mxc://example.org/avatar-0", {
            clientId: "client-1",
            size: "md",
            thumbnail: true,
        });
        expect(preloadSpy).toHaveBeenNthCalledWith(12, "mxc://example.org/avatar-11", {
            clientId: "client-1",
            size: "md",
            thumbnail: true,
        });
    });

    it("cancels hover dwell timer on pointer leave or blur before 100ms without preventing default", async () => {
        vi.useFakeTimers();
        const { warmSpy } = setupSpies();

        await renderRow(makeRoom());
        const button = container.querySelector<HTMLButtonElement>('button[data-room-id="!rust:example.com"]')!;

        await act(async () => {
            button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, cancelable: true }));
            vi.advanceTimersByTime(50);
        });
        const leaveEvent = new PointerEvent("pointerout", { bubbles: true, cancelable: true });
        await act(async () => {
            button.dispatchEvent(leaveEvent);
            vi.advanceTimersByTime(200);
        });
        expect(leaveEvent.defaultPrevented).toBe(false);
        expect(warmSpy).not.toHaveBeenCalled();

        await act(async () => {
            button.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
            vi.advanceTimersByTime(50);
            button.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        expect(warmSpy).not.toHaveBeenCalled();

        await act(async () => {
            button.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
            vi.advanceTimersByTime(ROOM_INTENT_HOVER_DWELL_MS);
            await Promise.resolve();
        });
        expect(warmSpy).toHaveBeenCalledTimes(1);
        expect(warmSpy).toHaveBeenCalledWith("client-1", "!rust:example.com", "hover");
    });

    it("fires press intent immediately on primary pointer down, preserves onSelect, and deduplicates hover->press", async () => {
        vi.useFakeTimers();
        const { warmSpy } = setupSpies(["mxc://example.org/alice"]);
        const onSelect = vi.fn();

        await renderRow(makeRoom(), false, onSelect);
        const button = container.querySelector<HTMLButtonElement>('button[data-room-id="!rust:example.com"]')!;

        // Secondary button (context menu) must not trigger press warm.
        await act(async () => {
            button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }));
        });
        expect(warmSpy).not.toHaveBeenCalled();

        // Hover starts timer, then immediate primary pointer down fires "press"
        // right away and cancels the pending hover timer.
        await act(async () => {
            button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
            vi.advanceTimersByTime(40);
            button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
            vi.advanceTimersByTime(200);
            await Promise.resolve();
        });
        expect(warmSpy).toHaveBeenCalledTimes(1);
        expect(warmSpy).toHaveBeenCalledWith("client-1", "!rust:example.com", "press");

        // Rapid second press on the same room within dedupe window is skipped.
        await act(async () => {
            button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        });
        expect(warmSpy).toHaveBeenCalledTimes(1);

        // Clicking still invokes onSelect cleanly.
        await act(async () => {
            button.click();
        });
        expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it("skips active rooms, VoipRooms, and invited rooms", async () => {
        vi.useFakeTimers();
        const { warmSpy } = setupSpies();

        for (const [room, isActive] of [
            [makeRoom({ room_id: "!active:example.com" }), true],
            [makeRoom({ room_id: "!voice:example.com", room_type: RoomType.VoipRoom }), false],
            [makeRoom({ room_id: "!invite:example.com", membership: "Invited" }), false],
        ] as const) {
            await renderRow(room, isActive);
            const button = container.querySelector<HTMLButtonElement>(`button[data-room-id="${room.room_id}"]`)!;
            await act(async () => {
                button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
                vi.advanceTimersByTime(ROOM_INTENT_HOVER_DWELL_MS);
                button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
                await Promise.resolve();
            });
        }

        expect(warmSpy).not.toHaveBeenCalled();
    });

    it("skips avatar preloading when warmRoomIntent resolves after workspace reset or account switch and clears dedupe cache on workspace reset", async () => {
        vi.useFakeTimers();
        let resolveFirst!: (value: { warmed: boolean; sender_avatar_urls: string[] }) => void;
        let resolveSecond!: (value: { warmed: boolean; sender_avatar_urls: string[] }) => void;

        const warmSpy = vi
            .spyOn(roomBridge, "warmRoomIntent")
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveFirst = resolve;
                    }),
            )
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveSecond = resolve;
                    }),
            );
        const preloadSpy = vi.spyOn(avatarCache, "preloadAvatar").mockImplementation(() => {});
        vi.spyOn(permissionsFeature, "getCachedRoomPermissions").mockReturnValue(undefined);
        vi.spyOn(permissionsFeature, "fetchRoomPermissions").mockResolvedValue({ status: "loading" });

        await renderRow(makeRoom());
        const button = container.querySelector<HTMLButtonElement>('button[data-room-id="!rust:example.com"]')!;

        // 1. Trigger press warm, then advance workspace generation + reset registered workspace state before resolve.
        await act(async () => {
            button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        });
        expect(warmSpy).toHaveBeenCalledTimes(1);

        invalidateWorkspace();
        resetRegisteredActiveWorkspaceState();

        await act(async () => {
            resolveFirst({
                warmed: true,
                sender_avatar_urls: ["mxc://example.org/stale-after-reset"],
            });
            await Promise.resolve();
        });
        expect(preloadSpy).not.toHaveBeenCalled();

        // 2. Because resetRegisteredActiveWorkspaceState cleared lastWarmedIntent, pressing the same room
        // immediately re-warms within the dedupe window.
        await act(async () => {
            button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        });
        expect(warmSpy).toHaveBeenCalledTimes(2);

        // Switch active account before the second warm resolves -> preloadAvatar must be skipped.
        useClientStore.setState({ activeClientId: "client-2" });
        await act(async () => {
            resolveSecond({
                warmed: true,
                sender_avatar_urls: ["mxc://example.org/stale-after-account-switch"],
            });
            await Promise.resolve();
        });
        expect(preloadSpy).not.toHaveBeenCalled();
    });
});
