// @vitest-environment happy-dom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppEvent, RoomThreadPage, RoomThreadSummary } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useNavigationStore } from "@/features/navigation";
import { launchRoom } from "@/test/launch-fixtures";
import { useTimelineStore } from "../../state/timeline-store";
import { useThreadReader } from "../../state/thread-reader";
import { textEvent } from "../messages/message-panel-test-utils";
import { RoomHeader } from "./room-header";
import { ChatView } from "./chat-view";
import { useRoomThreads, type RoomThreadsListState } from "./hooks/use-room-threads";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  listThreads: vi.fn(),
  sendReceipt: vi.fn(async () => {}),
  listeners: new Set<(event: AppEvent) => void>(),
}));

vi.mock("@/core/bridge/events", () => ({
  onCoreEvent: (listener: (event: AppEvent) => void) => {
    mocks.listeners.add(listener);
    return () => { mocks.listeners.delete(listener); };
  },
}));

vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(),
  openRoomTimeline: mocks.open,
  openScopedRoomTimeline: mocks.open,
  listRoomThreads: mocks.listThreads,
  sendTimelineReadReceipt: mocks.sendReceipt,
  sendFullyReadMarker: vi.fn(async () => {}),
  unsubscribe: vi.fn(async () => {}),
  closeRoomTimeline: vi.fn(async () => {}),
  closeScopedRoomTimeline: vi.fn(async () => {}),
  getRoomEmoticonState: vi.fn(async () => ({ packs: [] })),
  getRoomMembers: vi.fn(async () => []),
  getRoomPermissions: vi.fn(async () => ({ can_send_message: true })),
  getSearchIndexStatus: vi.fn(async () => null),
  sendTypingNotice: vi.fn(async () => {}),
  getRoomThreadCard: vi.fn(async () => null),
  paginateScopedTimeline: vi.fn(async () => ({
    hitBoundary: true,
    itemCountBefore: 0,
    itemCountAfter: 0,
  })),
}));

vi.mock("@/hooks/use-preference", async (original) => ({
  ...await original<typeof import("@/hooks/use-preference")>(),
  usePreference: (_key: string, fallback: unknown) => ({ value: fallback, isLoading: false }),
}));
vi.mock("@/hooks/use-window-active", () => ({ useWindowActive: () => true }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/core/platform/local-drafts", () => ({
  localDraftApi: () => ({
    read: async () => ({ epoch: "fixture", draft: null }),
    write: async () => {},
  }),
}));

function emit(event: AppEvent) {
  for (const listener of mocks.listeners) listener(event);
}

function threadRow(
  rootId: string,
  replyId: string,
  timestamp: number,
  options: { hasUnread?: boolean; hasMention?: boolean; senderId?: string } = {},
): RoomThreadSummary {
  const senderId = options.senderId ?? "@peer:example.org";
  return {
    rootId,
    latestActivity: timestamp,
    content: { type: "Text", body: `Root ${rootId}`, format: null, formatted_body: null },
    rootSender: { userId: senderId, name: "Peer", avatarUrl: null },
    latestReply: {
      eventId: replyId,
      sender: { userId: senderId, name: "Peer", avatarUrl: null },
      timestamp,
      content: { type: "Text", body: `Reply ${replyId}`, format: null, formatted_body: null },
    },
    hasUnread: options.hasUnread ?? false,
    hasMention: options.hasMention ?? false,
  };
}

const serverPage = (rows: RoomThreadSummary[]): RoomThreadPage => ({ source: "server", rows, next: null });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listThreads.mockReset();
  mocks.open.mockReset();
  mocks.listeners.clear();
});

afterEach(() => {
  useTimelineStore.getState().clearAll();
  useThreadReader.setState({ reader: null });
});

