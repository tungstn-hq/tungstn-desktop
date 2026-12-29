// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "zustand";
import {
  MemberPresence,
  MemberRole,
  type AppEvent,
  type ClientSyncStatus,
  type TimelineReplyEventData,
} from "@/core/types";
import { onCoreEvent } from "@/core/bridge/events";
import { getRoomEventPreview, getRoomMembers } from "@/core/bridge/rooms";
import { clearDirectRoomPartnerCache } from "@/features/direct-messages";
import { useDraftStore } from "@/features/timeline";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { launchRoom } from "@/test/launch-fixtures";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useNotificationStore } from "@/stores/notification-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { openConversation, openFocusedEvent, useNavigationStore } from "@/features/navigation";

vi.mock("@/core/bridge/events", () => ({ onCoreEvent: vi.fn() }));
vi.mock("@/core/bridge/rooms", () => ({ getRoomEventPreview: vi.fn(), getRoomMembers: vi.fn() }));
vi.mock("@/stores/client-store", () => ({
  useClientStore: create(() => ({ activeClientId: "a", myProfile: null as { user_id: string } | null })),
}));
vi.mock("@/features/shell", () => ({ useShellStore: { getState: () => ({ toggleCommandPalette: vi.fn() }) } }));
vi.mock("@/features/timeline", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/features/timeline")>(),
  useDraftStore: create(() => ({ roomIds: {} })),
}));
vi.mock("@/features/navigation", () => ({
  useNavigationStore: create(() => ({ pending: null, notice: null, destination: { kind: "inbox" } })), openConversation: vi.fn(), openFocusedEvent: vi.fn(),
}));
import { Inbox } from "./inbox";

let node: HTMLDivElement;
let root: Root;
let emitCoreEvent: (event: AppEvent) => void;
const status: ClientSyncStatus = { client_id: "a", lifecycle: "Running", last_error: null, room_list: { kind: "Loaded", maximum_number_of_rooms: 1, visible_entry_count: 1 } };
const previewData = (
  body: string,
  overrides: Partial<TimelineReplyEventData> = {},
): TimelineReplyEventData => ({
  sender_id: "@alice:example.org",
  sender_name: "Alice",
  sender_avatar_url: null,
  timestamp: 123,
  is_redacted: false,
  is_edited: false,
  content: { type: "Text", body, formatted_body: null, format: null },
  ...overrides,
});
function delayed<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
beforeEach(() => {
  vi.mocked(onCoreEvent).mockReset();
  vi.mocked(onCoreEvent).mockImplementation((listener) => {
    emitCoreEvent = listener;
    return () => {};
  });
  vi.mocked(getRoomEventPreview).mockReset();
  vi.mocked(getRoomEventPreview).mockResolvedValue(null);
  vi.mocked(getRoomMembers).mockReset();
  vi.mocked(getRoomMembers).mockResolvedValue([]);
  clearDirectRoomPartnerCache();
  vi.mocked(openConversation).mockClear();
  vi.mocked(openFocusedEvent).mockClear();
  node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  useClientStore.setState({ activeClientId: "a", myProfile: null });
  useDraftStore.setState({ roomIds: {} });
  useRoomStore.setState({ rooms: [launchRoom()], error: null, isLoading: false, hasInitialized: true });
  useNotificationStore.setState({ mentions: [], roomUnread: {}, error: null, hasInitialized: true });
  useClientSyncStatusStore.setState({ statuses: { a: status } });
  useNavigationStore.setState({ pending: null, notice: null, destination: { kind: "inbox" } });
});
afterEach(async () => { await act(async () => root.unmount()); node.remove(); });
const render = async () => { await act(async () => root.render(<Inbox onJoinClick={vi.fn()} />)); };

it("waits for unread data and never calls an offline or failed refresh caught up", async () => {
  useNotificationStore.setState({ hasInitialized: false });
  await render(); expect(node.textContent).toContain("Waiting for conversations");
  await act(async () => useNotificationStore.setState({ hasInitialized: true }));
  expect(node.textContent).toContain("You're caught up");
  for (const lifecycle of ["Offline", "Error", "Terminated"] as const) {
    await act(async () => useClientSyncStatusStore.setState({ statuses: { a: { ...status, lifecycle } } }));
    expect(node.textContent).not.toContain("You're caught up");
    expect(node.textContent).toContain("Unable to refresh");
  }
});

