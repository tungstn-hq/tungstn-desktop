// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { RoomType, type RoomSummary } from "@/core/types";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { RoomRow } from "./room-row";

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
    useNotificationStore.setState({ roomUnread: {} });
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

async function renderRow(room: RoomSummary, isActive = false) {
    await act(async () => {
        root.render(
            <TooltipProvider>
                <ul>
                    <RoomRow
                        room={room}
                        isActive={isActive}
                        showRoomAvatars={false}
                        onSelect={vi.fn()}
                    />
                </ul>
            </TooltipProvider>,
        );
    });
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