it("shows standard and mention unread dots plus updated aria-labels on the RoomHeader Threads button", async () => {
  const room = launchRoom({ room_id: "!header:example.org" });
  const container = document.createElement("div");
  const root = createRoot(container);
  const buttonRef = createRef<HTMLButtonElement>();
  const baseProps = {
    room,
    showMembers: false,
    searchActive: false,
    searchQuery: "",
    onToggleMembers: () => {},
    onOpenSettings: () => {},
    onSearchQueryChange: () => {},
    onSearchSubmit: () => {},
    onSearchClose: () => {},
  };

  try {
    await act(async () => root.render(
      <RoomHeader {...baseProps} threads={{ open: false, button: buttonRef, toggle: () => {}, unreadCount: 0 }} />,
    ));
    expect(buttonRef.current?.getAttribute("aria-label")).toBe("Threads");
    expect(container.querySelector("[data-thread-unread-dot]")).toBeNull();

    await act(async () => root.render(
      <RoomHeader {...baseProps} threads={{ open: false, button: buttonRef, toggle: () => {}, unreadCount: 2, hasMention: false }} />,
    ));
    expect(buttonRef.current?.getAttribute("aria-label")).toBe("Threads (2 unread)");
    const dot = container.querySelector<HTMLElement>("[data-thread-unread-dot]")!;
    expect(dot.className).toContain("bg-primary");
    expect(dot.dataset.mention).toBeUndefined();

    await act(async () => root.render(
      <RoomHeader {...baseProps} threads={{ open: false, button: buttonRef, toggle: () => {}, unreadCount: 1, hasMention: true }} />,
    ));
    expect(buttonRef.current?.getAttribute("aria-label")).toBe("Threads (1 unread, includes mentions)");
    const mentionDot = container.querySelector<HTMLElement>("[data-thread-unread-dot]")!;
    expect(mentionDot.className).toContain("bg-destructive");
    expect(mentionDot.dataset.mention).toBe("true");
  } finally {
    await act(async () => root.unmount());
  }
});

