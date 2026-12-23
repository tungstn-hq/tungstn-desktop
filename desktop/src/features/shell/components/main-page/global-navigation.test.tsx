// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "zustand";
import { useClientStore } from "@/stores/client-store";
import { useNavigationStore } from "@/features/navigation";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";
import { launchRoom } from "@/test/launch-fixtures";
import { GlobalNavigation } from "./global-navigation";

vi.mock("@/stores/client-store", () => ({
    useClientStore: create(() => ({ activeClientId: "a" })),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    useClientStore.setState({ activeClientId: "a" });
    useNavigationStore.setState({ destination: { kind: "inbox" } });
    useRoomStore.setState({ rooms: [] });
    useNotificationStore.setState({ roomUnread: {} });
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

const render = async () => {
    await act(async () => root.render(<GlobalNavigation />));
};
const inboxButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Inbox"]')!;

it("hides the Inbox number for ordinary unread rooms and DMs", async () => {
    useRoomStore.setState({ rooms: [
        launchRoom({ room_id: "!room", unread_count: 12 }),
        launchRoom({ room_id: "!dm", is_direct: true, unread_count: 5 }),
    ] });
    await render();

    expect(inboxButton().textContent).toBe("");
    expect(inboxButton().querySelector("[aria-label]")).toBeNull();
});

it("sums mentions once per eligible conversation in the active account", async () => {
    const room = launchRoom({ room_id: "!room", unread_count: 12, highlight_count: 2 });
    useRoomStore.setState({ rooms: [
        room,
        room,
        launchRoom({ room_id: "!dm", is_direct: true, push_rule: "MentionsOnly", highlight_count: 3 }),
        launchRoom({ room_id: "!muted", push_rule: "DontNotify", highlight_count: 10 }),
        launchRoom({ room_id: "!invite", membership: "Invited", highlight_count: 10 }),
        launchRoom({ client_id: "b", room_id: "!room", highlight_count: 20 }),
    ] });
    await render();

    expect(inboxButton().textContent).toBe("5");
    expect(inboxButton().querySelector('[aria-label="5 unread mentions"]')).not.toBeNull();
});

it("updates and clears the mention badge independently of ordinary unreads and account switches", async () => {
    const roomId = "!room";
    useRoomStore.setState({ rooms: [
        launchRoom({ room_id: roomId, unread_count: 12, highlight_count: 2 }),
        launchRoom({ client_id: "b", room_id: roomId, highlight_count: 7 }),
    ] });
    await render();
    expect(inboxButton().textContent).toBe("2");

    await act(async () => useNotificationStore.setState({
        roomUnread: { [roomUnreadKey("a", roomId)]: { unread: 12, highlights: 1 } },
    }));
    expect(inboxButton().querySelector('[aria-label="1 unread mention"]')).not.toBeNull();

    await act(async () => useNotificationStore.setState({
        roomUnread: { [roomUnreadKey("a", roomId)]: { unread: 12, highlights: 0 } },
    }));
    expect(inboxButton().textContent).toBe("");

    await act(async () => useClientStore.setState({ activeClientId: "b" }));
    expect(inboxButton().textContent).toBe("7");
    await act(async () => useClientStore.setState({ activeClientId: null }));
    expect(inboxButton().textContent).toBe("");
});

it.each([
    { count: 99, display: "99" },
    { count: 100, display: "99+" },
    { count: 1500, display: "99+" },
])("displays $count mentions as $display while keeping the exact accessible count", async ({ count, display }) => {
    useRoomStore.setState({ rooms: [launchRoom({ highlight_count: count })] });
    await render();

    expect(inboxButton().textContent).toBe(display);
    expect(inboxButton().querySelector(`[aria-label="${count} unread mentions"]`)).not.toBeNull();
});

it("marks Inbox active for both inbox and legacy messages destinations only", async () => {
    useNavigationStore.setState({ destination: { kind: "inbox" } });
    await render();
    expect(inboxButton().getAttribute("aria-current")).toBe("page");
    expect(inboxButton().className).toContain("text-foreground");

    await act(async () => useNavigationStore.setState({ destination: { kind: "messages" } }));
    expect(inboxButton().getAttribute("aria-current")).toBe("page");
    expect(inboxButton().className).toContain("text-foreground");

    await act(async () => useNavigationStore.setState({
        destination: { kind: "room", roomId: "!room", context: { spaceId: null, otherRooms: false } },
    }));
    expect(inboxButton().getAttribute("aria-current")).toBeNull();
    expect(inboxButton().className).toContain("text-muted-foreground");

    await act(async () => useNavigationStore.setState({ destination: { kind: "otherRooms" } }));
    expect(inboxButton().getAttribute("aria-current")).toBeNull();
    expect(inboxButton().className).toContain("text-muted-foreground");
});