it("keeps cached rows usable and excludes another account with the same room ID", async () => {
  useRoomStore.setState({ rooms: [launchRoom({ client_id: "b", display_name: "Private B", unread_count: 3 }), launchRoom({ display_name: "Visible A", unread_count: 1 })] });
  useClientSyncStatusStore.setState({ statuses: { a: { ...status, lifecycle: "Offline" } } });
  await render(); expect(node.textContent).toContain("Visible A"); expect(node.textContent).not.toContain("Private B");
  expect(node.querySelector('header')?.classList.contains("h-14")).toBe(true);
  expect(node.querySelector('button[aria-label="Find a conversation"]')).not.toBeNull();
  expect(node.querySelector('button[aria-label="Join or Create"]')).not.toBeNull();
});

it("distinguishes an empty account from a caught-up account", async () => {
  useRoomStore.setState({ rooms: [] }); await render();
  expect(node.textContent).toContain("No conversations yet");
  expect(node.textContent).not.toContain("You're caught up");
});

it("opens a compact preview as one conversation action, including clicks on its avatar", async () => {
  vi.mocked(openConversation).mockClear();
  const room = launchRoom({ unread_count: 3, last_event_preview: "A compact message preview" });
  useRoomStore.setState({ rooms: [room] });
  await render();
  const row = node.querySelector<HTMLButtonElement>("[data-inbox-row]")!;
  expect(row.tagName).toBe("BUTTON");
  expect(row.textContent).toContain("A compact message preview");
  expect(row.textContent).not.toContain(room.room_id);
  expect(row.querySelectorAll("button,a,[role=button]")).toHaveLength(0);
  expect(row.querySelector("[data-timeline-read-receipt-event]")).toBeNull();
  expect(openConversation).not.toHaveBeenCalled();
  await act(async () => row.querySelector<HTMLElement>('[data-slot="avatar"]')!.click());
  expect(openConversation).toHaveBeenCalledExactlyOnceWith("a", room.room_id);
});

it("waits for the first successful room projection even when the SDK reports loaded", async () => {
  useRoomStore.setState({ rooms: [], hasInitialized: false }); await render();
  expect(node.textContent).toContain("Waiting for conversations");
  expect(node.textContent).not.toContain("No conversations yet");
});

it("renders rich previews while keeping clicks on formatted text as a conversation action", async () => {
  vi.mocked(openConversation).mockClear();
  const room = launchRoom({ unread_count: 1, last_event_preview: "**Read** [the docs](https://example.org/docs)" });
  useRoomStore.setState({ rooms: [room] });
  await render();

  const row = node.querySelector<HTMLButtonElement>("[data-inbox-row]")!;
  expect(row.querySelector(".rich-text")?.textContent).toBe("Read the docs");
  expect(row.querySelector("button, a, [tabindex], [role=button]")).toBeNull();
  await act(async () => row.querySelector<HTMLElement>("strong")!.click());
  expect(openConversation).toHaveBeenCalledExactlyOnceWith("a", room.room_id);
});

it("moves focus to filters when a live update removes the focused conversation", async () => {
  useRoomStore.setState({ rooms: [launchRoom({ unread_count: 1 })] }); await render();
  const row = Array.from(node.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Conversation"))!;
  await act(async () => row.focus());
  expect(document.activeElement).toBe(row);
  await act(async () => useRoomStore.setState({ rooms: [launchRoom()] }));
  expect(document.activeElement?.textContent).toBe("Unread");
});

it("restores the expanded list and scroll offset after returning from a conversation", async () => {
  useRoomStore.setState({ rooms: Array.from({ length: 220 }, (_, index) => launchRoom({ room_id: `!room-${index}`, unread_count: 1 })) });
  await render();
  const more = Array.from(node.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Show more conversations")!;
  await act(async () => more.click());
  const scroll = node.querySelector<HTMLDivElement>(".scrollbar-thin")!;
  scroll.scrollTop = 900;
  await act(async () => scroll.dispatchEvent(new Event("scroll", { bubbles: true })));
  const count = node.querySelectorAll("button").length;
  await act(async () => root.unmount()); root = createRoot(node); await render();
  expect(node.querySelectorAll("button").length).toBe(count);
  expect(node.querySelector<HTMLDivElement>(".scrollbar-thin")?.scrollTop).toBe(900);
});

it("opens each retained mention with its exact account, room, event and focusable source row", async () => {
  const room = launchRoom({ highlight_count: 2 });
  const mention = { clientId: "a", roomId: room.room_id, eventId: "$B1", timestamp: 123 };
  useRoomStore.setState({ rooms: [room] });
  useNotificationStore.setState({ mentions: [mention, mention, { ...mention, eventId: "$B2" }, { ...mention, clientId: "b" }] });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());
  const rows = node.querySelectorAll<HTMLButtonElement>("[data-mention-event-id]");
  expect(rows).toHaveLength(2);
  const row = rows[0]!;
  expect(row.dataset.mentionEventId).toBe("$B1");
  expect(row.textContent).toContain("You were mentioned");
  await act(async () => { row.focus(); row.click(); });
  expect(openFocusedEvent).toHaveBeenCalledExactlyOnceWith("a", room.room_id, "$B1", row);
});

it("does not fetch mention previews while viewing the Unread tab", async () => {
  const clientId = "unread-tab-client";
  const room = launchRoom({ client_id: clientId, unread_count: 1, last_event_preview: "Latest unread" });
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [room] });
  useNotificationStore.setState({
    mentions: [{ clientId, roomId: room.room_id, eventId: "$M1", timestamp: 200 }],
  });
  await render();

  expect(getRoomEventPreview).not.toHaveBeenCalled();
  expect(node.textContent).toContain("Latest unread");
});