it("hydrates unread threads while drawer is closed, shows off-window pill, supports dismiss/reappear, and reuses cache on open", async () => {
  const room = launchRoom({ room_id: "!threads:example.org" });
  const inWindowRoot = { ...textEvent({ id: "$in-window" }), thread_reply_count: 1 };
  mocks.open.mockImplementation(async (clientId: string, roomId: string) => ({
    view: { clientId, roomId, scope: { kind: "room" } },
    generation: 1,
    initialEvents: [inWindowRoot],
    initialItems: [{ type: "Event", event: inWindowRoot }],
    subscriptionId: "sub",
  }));
  mocks.listThreads.mockResolvedValue(serverPage([
    threadRow("$in-window", "$r-in", 100, { hasUnread: true }),
    threadRow("$off-1", "$r-off-1", 200, { hasUnread: true }),
    threadRow("$off-2", "$r-off-2", 300, { hasUnread: true, hasMention: true }),
  ]));

  useClientStore.setState({
    activeClientId: room.client_id,
    clientIds: [room.client_id],
    myProfile: {
      user_id: "@self:example.org",
      device_id: "DEV",
      display_name: "Self",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent",
      banner_url: null,
      member_card_background: null,
      member_card_background_state: "absent",
    },
  });
  useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
  useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });
  const destination = { kind: "room" as const, roomId: room.room_id, context: { spaceId: null, otherRooms: true } };
  useNavigationStore.setState({
    clientId: room.client_id,
    revision: 0,
    pending: null,
    destination,
    entries: [{ clientId: room.client_id, destination }],
    cursor: 0,
  });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => root.render(<ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} />));
    await vi.waitFor(() => {
      expect(container.querySelector("[data-thread-unread-dot]")).toBeTruthy();
      expect(container.querySelector("[data-unread-threads-notice]")).toBeTruthy();
    });

    // Header dot counts all 3 unread threads (including in-window root) with mention accent.
    const headerDot = container.querySelector<HTMLElement>("[data-thread-unread-dot]")!;
    expect(headerDot.dataset.mention).toBe("true");
    expect(headerDot.closest("button")?.getAttribute("aria-label")).toBe("Threads (3 unread, includes mentions)");

    // In-window ThreadCard also displays a subtle unread dot.
    expect(container.querySelector('[data-thread-card="$in-window"] [data-thread-card-unread-dot]')).toBeTruthy();

    // Floating pill excludes the in-window root and shows only the 2 off-window unread threads.
    const notice = container.querySelector<HTMLElement>("[data-unread-threads-notice]")!;
    const openBtn = notice.querySelector<HTMLButtonElement>("[data-unread-threads-open]")!;
    const dismissBtn = notice.querySelector<HTMLButtonElement>("[data-unread-threads-dismiss]")!;
    expect(openBtn.textContent).toContain("2 unread threads");
    expect(openBtn.contains(dismissBtn)).toBe(false);
    expect(dismissBtn.contains(openBtn)).toBe(false);

    // Dismissing hides the pill without clearing the header dot or sending read receipts.
    await act(async () => dismissBtn.click());
    expect(container.querySelector("[data-unread-threads-notice]")).toBeNull();
    expect(container.querySelector("[data-thread-unread-dot]")).toBeTruthy();
    expect(mocks.sendReceipt).not.toHaveBeenCalled();

    // Reading $off-2 while dismissed must NOT falsely revive the dismissed pill for $off-1.
    await act(async () => emit({
      domain: "ThreadReadReceiptUpdated",
      payload: { client_id: room.client_id, room_id: room.room_id, root_id: "$off-2", event_id: "$r-off-2" },
    }));
    expect(container.querySelector("[data-unread-threads-notice]")).toBeNull();
    expect(container.querySelector("[data-thread-unread-dot]")?.getAttribute("data-mention")).toBeNull();

    // A NEW reply in an off-window thread makes the pill re-appear.
    await act(async () => emit({
      domain: "ThreadListActivity",
      payload: {
        client_id: room.client_id,
        room_id: room.room_id,
        root_id: "$off-1",
        timestamp: 400,
        event_id: "$r-off-1b",
        sender_id: "@peer:example.org",
        mentions_user: false,
      },
    }));
    await vi.waitFor(() => {
      expect(container.querySelector("[data-unread-threads-open]")?.textContent).toContain("1 unread thread");
    });

    // Opening the Threads drawer hides the pill and reuses the shared cache (no duplicate initial load).
    const callsBeforeOpen = mocks.listThreads.mock.calls.length;
    await act(async () => headerDot.closest("button")!.click());
    expect(container.querySelector("[data-unread-threads-notice]")).toBeNull();
    expect(container.querySelector('[data-thread-list-root="$off-1"]')).toBeTruthy();
    expect(mocks.listThreads).toHaveBeenCalledTimes(callsBeforeOpen);

    // Closing the drawer brings the 1-unread-thread pill back; clicking it opens that thread directly.
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close threads"]')!.click());
    await vi.waitFor(() => {
      expect(container.querySelector("[data-unread-threads-open]")).toBeTruthy();
    });
    await act(async () => container.querySelector<HTMLButtonElement>("[data-unread-threads-open]")!.click());
    expect(useThreadReader.getState().reader?.target.scope).toEqual({ kind: "thread", root_event_id: "$off-1" });
    // Excluded while that exact thread pane is actively open.
    expect(container.querySelector("[data-unread-threads-notice]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("opens the Threads drawer when clicking the pill with multiple unread threads and offsets below predecessor banner", async () => {
  const room = launchRoom({
    room_id: "!multi:example.org",
    upgrade: { predecessor_room_id: "!older:example.org", successor_room_id: null, successor_reason: null },
  });
  const msg = textEvent({ id: "$msg" });
  mocks.open.mockResolvedValue({
    view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
    generation: 1,
    initialEvents: [msg],
    initialItems: [
      { type: "TimelineStart", timeline_item_id: "start:multi" },
      { type: "Event", event: msg },
    ],
    subscriptionId: "multi",
  });
  mocks.listThreads.mockResolvedValue(serverPage([
    threadRow("$off-a", "$ra", 100, { hasUnread: true }),
    threadRow("$off-b", "$rb", 200, { hasUnread: true }),
  ]));
  useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
  useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
  useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });
  const destination = { kind: "room" as const, roomId: room.room_id, context: { spaceId: null, otherRooms: true } };
  useNavigationStore.setState({
    clientId: room.client_id,
    revision: 0,
    pending: null,
    destination,
    entries: [{ clientId: room.client_id, destination }],
    cursor: 0,
  });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => root.render(<ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} />));
    await vi.waitFor(() => {
      const notice = container.querySelector<HTMLElement>("[data-unread-threads-notice]");
      expect(notice).toBeTruthy();
      expect(notice?.dataset.offsetPredecessor).toBe("true");
    });

    await act(async () => container.querySelector<HTMLButtonElement>("[data-unread-threads-open]")!.click());
    expect(container.querySelector('[data-thread-list-root="$off-a"]')).toBeTruthy();
    expect(container.querySelector("[data-unread-threads-notice]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("keeps unread notice dismissed when live ThreadListActivity refresh resolves with the same reply", async () => {
  const room = launchRoom({ room_id: "!dismiss-race:example.org" });
  const msg = textEvent({ id: "$msg" });
  mocks.open.mockResolvedValue({
    view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
    generation: 1,
    initialEvents: [msg],
    initialItems: [{ type: "Event", event: msg }],
    subscriptionId: "dismiss-race",
  });
  let resolveRefresh!: (page: RoomThreadPage) => void;
  const refreshPage = new Promise<RoomThreadPage>((resolve) => { resolveRefresh = resolve; });
  mocks.listThreads
    .mockResolvedValueOnce(serverPage([threadRow("$off", "$r1", 100, { hasUnread: false })]))
    .mockReturnValueOnce(refreshPage);
  useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
  useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
  useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });
  const destination = { kind: "room" as const, roomId: room.room_id, context: { spaceId: null, otherRooms: true } };
  useNavigationStore.setState({
    clientId: room.client_id,
    revision: 0,
    pending: null,
    destination,
    entries: [{ clientId: room.client_id, destination }],
    cursor: 0,
  });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} />));
    await vi.waitFor(() => {
      expect(mocks.listThreads).toHaveBeenCalledTimes(1);
    });

    await act(async () => emit({
      domain: "ThreadListActivity",
      payload: {
        client_id: room.client_id,
        room_id: room.room_id,
        root_id: "$off",
        timestamp: 400,
        event_id: "$r2",
        sender_id: "@peer:example.org",
        mentions_user: false,
      },
    }));
    let dismissBtn: HTMLButtonElement | null = null;
    await vi.waitFor(() => {
      dismissBtn = container.querySelector<HTMLButtonElement>("[data-unread-threads-dismiss]");
      expect(dismissBtn).toBeTruthy();
    });
    await act(async () => dismissBtn!.click());
    expect(container.querySelector("[data-unread-threads-notice]")).toBeNull();

    await vi.waitFor(() => {
      expect(mocks.listThreads).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      resolveRefresh(serverPage([threadRow("$off", "$r2", 400, { hasUnread: true })]));
      await Promise.resolve();
    });
    expect(container.querySelector("[data-unread-threads-notice]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("reconciles live unread markers, receipts, refreshes, same-ms replies, in-flight resync, and unkeyed scope switches", async () => {
  vi.useFakeTimers();
  let resolveFirst!: (page: RoomThreadPage) => void;
  const firstPage = new Promise<RoomThreadPage>((resolve) => { resolveFirst = resolve; });
  mocks.listThreads
    .mockReturnValueOnce(firstPage)
    .mockResolvedValueOnce(serverPage([threadRow("$t1", "$r1", 100, { hasUnread: false })]))
    .mockResolvedValueOnce(serverPage([threadRow("$t1", "$r1", 100, { hasUnread: false })]))
    .mockResolvedValueOnce(serverPage([threadRow("$t1", "$r2", 100, { hasUnread: true })]))
    .mockResolvedValueOnce(serverPage([threadRow("$t1", "$r2", 100, { hasUnread: false })]))
    .mockResolvedValueOnce(serverPage([threadRow("$other", "$ro", 50, { hasUnread: false })]));

  const observed: RoomThreadsListState[] = [];
  function Harness({ clientId, roomId }: { clientId: string; roomId: string }) {
    const { state } = useRoomThreads(clientId, roomId, undefined, { ownUserId: "@self:example.org" });
    observed.push(state);
    return null;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness clientId="c1" roomId="!r1:example.org" />));

    // F6.2: ResyncNeeded and unthreaded receipt during initial load schedule a follow-up refresh.
    await act(async () => emit({ domain: "ResyncNeeded", payload: { missed_events: 1 } }));
    await act(async () => emit({
      domain: "ThreadListActivity",
      payload: {
        client_id: "c1",
        room_id: "!r1:example.org",
        root_id: "$t1",
        timestamp: 100,
        event_id: "$r1",
        sender_id: "@peer:example.org",
        mentions_user: true,
      },
    }));
    await act(async () => {
      resolveFirst(serverPage([threadRow("$t1", "$r1", 100, { hasUnread: true })]));
      await Promise.resolve();
    });
    expect(observed.at(-1)?.rows[0]?.hasMention).toBe(true);
    // F1: Follow-up authoritative refresh with hasUnread: false prunes liveUnread (including mention) for $r1.
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.listThreads).toHaveBeenCalledTimes(2);
    expect(observed.at(-1)?.rows[0]?.hasUnread).toBe(false);
    expect(observed.at(-1)?.rows[0]?.hasMention).toBe(false);

    // F3 & F4: Newer liveUnread ($r2-new @ 250, mention) survives receipt for older $r1 @ 100;
    // then an unthreaded receipt clears it even when refresh returns older latestActivity 100.
    await act(async () => emit({
      domain: "ThreadListActivity",
      payload: {
        client_id: "c1",
        room_id: "!r1:example.org",
        root_id: "$t1",
        timestamp: 250,
        event_id: "$r2-new",
        sender_id: "@peer:example.org",
        mentions_user: true,
      },
    }));
    await act(async () => emit({
      domain: "ThreadReadReceiptUpdated",
      payload: { client_id: "c1", room_id: "!r1:example.org", root_id: "$t1", event_id: "$r1" },
    }));
    expect(observed.at(-1)?.rows[0]?.hasUnread).toBe(true);
    expect(observed.at(-1)?.rows[0]?.hasMention).toBe(true);

    await act(async () => emit({
      domain: "ThreadReadReceiptUpdated",
      payload: { client_id: "c1", room_id: "!r1:example.org", root_id: null, event_id: "$u" },
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(observed.at(-1)?.rows[0]?.hasUnread).toBe(false);
    expect(observed.at(-1)?.rows[0]?.hasMention).toBe(false);

    // F6.1: Distinct same-ms non-mentioning peer reply publishes immediately and triggers refresh.
    const callsBeforeSameMs = mocks.listThreads.mock.calls.length;
    await act(async () => emit({
      domain: "ThreadListActivity",
      payload: {
        client_id: "c1",
        room_id: "!r1:example.org",
        root_id: "$t1",
        timestamp: 100,
        event_id: "$r2",
        sender_id: "@peer:example.org",
        mentions_user: false,
      },
    }));
    expect(observed.at(-1)?.rows[0]?.hasUnread).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.listThreads).toHaveBeenCalledTimes(callsBeforeSameMs + 1);

    // F6.3: Unkeyed clientId/roomId switch immediately renders empty busy state without stale rows.
    const countBeforeSwitch = observed.length;
    await act(async () => root.render(<Harness clientId="c2" roomId="!r1:example.org" />));
    expect(observed[countBeforeSwitch]?.rows).toEqual([]);
    expect(observed[countBeforeSwitch]?.busy).toBe(true);
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  }
});