it("fetches and renders sender and rich text previews for mention rows non-interactively", async () => {
  const clientId = "mention-rich-client";
  const room = launchRoom({ client_id: clientId, display_name: "Rust", highlight_count: 2 });
  const pending = delayed<TimelineReplyEventData | null>();
  vi.mocked(getRoomEventPreview)
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(previewData("waves at @you", {
      sender_name: "Bob",
      content: { type: "Emote", body: "waves at @you", formatted_body: null },
    }));
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [room] });
  useNotificationStore.setState({
    mentions: [
      { clientId, roomId: room.room_id, eventId: "$M2", timestamp: 300 },
      { clientId, roomId: room.room_id, eventId: "$M1", timestamp: 200 },
    ],
  });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());

  const firstRow = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$M2"]')!;
  const secondRow = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$M1"]')!;
  expect(firstRow.textContent).toContain("You were mentioned");
  expect(secondRow.textContent).toContain("Bob waves at @you");
  expect(secondRow.textContent).not.toContain("Bob:");

  await act(async () => pending.resolve(previewData("**Check** [the PR](https://example.org/pr)")));

  expect(getRoomEventPreview).toHaveBeenCalledWith(clientId, room.room_id, "$M2");
  expect(firstRow.textContent).toContain("Alice: Check the PR");
  expect(firstRow.querySelector("button, a, [tabindex], [role=button]")).toBeNull();
  await act(async () => firstRow.querySelector<HTMLElement>("strong")!.click());
  expect(openFocusedEvent).toHaveBeenCalledExactlyOnceWith(clientId, room.room_id, "$M2", firstRow);
});

it("shows fallback, deleted, and encrypted states for mention previews", async () => {
  const clientId = "mention-states-client";
  const room = launchRoom({ client_id: clientId, display_name: "Rust", highlight_count: 4 });
  vi.mocked(getRoomEventPreview).mockImplementation(async (_client, _room, eventId) => {
    if (eventId === "$deleted") {
      return previewData("", { is_redacted: true, content: { type: "Redacted" } });
    }
    if (eventId === "$encrypted") {
      return previewData("", {
        content: { type: "Encrypted", cause: "missing_room_key", reason: "Missing room key" },
      });
    }
    if (eventId === "$failed") {
      throw new Error("network");
    }
    return null;
  });
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [room] });
  useNotificationStore.setState({
    mentions: [
      { clientId, roomId: room.room_id, eventId: "$deleted", timestamp: 400 },
      { clientId, roomId: room.room_id, eventId: "$encrypted", timestamp: 300 },
      { clientId, roomId: room.room_id, eventId: "$failed", timestamp: 200 },
      { clientId, roomId: room.room_id, eventId: "$null", timestamp: 100 },
    ],
  });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());

  expect(node.querySelector('[data-mention-event-id="$deleted"]')?.textContent).toContain("Message deleted");
  expect(node.querySelector('[data-mention-event-id="$encrypted"]')?.textContent).toContain("Encrypted message unavailable");
  expect(node.querySelector('[data-mention-event-id="$failed"]')?.textContent).toContain("You were mentioned");
  expect(node.querySelector('[data-mention-event-id="$null"]')?.textContent).toContain("You were mentioned");
});

it("omits redundant sender prefix in 1-on-1 DMs when sender matches room display name", async () => {
  const clientId = "mention-dm-client";
  const direct = launchRoom({ client_id: clientId, room_id: "!dm:example.org", display_name: "Alice", is_direct: true, highlight_count: 1 });
  const groupDm = launchRoom({ client_id: clientId, room_id: "!group:example.org", display_name: "Alice & Bob", is_direct: true, highlight_count: 1 });
  vi.mocked(getRoomEventPreview).mockImplementation(async (_client, _room, eventId) => (
    eventId === "$dm"
      ? previewData("Ping in DM", { sender_name: "Alice" })
      : previewData("Ping in group DM", { sender_name: "Alice" })
  ));
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [direct, groupDm] });
  useNotificationStore.setState({
    mentions: [
      { clientId, roomId: direct.room_id, eventId: "$dm", timestamp: 200 },
      { clientId, roomId: groupDm.room_id, eventId: "$group", timestamp: 100 },
    ],
  });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());

  const dmRow = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$dm"]')!;
  const groupRow = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$group"]')!;
  expect(dmRow.textContent).toContain("Ping in DM");
  expect(dmRow.textContent).not.toContain("Alice:");
  expect(groupRow.textContent).toContain("Alice: Ping in group DM");
});

it("keeps the sender for 1-on-1 DM emotes and falls back cleanly for whitespace-only mention bodies", async () => {
  const clientId = "mention-edge-client";
  const direct = launchRoom({ client_id: clientId, room_id: "!dm:example.org", display_name: "Alice", is_direct: true, highlight_count: 1 });
  const channel = launchRoom({ client_id: clientId, room_id: "!chan:example.org", display_name: "Rust", highlight_count: 1 });
  vi.mocked(getRoomEventPreview).mockImplementation(async (_client, _room, eventId) => {
    if (eventId === "$emote") {
      return previewData("waves hello", {
        sender_name: "Alice",
        content: { type: "Emote", body: "waves hello", formatted_body: null },
      });
    }
    return previewData("   ", { sender_name: "Bob" });
  });
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [direct, channel] });
  useNotificationStore.setState({
    mentions: [
      { clientId, roomId: direct.room_id, eventId: "$emote", timestamp: 200 },
      { clientId, roomId: channel.room_id, eventId: "$blank", timestamp: 100 },
    ],
  });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());

  const emoteRow = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$emote"]')!;
  const blankRow = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$blank"]')!;
  expect(emoteRow.textContent).toContain("Alice waves hello");
  expect(emoteRow.textContent).not.toContain("Alice:");
  expect(blankRow.textContent).toContain("You were mentioned");
  expect(blankRow.textContent).not.toContain("Bob:");
});

it("updates mention previews live on RoomPreviewChanged and RoomEventRedacted", async () => {
  const clientId = "mention-live-client";
  const room = launchRoom({ client_id: clientId, display_name: "Rust", highlight_count: 1 });
  vi.mocked(getRoomEventPreview)
    .mockResolvedValueOnce(previewData("Original mention"))
    .mockResolvedValueOnce(previewData("Edited mention", { is_edited: true }));
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [room] });
  useNotificationStore.setState({
    mentions: [{ clientId, roomId: room.room_id, eventId: "$live", timestamp: 500 }],
  });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());

  const row = () => node.querySelector<HTMLButtonElement>('[data-mention-event-id="$live"]')!;
  expect(row().textContent).toContain("Alice: Original mention");

  await act(async () => emitCoreEvent({
    domain: "RoomPreviewChanged",
    payload: { client_id: clientId, room_id: room.room_id, event_id: "$live" },
  }));
  expect(row().textContent).toContain("Alice: Edited mention");

  await act(async () => emitCoreEvent({
    domain: "RoomEventRedacted",
    payload: { client_id: clientId, room_id: room.room_id, event_id: "$live" },
  }));
  expect(row().textContent).toContain("Message deleted");
  expect(row().textContent).not.toContain("Edited mention");
});