it("clears unrefreshed redacted live mentions and avoids inheriting stale eventId when omitted", async () => {
  vi.useFakeTimers();
  mocks.listThreads
    .mockResolvedValueOnce(serverPage([threadRow("$t1", "$r1", 100, { hasUnread: false })]))
    .mockResolvedValue(serverPage([threadRow("$t1", "$r1", 100, { hasUnread: false })]));

  const observed: RoomThreadsListState[] = [];
  function Harness() {
    const { state } = useRoomThreads("c1", "!r1:example.org", undefined, { ownUserId: "@self:example.org" });
    observed.push(state);
    return null;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    // R1: Unrefreshed live Notification redacted before server refresh restores base unread state.
    await act(async () => emit({
      domain: "Notification",
      payload: {
        client_id: "c1",
        room_id: "!r1:example.org",
        id: "$notif-r2",
        room_name: "Room",
        room_avatar_url: null,
        sender_id: "@peer:example.org",
        sender_name: "Peer",
        sender_avatar_url: null,
        body: "ping",
        timestamp: 200,
        thread_root_id: "$t1",
        mentions_user: true,
        is_direct: false,
        is_call: false,
        is_noisy: false,
      },
    }));
    expect(observed.at(-1)?.rows[0]?.hasUnread).toBe(true);
    expect(observed.at(-1)?.rows[0]?.hasMention).toBe(true);
    expect(observed.at(-1)?.latestEventIds?.get("$t1")).toBe("$notif-r2");

    await act(async () => emit({
      domain: "RoomEventRedacted",
      payload: { client_id: "c1", room_id: "!r1:example.org", event_id: "$notif-r2" },
    }));
    expect(observed.at(-1)?.rows[0]?.hasUnread).toBe(false);
    expect(observed.at(-1)?.rows[0]?.hasMention).toBe(false);
    expect(observed.at(-1)?.latestEventIds?.get("$t1")).toBeUndefined();

    // R2: Strictly newer ThreadListActivity omitting event_id must not inherit older live.eventId.
    await act(async () => emit({
      domain: "ThreadListActivity",
      payload: {
        client_id: "c1",
        room_id: "!r1:example.org",
        root_id: "$t1",
        timestamp: 300,
        event_id: "$r3",
        sender_id: "@peer:example.org",
        mentions_user: false,
      },
    }));
    await act(async () => emit({
      domain: "ThreadListActivity",
      payload: {
        client_id: "c1",
        room_id: "!r1:example.org",
        root_id: "$t1",
        timestamp: 400,
        event_id: null,
        sender_id: "@peer:example.org",
        mentions_user: false,
      },
    }));
    expect(observed.at(-1)?.latestEventIds?.get("$t1")).toBeUndefined();
    await act(async () => emit({
      domain: "ThreadReadReceiptUpdated",
      payload: { client_id: "c1", room_id: "!r1:example.org", root_id: "$t1", event_id: "$r3" },
    }));
    expect(observed.at(-1)?.rows[0]?.hasUnread).toBe(true);
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  }
});