it("renders inbox filter tabs as segmented pills inside a rounded container", async () => {
  const clientId = "inbox-tabs-style-client";
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  await render();
  const group = node.querySelector<HTMLDivElement>('[role="group"][aria-label="Inbox filters"]')!;
  expect(group).not.toBeNull();
  expect(group.className).toContain("rounded-xl");
  expect(group.className).toContain("bg-muted/60");

  const unread = group.querySelector<HTMLButtonElement>('[data-inbox-filter="unread"]')!;
  const mentions = group.querySelector<HTMLButtonElement>('[data-inbox-filter="mentions"]')!;
  expect(unread.getAttribute("aria-pressed")).toBe("true");
  expect(unread.className).toContain("rounded-lg");
  expect(unread.className).toContain("ring-1");
  expect(unread.className).toContain("ring-border");
  expect(mentions.className).toContain("rounded-lg");
  expect(mentions.className).not.toContain("ring-border");

  await act(async () => mentions.click());
  expect(mentions.getAttribute("aria-pressed")).toBe("true");
  expect(mentions.className).toContain("ring-border");
  expect(unread.className).not.toContain("ring-border");
});

it("shows unread mentions first, collapses read mentions under Earlier without fetching until expanded, and badges the Mentions pill", async () => {
  const clientId = "mention-earlier-client";
  const liveRoom = launchRoom({ client_id: clientId, room_id: "!live:example.org", display_name: "Live Room", highlight_count: 1 });
  const readRoom = launchRoom({ client_id: clientId, room_id: "!read:example.org", display_name: "Read Room", highlight_count: 0 });
  vi.mocked(getRoomEventPreview).mockImplementation(async (_client, _room, eventId) => (
    previewData(`Preview for ${eventId}`)
  ));
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [liveRoom, readRoom] });
  useNotificationStore.setState({
    mentions: [
      { clientId, roomId: liveRoom.room_id, eventId: "$unread", timestamp: 300 },
      { clientId, roomId: liveRoom.room_id, eventId: "$monday-read", timestamp: 100, read: true },
      { clientId, roomId: readRoom.room_id, eventId: "$cleared-read", timestamp: 200 },
    ],
  });
  await render();

  const mentionsTab = node.querySelector<HTMLButtonElement>('[data-inbox-filter="mentions"]')!;
  const unreadTab = node.querySelector<HTMLButtonElement>('[data-inbox-filter="unread"]')!;
  expect(unreadTab.textContent).toBe("Unread");
  const tabBadge = mentionsTab.querySelector('[data-slot="notification-badge"]');
  expect(tabBadge).not.toBeNull();
  expect(tabBadge?.textContent).toBe("1");
  expect(tabBadge?.getAttribute("aria-hidden")).toBe("true");

  await act(async () => mentionsTab.click());

  // Only the unread mention is visible and fetched; collapsed Earlier rows are not fetched yet.
  const unreadRow = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$unread"]')!;
  expect(unreadRow).not.toBeNull();
  expect(unreadRow.dataset.mentionRead).toBeUndefined();
  expect(unreadRow.querySelector('[data-slot="unread-mention-dot"]')?.getAttribute("aria-label")).toBe("Unread mention");
  expect(node.querySelector('[data-mention-event-id="$monday-read"]')).toBeNull();
  expect(node.querySelector('[data-mention-event-id="$cleared-read"]')).toBeNull();
  expect(getRoomEventPreview).toHaveBeenCalledTimes(1);
  expect(getRoomEventPreview).toHaveBeenCalledWith(clientId, liveRoom.room_id, "$unread");

  const toggle = node.querySelector<HTMLButtonElement>("[data-inbox-earlier-toggle]")!;
  expect(toggle).not.toBeNull();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.textContent).toContain("Earlier (2)");

  // Expanding Earlier lazily fetches read mention previews and applies subdued read styling.
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(getRoomEventPreview).toHaveBeenCalledWith(clientId, readRoom.room_id, "$cleared-read");
  expect(getRoomEventPreview).toHaveBeenCalledWith(clientId, liveRoom.room_id, "$monday-read");

  const readRow = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$cleared-read"]')!;
  expect(readRow.dataset.mentionRead).toBe("true");
  expect(readRow.className).toContain("opacity-75");
  expect(readRow.querySelector('[data-slot="unread-mention-dot"]')).toBeNull();
  expect(readRow.querySelector('[title="Read Room"]')?.className).toContain("text-foreground/80");
  expect(readRow.querySelector('[title="Read Room"]')?.className).not.toContain("font-bold");
  expect(readRow.textContent).toContain("Preview for $cleared-read");

  await act(async () => readRow.click());
  expect(openFocusedEvent).toHaveBeenCalledExactlyOnceWith(clientId, readRoom.room_id, "$cleared-read", readRow);

  // Remounting starts with Earlier collapsed again (component-local, not persisted in savedViews).
  await act(async () => root.unmount());
  root = createRoot(node);
  await render();
  expect(node.querySelector<HTMLButtonElement>("[data-inbox-earlier-toggle]")?.getAttribute("aria-expanded")).toBe("false");
  expect(node.querySelector('[data-mention-event-id="$cleared-read"]')).toBeNull();
});

it("shows compact No unread mentions state above Earlier, full padding when none, and resets Earlier on account switch", async () => {
  const clientA = "mention-empty-a";
  const clientB = "mention-empty-b";
  const roomA = launchRoom({ client_id: clientA, room_id: "!a:example.org", display_name: "Room A", highlight_count: 0 });
  const roomB = launchRoom({ client_id: clientB, room_id: "!b:example.org", display_name: "Room B", highlight_count: 0 });
  useClientStore.setState({ activeClientId: clientA });
  useClientSyncStatusStore.setState({
    statuses: {
      [clientA]: { ...status, client_id: clientA },
      [clientB]: { ...status, client_id: clientB },
    },
  });
  useRoomStore.setState({ rooms: [roomA, roomB] });
  useNotificationStore.setState({
    mentions: [
      { clientId: clientA, roomId: roomA.room_id, eventId: "$a1", timestamp: 100, read: true },
      { clientId: clientB, roomId: roomB.room_id, eventId: "$b1", timestamp: 100, read: true },
    ],
  });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());

  const statusNode = () => node.querySelector<HTMLParagraphElement>('p[role="status"]');
  expect(statusNode()?.textContent).toBe("No unread mentions.");
  expect(statusNode()?.className).toContain("py-8");
  expect(node.querySelector('[data-inbox-filter="mentions"] [data-slot="notification-badge"]')).toBeNull();

  // Expand Earlier on account A, then switch to account B -> resets to collapsed without fetching B's read mention.
  await act(async () => node.querySelector<HTMLButtonElement>("[data-inbox-earlier-toggle]")!.click());
  expect(node.querySelector<HTMLButtonElement>("[data-inbox-earlier-toggle]")?.getAttribute("aria-expanded")).toBe("true");
  vi.mocked(getRoomEventPreview).mockClear();

  await act(async () => useClientStore.setState({ activeClientId: clientB }));
  expect(node.querySelector<HTMLButtonElement>("[data-inbox-earlier-toggle]")?.getAttribute("aria-expanded")).toBe("false");
  expect(getRoomEventPreview).not.toHaveBeenCalled();

  // With no earlier mentions at all, No unread mentions uses py-12.
  await act(async () => useNotificationStore.setState({ mentions: [] }));
  expect(statusNode()?.textContent).toBe("No unread mentions.");
  expect(statusNode()?.className).toContain("py-12");
  expect(node.querySelector("[data-inbox-earlier-toggle]")).toBeNull();

  // Never claims No unread mentions while offline.
  await act(async () => useClientSyncStatusStore.setState({
    statuses: { [clientB]: { ...status, client_id: clientB, lifecycle: "Offline" } },
  }));
  expect(node.textContent).not.toContain("No unread mentions");
  expect(statusNode()?.textContent).toContain("Waiting for conversations");
});

it("renders offline fallback mention rows with NotificationBadge and opens the conversation on click", async () => {
  const clientId = "mention-fallback-client";
  const withPreview = launchRoom({
    client_id: clientId,
    room_id: "!offline-preview:example.org",
    display_name: "Design",
    highlight_count: 2,
    unread_count: 5,
    last_event_preview: "Offline ping preview",
    last_event_timestamp: 400,
  });
  const withoutPreview = launchRoom({
    client_id: clientId,
    room_id: "!offline-no-preview:example.org",
    display_name: "Ops",
    highlight_count: 1,
    unread_count: 1,
    last_event_preview: null,
    last_event_timestamp: 300,
  });
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [withPreview, withoutPreview] });
  useNotificationStore.setState({ mentions: [] });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());

  const rows = node.querySelectorAll<HTMLButtonElement>("[data-inbox-row]");
  expect(rows).toHaveLength(2);

  const first = rows[0]!;
  expect(first.dataset.mentionEventId).toBeUndefined();
  expect(first.textContent).toContain("Design");
  expect(first.textContent).toContain("Offline ping preview");
  expect(first.querySelector('[data-slot="notification-badge"]')?.textContent).toBe("2");
  expect(first.querySelector('[data-slot="notification-badge"]')?.getAttribute("aria-label")).toBe("2 unread mentions");

  const second = rows[1]!;
  expect(second.textContent).toContain("Ops");
  expect(second.textContent).toContain("1 unread mention");
  expect(second.querySelector('[data-slot="notification-badge"]')?.textContent).toBe("1");
  expect(second.querySelector('[data-slot="notification-badge"]')?.getAttribute("aria-label")).toBe("1 unread mention");

  await act(async () => first.click());
  expect(openConversation).toHaveBeenCalledExactlyOnceWith(clientId, withPreview.room_id);
  expect(openFocusedEvent).not.toHaveBeenCalled();
});

it("recovers focus to filters when a focused unread mention becomes read while Earlier is collapsed", async () => {
  const clientId = "mention-focus-client";
  const room = launchRoom({ client_id: clientId, room_id: "!focus:example.org", display_name: "Focus Room", highlight_count: 1 });
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [room] });
  useNotificationStore.setState({
    mentions: [{ clientId, roomId: room.room_id, eventId: "$focus-mention", timestamp: 200 }],
  });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());

  const row = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$focus-mention"]')!;
  await act(async () => row.focus());
  expect(document.activeElement).toBe(row);

  await act(async () => useRoomStore.setState({ rooms: [{ ...room, highlight_count: 0 }] }));
  expect(document.activeElement?.textContent).toBe("Unread");
});

it("recovers focus to filters when a focused unread mention becomes read while Earlier is already expanded", async () => {
  const clientId = "mention-focus-expanded-client";
  const unreadRoom = launchRoom({ client_id: clientId, room_id: "!unread-focus:example.org", display_name: "Unread Room", highlight_count: 1 });
  const readRoom = launchRoom({ client_id: clientId, room_id: "!read-focus:example.org", display_name: "Read Room", highlight_count: 0 });
  useClientStore.setState({ activeClientId: clientId });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [unreadRoom, readRoom] });
  useNotificationStore.setState({
    mentions: [
      { clientId, roomId: unreadRoom.room_id, eventId: "$unread-focus", timestamp: 200 },
      { clientId, roomId: readRoom.room_id, eventId: "$read-focus", timestamp: 100, read: true },
    ],
  });
  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="mentions"]')!.click());
  await act(async () => node.querySelector<HTMLButtonElement>("[data-inbox-earlier-toggle]")!.click());

  const row = node.querySelector<HTMLButtonElement>('[data-mention-event-id="$unread-focus"]')!;
  await act(async () => row.focus());
  expect(document.activeElement).toBe(row);

  await act(async () => useRoomStore.setState({ rooms: [{ ...unreadRoom, highlight_count: 0 }, readRoom] }));
  expect(document.activeElement?.textContent).toBe("Unread");
});

it("resolves 1-on-1 DM contact avatars in Direct messages and Drafts tabs and keeps group DMs on initials", async () => {
  const clientId = "dm-avatar-client";
  const partnerAvatar = "mxc://example.org/henk-avatar";
  avatarCache.markOk(avatarCacheUrl(partnerAvatar, { clientId, size: "lg", thumbnail: true }));
  const oneOnOne = launchRoom({
    client_id: clientId,
    room_id: "!dm-henk:example.org",
    display_name: "Henk",
    avatar_url: null,
    is_direct: true,
    member_count: 2,
    unread_count: 1,
    last_event_timestamp: 300,
  });
  const groupDm = launchRoom({
    client_id: clientId,
    room_id: "!dm-group:example.org",
    display_name: "Project Group",
    avatar_url: "mxc://example.org/ignored-group-avatar",
    is_direct: true,
    member_count: 4,
    unread_count: 1,
    last_event_timestamp: 200,
  });
  vi.mocked(getRoomMembers).mockImplementation(async (_client, roomId) => (
    roomId === oneOnOne.room_id
      ? [
          {
            user_id: "@me:example.org",
            display_name: "Me",
            avatar_url: null,
            role: MemberRole.Member,
            presence: MemberPresence.Online,
            power_level: 0,
            is_creator: false,
          },
          {
            user_id: "@henk:example.org",
            display_name: "Henk",
            avatar_url: partnerAvatar,
            role: MemberRole.Member,
            presence: MemberPresence.Online,
            power_level: 0,
            is_creator: false,
          },
        ]
      : []
  ));
  useClientStore.setState({ activeClientId: clientId, myProfile: { user_id: "@me:example.org" } as never });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [oneOnOne, groupDm] });
  useDraftStore.setState({ roomIds: { [clientId]: [oneOnOne.room_id] } });

  await render();
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="direct"]')!.click());

  const dmRow = node.querySelector<HTMLButtonElement>(`[data-inbox-row='${JSON.stringify([clientId, oneOnOne.room_id, null])}']`)!;
  const groupRow = node.querySelector<HTMLButtonElement>(`[data-inbox-row='${JSON.stringify([clientId, groupDm.room_id, null])}']`)!;
  expect(dmRow.querySelector("img")?.getAttribute("src")).toContain("henk-avatar");
  expect(groupRow.querySelector("img")).toBeNull();
  expect(getRoomMembers).toHaveBeenCalledTimes(1);
  expect(getRoomMembers).toHaveBeenCalledWith(clientId, oneOnOne.room_id);

  // Also renders the resolved contact avatar on the Drafts tab.
  await act(async () => node.querySelector<HTMLElement>('[data-inbox-filter="drafts"]')!.click());
  const draftRow = node.querySelector<HTMLButtonElement>(`[data-inbox-row='${JSON.stringify([clientId, oneOnOne.room_id, null])}']`)!;
  expect(draftRow.querySelector("img")?.getAttribute("src")).toContain("henk-avatar");
});

it("renders an unread dot for explicitly marked-unread rooms when unread_count and highlight_count are 0", async () => {
  const clientId = "marked-unread-client";
  const markedUnread = launchRoom({
    client_id: clientId,
    room_id: "!marked-unread:example.org",
    display_name: "Follow Up",
    unread_count: 0,
    highlight_count: 0,
    is_marked_unread: true,
  });
  useClientStore.setState({ activeClientId: clientId, myProfile: null });
  useClientSyncStatusStore.setState({ statuses: { [clientId]: { ...status, client_id: clientId } } });
  useRoomStore.setState({ rooms: [markedUnread] });

  await render();

  const row = node.querySelector<HTMLButtonElement>(
    `[data-inbox-row='${JSON.stringify([clientId, markedUnread.room_id, null])}']`,
  )!;
  expect(row).not.toBeNull();
  const dot = row.querySelector<HTMLElement>('[data-slot="inbox-marked-unread-dot"]');
  expect(dot).not.toBeNull();
  expect(dot?.getAttribute("aria-label")).toBe("Marked unread");
});

it("renders header-adjacent inbox notices as banners and the list connection notice as an inset panel with action buttons separated from message text", async () => {
  useNavigationStore.setState({
    pending: {
      destination: { kind: "room", roomId: "!r:example.org", context: { spaceId: null, otherRooms: false } },
      automatic: false,
    },
    notice: "unavailable",
    destination: { kind: "inbox" },
  });
  useClientSyncStatusStore.setState({ statuses: { a: { ...status, lifecycle: "Offline" } } });

  await render();

  const panels = Array.from(node.querySelectorAll<HTMLElement>('[data-slot="status-panel"]'));
  expect(panels).toHaveLength(3);

  const [pendingBanner, unavailableBanner, connectionPanel] = panels;
  for (const banner of [pendingBanner!, unavailableBanner!]) {
    const tokens = banner.className.split(/\s+/);
    expect(tokens).toContain("rounded-none");
    expect(tokens).toContain("border-x-0");
    expect(tokens).toContain("border-b");
  }

  // Pending actions live in StatusPanel's action slot, not inside the text wrapper.
  expect(pendingBanner!.firstElementChild?.querySelector("button")).toBeNull();
  expect(pendingBanner!.lastElementChild?.querySelectorAll("button")).toHaveLength(2);

  // Connection notice is inset with horizontal/bottom spacing and action slot button.
  const connectionWrapperTokens = connectionPanel!.parentElement!.className.split(/\s+/);
  expect(connectionWrapperTokens).toContain("px-3");
  expect(connectionWrapperTokens).toContain("pb-2");
  expect(connectionPanel!.className.split(/\s+/)).toContain("rounded-sm");
  expect(connectionPanel!.firstElementChild?.querySelector("button")).toBeNull();
  expect(connectionPanel!.lastElementChild?.querySelectorAll("button")).toHaveLength(1);
});
